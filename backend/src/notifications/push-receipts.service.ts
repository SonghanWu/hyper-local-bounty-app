import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Expo, ExpoPushMessage, ExpoPushTicket } from 'expo-server-sdk';
import { In, Repository } from 'typeorm';
import { atMost } from '../common/at-most';
import { MailService } from '../mail/mail.service';
import { RedisService } from '../redis/redis.service';
import { User } from '../users/user.entity';

/** Member: receipt id and push token. Score: when it was sent. */
const WAITING = 'push:receipts';
/** Expo has them ready after about 15 minutes and deletes them after 24 hours. */
const READY_AFTER_MS = 15 * 60 * 1000;
const GONE_AFTER_MS = 23 * 60 * 60 * 1000;
const AT_ONCE = 300;
const REDIS_WAIT_MS = 1000;

/** Redis can take a command and never answer, and then no later run would start either. */
async function answered<T>(command: Promise<T>): Promise<T> {
  let answer: { value: T } | undefined;
  await atMost(5 * REDIS_WAIT_MS, command.then((value) => void (answer = { value })));
  if (!answer) throw new Error('Redis does not answer');
  return answer.value;
}

/**
 * Expo's first answer only says that it took a push. Whether Apple or Google
 * took it too, or the app is gone from the phone, stands in a receipt later on.
 * https://docs.expo.dev/push-notifications/sending-notifications/#push-receipts
 */
@Injectable()
export class PushReceiptsService {
  private readonly logger = new Logger(PushReceiptsService.name);

  constructor(
    @InjectRepository(User)
    private usersRepository: Repository<User>,
    private redisService: RedisService,
    private mailService: MailService,
  ) {}

  /** Never fails: the pushes themselves are on their way. */
  async expect(messages: ExpoPushMessage[], tickets: ExpoPushTicket[]): Promise<void> {
    const members = (tickets ?? []).flatMap((ticket, i) =>
      ticket?.status === 'ok' && ticket.id ? [{ score: Date.now(), value: `${ticket.id} ${messages[i].to}` }] : [],
    );
    if (!members.length) return;
    const failed = (error: Error) => this.logger.warn(`Push receipts will not be read: ${error.message}`);
    try {
      // Redis can take a command and never answer
      await atMost(REDIS_WAIT_MS, this.redisService.getClient().zAdd(WAITING, members), failed);
    } catch (error) {
      failed(error);
    }
  }

  async read(expo: Expo, now = Date.now()): Promise<void> {
    const redis = this.redisService.getClient();
    await answered(redis.zRemRangeByScore(WAITING, 0, now - GONE_AFTER_MS));
    const faults = new Map<string, string>();
    try {
      for (let late = 0; ; ) {
        const due = await answered(redis.zRangeByScore(WAITING, 0, now - READY_AFTER_MS, { LIMIT: { offset: late, count: AT_ONCE } }));
        if (!due.length) return;
        const tokens = new Map(due.map((value) => value.split(' ') as [string, string]));
        // An error leaves them for the next run
        const receipts = await expo.getPushNotificationReceiptsAsync([...tokens.keys()]);
        const gone: string[] = [];
        for (const [id, receipt] of Object.entries(receipts)) {
          if (receipt.status !== 'error') continue;
          const reason = receipt.details?.error ?? 'unknown';
          if (reason === 'DeviceNotRegistered') gone.push(tokens.get(id)!);
          // Too many to one phone is over by itself
          else if (reason !== 'MessageRateExceeded') faults.set(reason, receipt.message);
        }
        if (gone.length) await this.usersRepository.update({ expoPushToken: In(gone) }, { expoPushToken: null });
        // Expo leaves out what it has no receipt for yet: asked again next time
        const read = due.filter((value) => receipts[value.split(' ')[0]]);
        if (read.length) await answered(redis.zRem(WAITING, read));
        late += due.length - read.length;
      }
    } finally {
      for (const [reason, message] of faults) await this.tellTeam(reason, message);
    }
  }

  /** For example after the key for Google or Apple ran out: nobody gets any push then, and nothing else shows it. */
  private async tellTeam(reason: string, message: string): Promise<void> {
    this.logger.error(`PUSH_NOT_DELIVERED ${reason}: ${message}`);
    try {
      // Claimed only once the mail left: a server that dies or a mail that fails leaves it to the next one
      await this.usersRepository.manager.transaction(async (manager) => {
        const claimed = await manager.query(
          `INSERT INTO team_notices (key) VALUES ($1)
           ON CONFLICT (key) DO UPDATE SET "createdAt" = now() WHERE team_notices."createdAt" < now() - interval '1 day'
           RETURNING key`,
          [`push ${reason}`],
        );
        if (!claimed.length) return;
        await this.mailService.send(
          process.env.SUPPORT_EMAIL ?? 'team@pin-gig.com',
          `[PinGig] Notifications do not reach phones: ${reason}`,
          `Apple or Google refused notifications that PinGig sent.\n\nReason: ${reason}\n${message}\n\n` +
            'What it means: https://docs.expo.dev/push-notifications/sending-notifications/#individual-errors\n\n' +
            'You get this mail at most once a day for each reason.',
        );
      });
    } catch (error) {
      this.logger.error(`Could not mail the team about pushes: ${error.message}`);
    }
  }
}
