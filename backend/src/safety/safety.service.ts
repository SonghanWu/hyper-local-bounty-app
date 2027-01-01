import { noteChatWasShut } from './chat-was-shut';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, IsNull, MoreThan, MoreThanOrEqual, Repository } from 'typeorm';
import { Turnstile } from '../common/turnstile';
import { MailService } from '../mail/mail.service';
import { Report } from './report.entity';
import { UserBlock } from './user-block.entity';
import { CreateReportDto } from './dto/create-report.dto';
import { User } from '../users/user.entity';
import { Order, OrderStatus } from '../orders/order.entity';
import { ChatMessage } from '../chat/chat-message.entity';

/** How long an identical report counts as the same one */
const SAME_REPORT_MS = 10 * 60 * 1000;
/** The app names the person and the gig, not a message, so the team gets the newest of what the two wrote. */
const REPORTED_MESSAGES = 30;

/**
 * Reporting and blocking (App Store guideline 1.2 for apps with
 * user-generated content). Blocks are symmetric in effect: once either side
 * blocks the other, neither sees the other's orders, can accept the other's
 * orders, or can message the other.
 */
@Injectable()
export class SafetyService {
  private readonly logger = new Logger(SafetyService.name);
  /** Each holds a database connection while its mail goes out. What has to wait too long is left to the sweep. */
  private readonly mailing = new Turnstile(1);

  constructor(
    @InjectRepository(Report)
    private reportsRepository: Repository<Report>,
    @InjectRepository(UserBlock)
    private blocksRepository: Repository<UserBlock>,
    private dataSource: DataSource,
    private mailService: MailService,
  ) {}

  async createReport(reporterId: string, dto: CreateReportDto): Promise<Report> {
    if (!dto.reportedUserId && !dto.orderId && !dto.messageId) {
      throw new BadRequestException(
        'A report must reference a user, an order or a message',
      );
    }
    if (dto.reportedUserId?.toLowerCase() === reporterId) {
      throw new BadRequestException('You cannot report yourself');
    }

    const content = await this.reportedWords(reporterId, dto);
    const { report, isNew } = await this.dataSource.transaction(async (manager) => {
      // The same one sent twice at once, also to two servers
      await manager.query(`SELECT pg_advisory_xact_lock(hashtext('report'), hashtext($1))`, [reporterId]);
      // Sent again because the first answer never reached them
      const same = await manager.findOneBy(Report, {
        reporterId,
        reportedUserId: dto.reportedUserId ?? IsNull(),
        orderId: dto.orderId ?? IsNull(),
        messageId: dto.messageId ?? IsNull(),
        reason: dto.reason,
        details: dto.details ?? IsNull(),
        // With something new in the chat, it is worth reading again
        content: content ?? IsNull(),
        createdAt: MoreThan(new Date(Date.now() - SAME_REPORT_MS)),
      });
      if (same) return { report: same, isNew: false };
      const saved = await manager.save(manager.create(Report, { ...dto, reporterId, content }));
      return { report: saved, isNew: true };
    });
    if (!isNew) return report;

    // Reports are reviewed by hand, within the 24 hours that the app promises
    this.logger.warn(
      `NEW_REPORT id=${report.id} reason=${report.reason} reporter=${reporterId} ` +
        `user=${report.reportedUserId ?? '-'} order=${report.orderId ?? '-'} ` +
        `message=${report.messageId ?? '-'}`,
    );
    void this.mailReport(report.id);

    return report;
  }

  private async reportedWords(reporterId: string, { reportedUserId, orderId, messageId }: CreateReportDto): Promise<string | null> {
    const { manager } = this.dataSource;
    const gig = orderId && (await manager.findOneBy(Order, { id: orderId }));
    const message = messageId && (await manager.findOneBy(ChatMessage, { id: messageId }));
    const words = [message && `Message: ${message.message}`, gig && `Gig: ${gig.title}\n${gig.description ?? ''}`.trim()];
    if (gig && !message && reportedUserId) words.push(await this.chatBetween(reporterId, reportedUserId, gig));
    return words.filter(Boolean).join('\n\n') || null;
  }

  private async chatBetween(reporterId: string, reportedId: string, gig: Order): Promise<string | null> {
    const helpers = [gig.helperId, ...gig.pastHelperIds];
    const isTheirs = [[reporterId, reportedId], [reportedId, reporterId]].some(
      ([owner, helper]) => owner === gig.requesterId && helpers.includes(helper),
    );
    if (!isTheirs) return null;
    // What the poster wrote to a helper before this one is not theirs. When an earlier one left is not known
    const isCurrent = [reporterId, reportedId].includes(gig.helperId);
    const note = isCurrent ? '' : '. What the poster wrote may have been for another helper';
    const newest = await this.dataSource.manager.find(ChatMessage, {
      where: {
        orderId: gig.id,
        senderId: In([reporterId, reportedId]),
        ...(isCurrent && gig.chatSince && { createdAt: MoreThanOrEqual(gig.chatSince) }),
      },
      order: { createdAt: 'DESC' },
      take: REPORTED_MESSAGES,
    });
    if (!newest.length) return null;
    const lines = newest.reverse().map(
      ({ senderId, createdAt, message }) =>
        `${createdAt.toISOString().slice(0, 16).replace('T', ' ')} ${senderId === reportedId ? 'Reported person' : 'Reporter'}: ${message}`,
    );
    return `Chat (newest ${lines.length}, UTC${note}):\n${lines.join('\n')}`;
  }

  /** Mail can be down, and nobody else hears of a report. */
  async mailUnsentReports(): Promise<void> {
    const unsent = await this.reportsRepository.find({ where: { mailedAt: IsNull() }, order: { createdAt: 'ASC' }, take: 20 });
    for (const { id } of unsent) await this.mailReport(id);
  }

  private async mailReport(id: string): Promise<void> {
    try {
      await this.mailing.run(() => this.dataSource.transaction(async (manager) => {
        // Not one that is being mailed right now, by this server or another
        const report = await manager.findOne(Report, {
          where: { id, mailedAt: IsNull() },
          lock: { mode: 'pessimistic_write', onLocked: 'skip_locked' },
        });
        if (!report) return;
        const message = report.messageId && (await manager.findOneBy(ChatMessage, { id: report.messageId }));
        const gig =
          (report.orderId || message) &&
          (await manager.findOneBy(Order, { id: report.orderId ?? (message as ChatMessage).orderId }));
        const who = async (id?: string | null) => {
          const user = id && (await manager.findOneBy(User, { id }));
          if (!user) return '-';
          return user.deletedAt ? `deleted account (${id})` : `${user.name} <${user.email}> (${id})`;
        };
        // The gig's poster, unless a message or a person was named
        const about = report.reportedUserId ?? (message ? message.senderId : gig ? gig.requesterId : null);
        const act = [
          gig && [OrderStatus.PENDING, OrderStatus.ACCEPTED].includes(gig.status) && `Remove the gig: node dist/scripts/moderate.js remove-gig ${gig.id}`,
          about && `Suspend the user: node dist/scripts/moderate.js suspend ${about}`,
        ].filter(Boolean);
        await this.mailService.send(
          process.env.SUPPORT_EMAIL ?? 'team@pin-gig.com',
          `[PinGig] New report: ${report.reason}`,
          `Someone reported content. Review it within 24 hours.\n\n` +
            `Report: ${report.id}\nReason: ${report.reason}\nReported by: ${await who(report.reporterId)}\n` +
            `User: ${await who(about)}\nGig: ${gig ? `${gig.id} ("${gig.title}", ${gig.status.toLowerCase()})` : (report.orderId ?? '-')}\n` +
            `Message: ${report.messageId ?? '-'}\n\nDetails:\n${report.details ?? '-'}\n\nWhat was reported:\n${report.content ?? '-'}\n\n${act.join('\n')}`,
        );
        await manager.update(Report, id, { mailedAt: new Date() });
      }));
    } catch (error) {
      this.logger.error(`Could not mail report ${id}: ${error.message}`);
    }
  }

  async blockUser(blockerId: string, blockedId: string): Promise<void> {
    if (blockerId === blockedId.toLowerCase()) {
      throw new BadRequestException('You cannot block yourself');
    }
    const target = await this.dataSource
      .getRepository(User)
      .findOne({ where: { id: blockedId } });
    if (!target) {
      throw new NotFoundException('User not found');
    }
    await this.dataSource.transaction(async (manager) => {
      await this.lockPair(manager, blockerId, blockedId, 'pg_advisory_xact_lock');
      await manager
        .createQueryBuilder()
        .insert()
        .into(UserBlock)
        .values({ blockerId, blockedId })
        .orIgnore()
        .execute();
    });
  }

  /**
   * No block between these two gets in until the transaction ends, so what it
   * found about one still holds when it is saved. Take it before any user row.
   */
  async holdBlocks(manager: EntityManager, a: string, b: string): Promise<void> {
    await this.lockPair(manager, a, b, 'pg_advisory_xact_lock_shared');
  }

  private async lockPair(manager: EntityManager, a: string, b: string, lock: string): Promise<void> {
    const pair = [a, b].map((id) => id.toLowerCase()).sort().join();
    await manager.query(`SELECT ${lock}(hashtext('block'), hashtext($1))`, [pair]);
  }

  async unblockUser(blockerId: string, blockedId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const { affected } = await manager.delete(UserBlock, { blockerId, blockedId });
      if (affected) await noteChatWasShut(manager, '($1, $2) IN ((o."requesterId", o."helperId"), (o."helperId", o."requesterId"))', [blockerId, blockedId]);
    });
  }

  async listBlocked(blockerId: string) {
    const rows = await this.blocksRepository
      .createQueryBuilder('b')
      .innerJoin(User, 'u', 'u.id = b.blockedId')
      .select(['b.blockedId AS "id"', 'u.name AS "name"', 'b.createdAt AS "blockedAt"'])
      .where('b.blockerId = :blockerId', { blockerId })
      .orderBy('b.createdAt', 'DESC')
      .getRawMany();
    return rows;
  }

  async hasBlocked(blockerId: string, blockedId: string): Promise<boolean> {
    return this.blocksRepository.existsBy({ blockerId, blockedId });
  }

  /** True if either user has blocked the other. */
  async isBlockedEitherWay(
    a: string,
    b: string,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<boolean> {
    if (!a || !b) return false;
    const count = await manager
      .getRepository(UserBlock)
      .createQueryBuilder('b')
      .where(
        '(b.blockerId = :a AND b.blockedId = :b) OR (b.blockerId = :b AND b.blockedId = :a)',
        { a, b },
      )
      .getCount();
    return count > 0;
  }
}

/**
 * SQL fragment selecting every user id that is blocked by, or has blocked,
 * the user bound to :blockUserId. Used to filter query builders.
 */
export const BLOCKED_USER_IDS_SQL = `(
  SELECT ub."blockedId" FROM user_blocks ub WHERE ub."blockerId" = :blockUserId
  UNION
  SELECT ub."blockerId" FROM user_blocks ub WHERE ub."blockedId" = :blockUserId
)`;
