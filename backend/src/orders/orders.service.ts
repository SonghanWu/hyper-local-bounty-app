import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager, FindOptionsWhere, In, IsNull, LessThanOrEqual, MoreThan, Not } from 'typeorm';
import { CancelOutcome } from './dto/cancel-order.dto';
import { UnsentMail } from './unsent-mail.entity';
import { assertMayPost, LIMITS, UNTAKEN_DAYS } from './fair-use';
import { Order, OrderPaymentStatus, OrderStatus } from './order.entity';
import { withAgentNote } from '../agents/agent-policy';
import { CreateOrderDto, DESCRIPTION_MAX } from './dto/create-order.dto';
import { UpdateOrderDto } from './dto/update-order.dto';
import { AcceptOrderDto } from './dto/accept-order.dto';
import { NearbyOrdersDto } from './dto/nearby-orders.dto';
import { LocationGateway } from '../location/location.gateway';
import {
  WalletService,
  DEFAULT_PLATFORM_FEE_PERCENTAGE,
  toCents,
} from '../wallet/wallet.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ModerationService } from '../moderation/moderation.service';
import { MAX_SHIFT_METERS, PUBLIC_SPOT_SQL, publicSpot } from './public-spot';
import { CHAT_WAS_SHUT } from '../safety/chat-was-shut';
import { SafetyService, BLOCKED_USER_IDS_SQL } from '../safety/safety.service';
import { UsersService } from '../users/users.service';
import { RedisService } from '../redis/redis.service';
import { MailService, PASSWORD_CHANGED } from '../mail/mail.service';
import { HelperAlreadyPaid, HelperCannotBePaid, isRefusal, PaymentIssue, PaymentsService } from '../payments/payments.service';
import { ChatMessage } from '../chat/chat-message.entity';
import { User } from '../users/user.entity';
import { DemoGroup, demoGroupOf, demoGroupOfOrder } from './review-demo';
import { MonthlyPayout } from './monthly-payout.entity';
import { atMost } from '../common/at-most';
import { allTold, beforeLeaving } from '../common/before-leaving';
import { surely } from '../common/surely';
import { Turnstile } from '../common/turnstile';
import { choiceSetting, numberSetting } from '../common/settings';
import {
  BedrockDisputeJudge,
  DisputeCase,
  DisputeJudge,
  DisputeRuling,
  FakeDisputeJudge,
  renderCase,
} from './dispute-judge';

/** The closest tasks are enough for a list or a map, and keep a busy area fast. */
const MAX_NEARBY_ORDERS = 200;
/** Of someone's finished gigs, the latest are sent to the app. */
const MAX_CLOSED_ORDERS = 800;
/** How long a helper has to answer a cancellation before it goes through. */
export const CANCEL_RESPONSE_MS = 48 * 60 * 60 * 1000;
/** How long a requester has to confirm or dispute finished work before it is paid. */
export const DONE_RESPONSE_MS = 72 * 60 * 60 * 1000;
/** Far longer than a review takes. */
const AI_CLAIM_MS = 30 * 60 * 1000;
/** How long Stripe waits for push and mail before it gets its answer */
const NEWS_WAIT_MS = 2000;
/** Stripe waits longer than this for an answer, and without one it sends the news again. */
const RETURNED_PAYOUT_WAIT_MS = 4000;
/** Users are promised a decision long before this. */
const DISPUTE_REMINDER_MS = 3 * 24 * 60 * 60 * 1000;
/** A deadline that is told later than this no longer helps. */
const MAIL_AGAIN_MS = 24 * 60 * 60 * 1000;
/** Of the 25 seconds that main.ts gives everything. */
const STOP_WAIT_MS = 10_000;
/** A payday that is running when the server is told to stop goes on this long. */
const PAYOUTS_WHILE_STOPPING_MS = 5_000;
/** For everything that keeps failing: a reminder to the team this often. */
const REMIND_TEAM = '7 days';
const PAYOUT_RETURNED = 'Your PinGig payout was returned';
const PAYOUT_CANCELED = 'Your PinGig payout was canceled';
const PAYOUT_NOT_SENT = 'Your PinGig payout could not be sent';
const NOT_AVAILABLE = 'This gig is no longer available';
/** Which helper the requester's gig page last showed, for apps that don't say so when they confirm. */
const shownHelperKey = (orderId: string) => `gig:shown-helper:${orderId}`;
const SHOWN_HELPER_SECONDS = 90 * 24 * 60 * 60;
const REDIS_WAIT_MS = 1000;
/** Between two pieces of news in unsentTeamMail. */
const NEXT_NEWS = '\n\n=====\n\n';
const CANCEL_SWEEP_MS = numberSetting('CANCEL_SWEEP_SECONDS', 600, { min: 1 }) * 1000;
/** With a run every ten minutes, about an hour. */
const FAILS_BEFORE_MAIL = 6;
/** How long both sides get to explain in the chat before the automatic review. */
export const AI_DISPUTE_DELAY_MS = numberSetting('AI_DISPUTE_DELAY_HOURS', 24) * 60 * 60 * 1000;
const AI_DISPUTE_MIN_CONFIDENCE = numberSetting('AI_DISPUTE_MIN_CONFIDENCE', 0.8, { max: 1 });

/**
 * The payday after this month (YYYY-MM), by name. Paydays start at 00:00 UTC,
 * still the evening before in America, where "the 1st of next month" reads as
 * a month too early.
 */
const paydayAfter = (month: string) =>
  new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1))
    .toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
// One whole command per line: "refund|payout", pasted into a shell, would refund
export const settleCommand = (orderId: string) =>
  ['refund', 'payout'].map((outcome) => `\nnode dist/scripts/resolve-dispute.js ${orderId} ${outcome}`).join('');

/** AI_DISPUTES=bedrock settles disputes with Amazon Bedrock, =fake for tests, unset = by hand. */
function makeDisputeJudge(): DisputeJudge | null {
  const mode = choiceSetting('AI_DISPUTES', ['bedrock', 'fake']);
  if (mode === 'fake' && process.env.NODE_ENV !== 'production') return new FakeDisputeJudge();
  if (mode === 'bedrock') {
    return new BedrockDisputeJudge(
      process.env.AI_DISPUTE_MODEL_ID ?? 'us.amazon.nova-pro-v1:0',
      process.env.AWS_REGION ?? 'us-east-1',
    );
  }
  return null;
}

export enum CancelAnswer {
  APPROVE = 'approve',
  DECLINE = 'decline',
}

/** An AI agent that writes a gig for its owner (AgentsService). */
export interface DraftingAgent {
  keyId: string;
  name: string;
  /** Throws if it may not write another one. */
  assertAllowed(manager: EntityManager): Promise<void>;
}

interface OrderUpdate {
  to: string;
  payload: { orderId: string; title: string; status: string; message: string };
  /** On a locked screen, if the message is not for everyone's eyes. */
  push?: string;
  /** Held in unsent_mails, for news that is mailed too (see holdUpdateMail). */
  mail?: number;
}

/** A gig that was taken for longer than this is announced again when its helper leaves. */
const ANNOUNCE_AGAIN_MS = 10 * 60 * 1000;

const PRACTICE = 'This is a practice gig, so no real money moves.';

/** Not by its title. */
const speaksOfMoney = ({ payload }: OrderUpdate) => /\b(paid|pays?|payment|refund(ed|s)?|reward)\b/i.test(payload.message.replace(/".*"/s, ''));

/** Said by the app's own questions as well (OrderDetailScreen). */
function sayIfPractice(order: Order, update: OrderUpdate): OrderUpdate {
  if (!order.isDemo || !speaksOfMoney(update)) return update;
  // Two people can share one payload, but not the push
  const add = (text: string) => (text.endsWith(PRACTICE) ? text : `${text}${/[.!?]$/.test(text) ? '' : '.'} ${PRACTICE}`);
  update.payload.message = add(update.payload.message);
  if (update.push) update.push = add(update.push);
  return update;
}

@Injectable()
export class OrdersService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(OrdersService.name);
  private sweepTimer?: NodeJS.Timeout;
  private readonly running = new Map<string, Promise<void>>();
  /** The dispute this server is asking the model about. */
  private reviewing: { id: string; aiClaimedAt: Date } | null = null;
  private isStopping = false;
  /** When a shutdown has gone on so long that a new payout might be cut off halfway. */
  private noPayoutsFrom = Infinity;
  /** The next sweep goes on after it, so that nobody waits behind addresses that are always refused. */
  private lastMailTried = 0;
  /** Month (YYYY-MM) whose helper payouts this server finished without errors. */
  private payoutsDoneFor: string | null = null;
  /** Settles disputes automatically when configured (see makeDisputeJudge). */
  disputeJudge: DisputeJudge | null = makeDisputeJudge();

  /** Each holds a database connection while its mail goes out. With those of money, agents and reports, fewer than there are. */
  private readonly heldPlaces = new Turnstile(2);

  constructor(
    @InjectRepository(Order)
    private ordersRepository: Repository<Order>,
    private dataSource: DataSource,
    private locationGateway: LocationGateway,
    private walletService: WalletService,
    private notificationsService: NotificationsService,
    private moderationService: ModerationService,
    private safetyService: SafetyService,
    private paymentsService: PaymentsService,
    private usersService: UsersService,
    private mailService: MailService,
    private redisService: RedisService,
  ) {
    // A Stripe-paid order becomes visible only once the payment succeeds,
    // so that is when nearby helpers get notified.
    this.paymentsService.onOrderPaid = (order) => beforeLeaving(this.notifyNearbyHelpers(order));
    this.paymentsService.onPaymentIssue = (issue) => this.handlePaymentIssue(issue);
    // By mail only: whoever still has the app open is told on the screen
    this.paymentsService.onLateRefund = async (manager, order) => {
      const id = await this.holdMail(manager, {
        userId: order.requesterId,
        orderId: order.id,
        state: this.stateFrom(order),
        message: `Your card was charged for "${order.title}" just as you cancelled it, so the full $${Number(order.rewardAmount).toFixed(2)} is on its way back to your card. Banks take a few days to show it.`,
      });
      return () => void beforeLeaving(this.sendHeld(id));
    };
    this.paymentsService.onLateRefundRefused = (orderId, error) =>
      this.reportOnce(
        orderId,
        `Late payment not refunded for order ${orderId}`,
        `The requester's card was charged after they had cancelled, and Stripe refuses the refund: ${error.message}\n\nStripe repeats the event for a few days, and PinGig tries again each time. If it is still not refunded after that, refund it in the Stripe dashboard.`,
      );
    this.paymentsService.onPayoutSent = (helper, cents, key) =>
      beforeLeaving(this.tellOfPayout(helper, cents, key));
    this.paymentsService.onPayoutReturned = (account, payout, canceled) =>
      this.handlePayoutReturned(account, payout, canceled);
    this.paymentsService.onPayoutsOff = (helper, cents, month, forGood) =>
      beforeLeaving(this.tellOfPayoutsOff(helper, cents, month, forGood));
    this.paymentsService.onAccountGone = (helper, account, found) => beforeLeaving(this.tellOfGoneAccount(helper, account, found));
    this.paymentsService.onTransfersOff = (helper, account) => beforeLeaving(this.tellOfTransfersOff(helper, account));
  }

  onApplicationBootstrap() {
    this.sweepTimer = setInterval(() => this.sweep(), CANCEL_SWEEP_MS);
  }

  private async sweep(): Promise<void> {
    let payday: Promise<void> | undefined;
    await Promise.all([
      this.oneAtATime('Order deadlines', async () => {
        await this.step('Cancel requests', () => this.expireCancelRequests());
        await this.step('Unanswered work', () => this.payUnansweredOrders());
        await this.step('Untaken gigs', () => this.refundUntakenGigs());
        await this.step('Owed helpers', () => this.repayOwedHelpers());
        // By itself: with many helpers it takes hours, and refunds and reports can't wait that long.
        // After the above, so that what was just paid is in the balance
        payday = this.oneAtATime('Payday', () => this.step('Monthly payouts', () => this.monthlyHelperPayouts()));
        await this.step('Team mails', () => this.retryTeamMails());
        await this.step('Reports', () => this.safetyService.mailUnsentReports());
      }),
      this.oneAtATime('Delayed mails', () => this.step('Mails', () => this.retryMails())),
      this.oneAtATime('Push receipts', () => this.step('Push receipts', () => this.notificationsService.readReceipts())),
      this.oneAtATime('Old positions', () => this.step('Old positions', () => this.notificationsService.forgetOldPositions())),
      // By itself, so that a slow model doesn't hold up anyone's money
      this.oneAtATime('Dispute review', async () => {
        await this.step('Disputes', () => this.settleDisputes());
        await this.step('Dispute reminders', () => this.remindOfDisputes());
      }),
    ]);
    await payday;
  }

  /** How often each timer has failed since it last worked. */
  private readonly failing = new Map<string, number>();

  /** What keeps failing must not hold up what comes after it. */
  private async step(name: string, work: () => Promise<void>): Promise<void> {
    try {
      await work();
      this.failing.delete(name);
    } catch (error) {
      this.logger.error(`${name} failed: ${error.message}`);
      const times = (this.failing.get(name) ?? 0) + 1;
      this.failing.set(name, times);
      // One bad moment passes by itself; this long it stands still, and nothing else would say so
      if (times >= FAILS_BEFORE_MAIL) await this.tellOfFailing(name, error.message);
    }
  }

  /** Once a day for each, from whichever server notices. */
  private async tellOfFailing(name: string, reason: string): Promise<void> {
    await this.dataSource
      .transaction(async (manager) => {
        if (!(await this.noteOnce(manager, `failing ${name} ${new Date().toISOString().slice(0, 10)}`))) return;
        await this.tellTeam(
          `PinGig's timer "${name}" keeps failing`,
          `It has failed ${FAILS_BEFORE_MAIL} times in a row, so what it does is not happening now: people may be waiting for money or news.\n\nThe last error: ${reason}\n\nThe server's log has "${name} failed". This mail comes once a day while it goes on.`,
        );
      })
      .catch((error) => this.logger.error(`Could not tell the team that ${name} keeps failing: ${error.message}`));
  }

  /** A payday can take longer than the time to the next run. */
  private async oneAtATime(name: string, work: () => Promise<void>): Promise<void> {
    if (this.running.has(name)) return;
    const run = work().finally(() => this.running.delete(name));
    this.running.set(name, run);
    await run;
  }

  /**
   * Disputes older than AI_DISPUTE_DELAY_HOURS are reviewed once by the
   * dispute judge. A confident refund or payout is carried out; anything else
   * waits for PinGig, who is emailed either way. Several servers can run this:
   * each order is claimed with a conditional update first. A claim runs out,
   * so a server that stops halfway doesn't leave the money held for good.
   */
  async settleDisputes(now = new Date()): Promise<void> {
    if (!this.disputeJudge) return;
    const cutoff = new Date(now.getTime() - AI_DISPUTE_DELAY_MS);
    const free = '"aiReviewedAt" IS NULL AND ("aiClaimedAt" IS NULL OR "aiClaimedAt" <= :expired)';
    const expired = new Date(now.getTime() - AI_CLAIM_MS);
    const candidates = await this.ordersRepository
      .createQueryBuilder('o')
      .where('o.status = :status', { status: OrderStatus.ACCEPTED })
      .andWhere(free, { expired })
      .andWhere(
        '((o."disputedAt" IS NOT NULL AND o."disputedAt" <= :cutoff) OR (o."cancelDeclinedAt" IS NOT NULL AND o."cancelDeclinedAt" <= :cutoff AND o."doneAt" IS NULL))',
        { cutoff },
      )
      .andWhere('o."chargebackAt" IS NULL')
      .orderBy('o."updatedAt"', 'ASC')
      .limit(10)
      .getMany();
    for (const order of candidates) {
      if (this.isStopping) return;
      const claimed = await this.ordersRepository
        .createQueryBuilder()
        .update(Order)
        .set({ aiClaimedAt: now })
        .where(`id = :id AND ${free}`, { id: order.id, expired })
        .execute();
      if (!claimed.affected) continue;
      this.reviewing = { id: order.id, aiClaimedAt: now };
      try {
        await this.settleDispute(order);
        await this.ordersRepository.update({ id: order.id, aiClaimedAt: now }, { aiReviewedAt: now });
      } catch (error) {
        if (await this.isSettled(order.id)) continue;
        // Let a later sweep try again.
        await this.ordersRepository.update({ id: order.id, aiClaimedAt: now }, { aiClaimedAt: null });
        // Meanwhile the bank reviews the payment, and the team has heard of that
        if (await this.ordersRepository.existsBy({ id: order.id, chargebackAt: Not(IsNull()) })) continue;
        this.logger.error(`AI dispute review failed for order ${order.id}: ${error.message}`);
        await this.reportOnce(
          order.id,
          'Automatic dispute review failed',
          `The automatic review of order ${order.id} ("${order.title}") failed: ${error.message}\n\nIt is retried on every sweep. To settle it by hand: ${settleCommand(order.id)}`,
        );
      } finally {
        this.reviewing = null;
      }
    }
  }

  /** The two of them can end a gig while the judge is thinking. */
  private async isSettled(orderId: string): Promise<boolean> {
    return !(await this.ordersRepository.existsBy({ id: orderId, status: OrderStatus.ACCEPTED }));
  }

  private async settleDispute(order: Order): Promise<void> {
    const messages = await this.dataSource
      .getRepository(ChatMessage)
      .createQueryBuilder('m')
      .where('m.orderId = :orderId', { orderId: order.id })
      .andWhere('m.senderId IN (:...ids)', { ids: [order.requesterId, order.helperId] })
      .andWhere('m.createdAt >= :since', { since: order.chatSince ?? new Date(0) })
      .orderBy('m.createdAt', 'ASC')
      .getMany();
    const first = (what: keyof Order['happenedAt']) =>
      order.happenedAt?.[what] ? new Date(order.happenedAt[what]) : order[what];
    const input: DisputeCase = {
      kind: order.disputedAt ? 'problem_reported' : 'cancel_declined',
      title: order.title,
      description: order.description ?? null,
      rewardUsd: Number(order.rewardAmount),
      acceptedAt: order.acceptedAt ?? null,
      doneAt: first('doneAt'),
      disputedAt: first('disputedAt'),
      cancelRequestedAt: first('cancelRequestedAt'),
      cancelDeclinedAt: first('cancelDeclinedAt'),
      messages: messages.map((m) => ({
        from: m.senderId === order.requesterId ? 'requester' : 'helper',
        at: m.createdAt,
        text: m.message,
      })),
    };
    // Asked once: if paying fails, only the payment is tried again
    const ruling: DisputeRuling = order.aiRuling ?? (await this.disputeJudge.judge(input));
    if (!order.aiRuling) await this.ordersRepository.update({ id: order.id, chargebackAt: IsNull() }, { aiRuling: ruling });
    if (await this.isSettled(order.id)) return;
    // The chat is closed to both then, and the judge doesn't see what they emailed instead
    const silenced =
      (await this.isChatClosed(order)) ||
      (await this.dataSource.query('SELECT 1 FROM team_notices WHERE key = $1', [`${CHAT_WAS_SHUT}${order.id}`])).length > 0;
    const confident =
      ruling.decision !== 'needs_human' && ruling.confidence >= AI_DISPUTE_MIN_CONFIDENCE && !silenced;
    this.logger.warn(
      `AI_DISPUTE order=${order.id} decision=${ruling.decision} confidence=${ruling.confidence} applied=${confident}`,
    );
    const summary = `Order: ${order.id} ("${order.title}", $${order.rewardAmount})\n${await this.people(order)}\n\nDecision: ${ruling.decision} (confidence ${ruling.confidence})\nReason: ${ruling.reason}${silenced ? '\nNot applied: one is or was suspended or blocked by the other, so the chat was closed and their side may be in an email to the team. Read that first.' : ''}`;
    if (!confident) {
      // Nobody else hears of it: if this fails, the next sweep tries again
      await this.tellTeam(
        'Dispute needs a person',
        `The automatic review could not settle this dispute.\n\n${summary}\n\nSettle it with: ${settleCommand(order.id)}\n\n${renderCase(input)}`,
      );
      return;
    }
    const appeal = 'If you think this is wrong, email team@pin-gig.com within 7 days.';
    await this.resolveDispute(order.id, ruling.decision as 'refund' | 'payout', ruling.reason, appeal, `Dispute settled automatically\n\n${summary}`);
    await this.sendUnsentTeamMail(order.id);
  }

  /** The mail that asks for a person can be missed, and the money stays held until someone acts. */
  private async remindOfDisputes(): Promise<void> {
    const waiting = await this.ordersRepository
      .createQueryBuilder('o')
      .where('o.status = :status', { status: OrderStatus.ACCEPTED })
      .andWhere('(o."disputedAt" <= :old OR (o."cancelDeclinedAt" <= :old AND o."doneAt" IS NULL))', {
        old: new Date(Date.now() - DISPUTE_REMINDER_MS),
      })
      .andWhere('o."chargebackAt" IS NULL')
      .orderBy('o.id')
      .getMany();
    for (const order of waiting) {
      await this.reportOnce(
        order.id,
        'Dispute still waits for you',
        `The dispute about "${order.title}" ($${order.rewardAmount}) is more than 3 days old, and both people wait for PinGig's decision.\n\nSettle it with: ${settleCommand(order.id)}`,
      );
    }
  }

  /** Who a team mail is about, and how to reach them. */
  private async people({ requesterId, helperId }: Order, manager = this.dataSource.manager): Promise<string> {
    const who = async (id: string | null) => {
      const user = id && (await manager.findOneBy(User, { id }));
      if (!user) return 'nobody';
      const person = user.deletedAt ? 'deleted account' : `${user.name} <${user.email}>`;
      return user.stripeAccountId ? `${person}, Stripe account ${user.stripeAccountId}` : person;
    };
    return `Requester: ${await who(requesterId)}\nHelper: ${await who(helperId)}`;
  }

  /**
   * Helpers are paid out to their bank on the 1st of each month (UTC). If no
   * server got through that day without errors, there is one more try on the
   * first day that one runs.
   */
  private async monthlyHelperPayouts(now = new Date()): Promise<void> {
    const month = now.toISOString().slice(0, 7);
    if (this.payoutsDoneFor === month) return;
    const months = this.dataSource.getRepository(MonthlyPayout);
    const late = now.getUTCDate() !== 1;
    if (late && (await months.existsBy({ month }))) {
      this.payoutsDoneFor = month;
      return;
    }
    const isTooLate = () => Date.now() >= this.noPayoutsFrom;
    const { paid, failed, errors, busy } = await this.paymentsService.payOutHelpers(now, isTooLate);
    if (paid || failed) this.logger.log(`Monthly payouts ${month}: ${paid} paid, ${failed} failed`);
    // Cut short: the next server starts the month over
    if (isTooLate()) return;
    let told = false;
    if (failed) {
      try {
        // If the mail fails, the claim is undone too
        await this.dataSource.transaction(async (manager) => {
          if (!(await this.claimNotice(manager, `payouts ${month}${late ? ' last try' : ''}`))) return;
          await this.tellTeam(
            'Monthly payouts had errors',
            `${failed} helper payout(s) failed for ${month}. ${late ? 'Their money stays in their balance until next month.' : 'They are retried on every sweep today and once more tomorrow.'}\n\n${errors.join('\n')}`,
          );
        });
        told = true;
      } catch (error) {
        this.logger.error(`Could not mail the team about monthly payouts: ${error.message}`);
      }
    }
    // As long as the team can't be told, the payouts are tried again too
    if (!busy && (failed === 0 || (late && told))) {
      await months.upsert({ month }, ['month']);
      this.payoutsDoneFor = month;
    }
  }

  async onModuleDestroy() {
    clearInterval(this.sweepTimer);
    this.isStopping = true;
    this.noPayoutsFrom = Date.now() + PAYOUTS_WHILE_STOPPING_MS;
    await this.running.get('Order deadlines');
    await this.running.get('Payday');
    // Nobody tells them again, so their mails leave before the process does
    await allTold(STOP_WAIT_MS);
    await atMost(STOP_WAIT_MS, this.running.get('Dispute review') ?? Promise.resolve());
    // The model still hasn't answered: another server may ask it again right away
    if (this.reviewing) await this.ordersRepository.update(this.reviewing, { aiClaimedAt: null });
  }

  /** Again once the last request is answered, and before the database closes. Short: what hangs was waited for above. */
  async onApplicationShutdown() {
    await allTold(3000);
  }

  private async notifyNearbyHelpers(order: Order, droppedBy?: string): Promise<void> {
    await this.notificationsService.sendNewOrderNotification(
      order.id,
      order.title,
      order.rewardAmount,
      publicSpot(order),
      order.requesterId, // Don't notify the requester
      droppedBy,
      demoGroupOfOrder(order),
    );
  }

  async createOrder(
    userId: string,
    createOrderDto: CreateOrderDto,
    agent?: DraftingAgent,
  ): Promise<Order> {
    this.moderationService.assertClean(createOrderDto.title, createOrderDto.description);

    const demoGroup = await this.demoGroupOfUser(userId);
    if (agent && (demoGroup || !this.paymentsService.enabled)) {
      // Paying is how the owner approves it, so nothing may be posted without
      throw new BadRequestException('Agents can only post gigs that their owner pays for by card');
    }
    if (demoGroup) {
      // Demo account: no payment, no escrow, and no push to real users
      // nearby. Only other demo accounts of the same group can see it.
      if (this.paymentsService.enabled) this.paymentsService.assertRewardAllowed(createOrderDto.rewardAmount);
      let isNew = true;
      const posted = await this.dataSource.transaction(async (manager) => {
        await this.usersService.lockActiveUser(manager, userId);
        const earlier = await this.findEarlierTry(manager, userId, createOrderDto.id);
        if (earlier) {
          isNew = false;
          return earlier;
        }
        return manager.save(
          Order,
          manager.create(Order, {
            ...createOrderDto,
            requesterId: userId,
            status: OrderStatus.PENDING,
            escrowedAmount: 0,
            paymentStatus: OrderPaymentStatus.NOT_REQUIRED,
            isDemo: true,
            demoGroup,
          }),
        );
      });
      if (isNew) void beforeLeaving(this.notifyNearbyHelpers(posted));
      return posted;
    }

    if (this.paymentsService.enabled) {
      // Real money: the order waits for the requester's card payment and is
      // hidden from helpers until Stripe confirms it (see PaymentsService).
      this.paymentsService.assertRewardAllowed(createOrderDto.rewardAmount);
      let isNew = true;
      let approval: OrderUpdate | null = null;
      const order = await surely(this.dataSource, async (manager) => {
        await this.usersService.lockActiveUser(manager, userId);
        const earlier = await this.findEarlierTry(manager, userId, createOrderDto.id);
        if (earlier) {
          isNew = false;
          return earlier;
        }
        await agent?.assertAllowed(manager);
        await assertMayPost(manager, userId);
        const draft = await manager.save(
          Order,
          manager.create(Order, {
            ...createOrderDto,
            requesterId: userId,
            status: OrderStatus.PENDING,
            escrowedAmount: 0,
            paymentStatus: OrderPaymentStatus.REQUIRES_PAYMENT,
            agentKeyId: agent?.keyId,
          }),
        );
        if (agent) {
          approval = {
            to: userId,
            payload: {
              orderId: draft.id,
              title: draft.title,
              status: 'NEEDS_APPROVAL',
              message: `Your AI agent "${agent.name}" wants to post "${draft.title}" for $${Number(draft.rewardAmount).toFixed(2)}. Check it and pay to approve it, or cancel it. Nobody sees it until you pay.`,
            },
          };
          await this.holdUpdateMail(manager, approval);
        }
        return draft;
      });
      if (isNew) void this.notifyOrderUpdate(approval);
      return order;
    }

    // Create the order and hold its reward in escrow atomically, so a
    // requester can never post more rewards than they can actually pay.
    let isNew = true;
    const savedOrder = await this.dataSource.transaction(async (manager) => {
      await this.usersService.lockActiveUser(manager, userId);
      const earlier = await this.findEarlierTry(manager, userId, createOrderDto.id);
      if (earlier) {
        isNew = false;
        return earlier;
      }
      const order = await manager.save(
        Order,
        manager.create(Order, {
          ...createOrderDto,
          requesterId: userId,
          status: OrderStatus.PENDING,
          escrowedAmount: 0,
        }),
      );

      try {
        await this.walletService.holdEscrow(
          manager,
          userId,
          createOrderDto.rewardAmount,
          order.id,
        );
      } catch (error) {
        if (error instanceof BadRequestException && /Insufficient balance/.test(error.message)) {
          throw new BadRequestException(
            `Insufficient balance to post this gig. ${error.message.replace('Insufficient balance. ', '')}`,
          );
        }
        throw error;
      }

      order.escrowedAmount = createOrderDto.rewardAmount;
      return manager.save(Order, order);
    });

    if (!isNew) return savedOrder;
    // Send push notifications to nearby users (async, non-blocking)
    beforeLeaving(this.notifyNearbyHelpers(savedOrder))
      .catch((error) => {
        console.error('Failed to send new order notifications:', error.message);
        // Don't throw error - notification failure shouldn't block order creation
      });

    return savedOrder;
  }

  /**
   * The app picks a new gig's id and keeps it when it tries again, so an answer
   * that got lost doesn't leave two gigs.
   */
  private async findEarlierTry(manager: EntityManager, userId: string, id?: string): Promise<Order | null> {
    if (!id) return null;
    const order = await manager.findOneBy(Order, { id });
    if (order && order.requesterId !== userId) throw new BadRequestException('Could not post this gig');
    return order;
  }

  /** The demo group this user's account belongs to, or null for a real account. */
  private async demoGroupOfUser(userId: string, manager?: EntityManager): Promise<DemoGroup | null> {
    const user = await (manager ?? this.dataSource.manager).findOne(User, {
      where: { id: userId },
      select: { id: true, email: true },
    });
    return demoGroupOf(user?.email);
  }

  async findNearbyOrders(
    nearbyOrdersDto: NearbyOrdersDto,
    userId: string,
  ): Promise<Array<Order & { distance: number }>> {
    const { latitude, longitude, radius = 1000 } = nearbyOrdersDto;
    // Demo accounts see only demo orders of their own group, everyone else
    // only real ones.
    const viewerGroup = await this.demoGroupOfUser(userId);

    // Use PostGIS to calculate distance
    // ST_Distance calculates distance in meters when using geography type
    // ST_MakePoint(longitude, latitude) - note the order!
    const query = this.ordersRepository
      .createQueryBuilder('order')
      .select([
        'order.id',
        'order.title',
        'order.description',
        'order.rewardAmount',
        'order.status',
        'order.latitude',
        'order.longitude',
        'order.createdAt',
        'order.requesterId',
        'order.agentKeyId',
      ])
      .addSelect(
        `ST_Distance(
          ${PUBLIC_SPOT_SQL},
          ST_MakePoint(:longitude, :latitude)::geography
        )`,
        'distance',
      )
      .where('order.status = :status', { status: OrderStatus.PENDING })
      .andWhere('order.paymentStatus IN (:...visiblePaymentStatuses)', {
        visiblePaymentStatuses:
          this.paymentsService.enabled && !viewerGroup
            ? [OrderPaymentStatus.PAID]
            : [OrderPaymentStatus.NOT_REQUIRED, OrderPaymentStatus.PAID],
      })
      .andWhere('order.requesterId != :userId', { userId })
      .andWhere('order.isDemo = :viewerIsDemo', { viewerIsDemo: viewerGroup !== null })
      .andWhere(`order.requesterId NOT IN ${BLOCKED_USER_IDS_SQL}`, { blockUserId: userId })
      // Open until their refund goes through, and acceptOrder refuses it
      .andWhere('(SELECT u."suspendedAt" FROM users u WHERE u.id = order.requesterId) IS NULL');
    if (viewerGroup) {
      query.andWhere(`COALESCE(order.demoGroup, 'review') = :viewerGroup`, { viewerGroup });
    }
    if (viewerGroup !== 'tester') {
      // Testers are spread around the world, so they see every tester order.
      // The first is what the index is for, the second what they may know
      query.andWhere(
        `ST_DWithin(
          ST_MakePoint(order.longitude, order.latitude)::geography,
          ST_MakePoint(:longitude, :latitude)::geography,
          :reach
        ) AND ST_DWithin(
          ${PUBLIC_SPOT_SQL},
          ST_MakePoint(:longitude, :latitude)::geography,
          :radius
        )`,
        { reach: radius + MAX_SHIFT_METERS },
      );
    }
    const orders = await query
      .setParameters({ latitude, longitude, radius })
      .orderBy('distance', 'ASC')
      // Gigs at one address keep their places from one search to the next
      .addOrderBy('order.createdAt', 'DESC')
      .addOrderBy('order.id')
      .limit(MAX_NEARBY_ORDERS)
      .getRawAndEntities();

    // Combine raw distance data with entities
    return orders.entities.map((order, index) =>
      Object.assign(order, publicSpot(order), { distance: parseFloat(orders.raw[index].distance) }),
    );
  }

  async findOrderById(orderId: string): Promise<Order> {
    const order = await this.ordersRepository.findOne({
      where: { id: orderId },
      relations: ['requester', 'helper'],
    });

    if (!order) {
      throw new NotFoundException(`There is no gig ${orderId}`);
    }

    return order;
  }

  /**
   * An order as seen by one user. The two people involved always see it.
   * Anyone else sees it only while it is up for grabs, matching what
   * findNearbyOrders lists, without its exact place; otherwise it looks like
   * it doesn't exist.
   */
  async findOrderForViewer(orderId: string, viewerId: string): Promise<Order> {
    const order = await this.ordersRepository.findOne({ where: { id: orderId }, relations: ['requester', 'helper'] });
    if (!order) throw new NotFoundException(NOT_AVAILABLE);
    const isInDispute = order.status === OrderStatus.ACCEPTED && (order.disputedAt || order.cancelDeclinedAt);
    if (isInDispute && [order.requesterId, order.helperId].includes(viewerId)) {
      // Decides where the app asks them to explain. Without saying why
      Object.assign(order, { isChatClosed: await this.isChatClosed(order) });
    }
    if (order.requesterId === viewerId) {
      const earlierHelpers = await this.findEarlierHelpers(order);
      if (order.helperId) await this.noteShownHelper(order.id, order.helperId);
      // lastHelper is for apps from before earlierHelpers
      return Object.assign(order, { earlierHelpers, openUntil: await this.openUntil(order), ...(!order.helperId && { lastHelper: earlierHelpers[0] ?? null }) });
    }
    if (order.helperId === viewerId) return order;

    const isOpen =
      order.status === OrderStatus.PENDING &&
      (order.paymentStatus === OrderPaymentStatus.NOT_REQUIRED ||
        order.paymentStatus === OrderPaymentStatus.PAID);
    if (
      !isOpen ||
      order.requester.suspendedAt ||
      demoGroupOfOrder(order) !== (await this.demoGroupOfUser(viewerId)) ||
      (await this.safetyService.isBlockedEitherWay(order.requesterId, viewerId))
    ) {
      throw new NotFoundException(NOT_AVAILABLE);
    }
    return Object.assign(order, publicSpot(order), {
      isApproximate: true,
      paymentIntentId: undefined,
      stripeChargeId: undefined,
      stripeTransferId: undefined,
    });
  }

  /** When refundUntakenGigs gives the money of this gig back, if nobody takes it. */
  private async openUntil(order: Order): Promise<Date | null> {
    if (order.status !== OrderStatus.PENDING || order.paymentStatus !== OrderPaymentStatus.PAID) return null;
    if (order.isDemo || order.chargebackAt) return null;
    const { paidAt, reopenedAt } = await this.ordersRepository.findOne({
      select: ['id', 'paidAt', 'reopenedAt'],
      where: { id: order.id },
    });
    return new Date((reopenedAt ?? paidAt ?? order.createdAt).getTime() + UNTAKEN_DAYS * 24 * 60 * 60 * 1000);
  }

  private async noteShownHelper(orderId: string, helperId: string): Promise<void> {
    await this.fromRedis(() =>
      this.redisService.getClient().set(shownHelperKey(orderId), helperId, { EX: SHOWN_HELPER_SECONDS }),
    );
  }

  /** Without Redis, or with a slow one, gigs are shown and confirmed all the same. */
  private async fromRedis<T>(ask: () => Promise<T>): Promise<T | undefined> {
    let answer: T | undefined;
    const failed = (error: Error) => this.logger.warn(`Shown helper not kept: ${error.message}`);
    try {
      await atMost(REDIS_WAIT_MS, ask().then((a) => void (answer = a)), failed);
    } catch (error) {
      failed(error);
    }
    return answer;
  }

  /**
   * Who helped before and dropped out, so they can still be blocked: those who wrote,
   * latest first, as the chat goes on with the first; then those who never did.
   */
  private async findEarlierHelpers(order: Order): Promise<Array<{ id: string; name: string }>> {
    const wrote: Array<{ id: string; name: string }> = await this.dataSource
      .getRepository(ChatMessage)
      .createQueryBuilder('m')
      .innerJoin('m.sender', 'u')
      .select(['u.id AS id', 'u.name AS name'])
      .where('m.orderId = :id AND m.senderId NOT IN (:...current)', {
        id: order.id,
        current: [order.requesterId, order.helperId].filter(Boolean),
      })
      .groupBy('u.id')
      .orderBy('MAX(m.createdAt)', 'DESC')
      .getRawMany();
    const silent = order.pastHelperIds.filter((id) => id !== order.helperId && !wrote.some((user) => user.id === id));
    if (!silent.length) return wrote;
    const users = await this.dataSource.getRepository(User).find({ where: { id: In(silent), deletedAt: IsNull() }, select: ['id', 'name'] });
    return [...wrote, ...users.map(({ id, name }) => ({ id, name }))];
  }

  async findOrdersByUser(userId: string): Promise<Order[]> {
    // Both reads see the same moment: a gig that ends or reopens between them
    // would otherwise be listed twice, or not at all
    const [open, closed] = await this.dataSource.transaction('REPEATABLE READ', async (manager) => {
      const mine = (statuses: OrderStatus[], take?: number) =>
        manager.find(Order, {
          where: [
            { requesterId: userId, status: In(statuses) },
            { helperId: userId, status: In(statuses) },
          ],
          relations: ['requester', 'helper'],
          order: { createdAt: 'DESC' },
          take,
        });
      return [
        await mine([OrderStatus.PENDING, OrderStatus.ACCEPTED]),
        await mine([OrderStatus.COMPLETED, OrderStatus.CANCELLED], MAX_CLOSED_ORDERS),
      ];
    });
    return [...open, ...closed].sort((a, b) => Number(b.createdAt) - Number(a.createdAt));
  }

  async acceptOrder(orderId: string, helperId: string, seen: AcceptOrderDto = {}): Promise<Order> {
    let isNew = true;
    // Asks Stripe, so not while the gig is locked, and only if the gig is paid that way
    if (await this.ordersRepository.existsBy({ id: orderId, paymentStatus: OrderPaymentStatus.PAID })) {
      await this.paymentsService.refreshPayoutsEnabled(helperId);
    }
    const work = this.dataSource.transaction(async (manager) => {
      // Locks the row, so of several helpers only the first gets it
      const order = await this.lockOrder(manager, orderId);

      if (order.status === OrderStatus.ACCEPTED && order.helperId === helperId) {
        // They try again because the first answer never reached them
        isNew = false;
        return;
      }

      // Validate order status
      if (order.status !== OrderStatus.PENDING) {
        throw new BadRequestException(
          order.status === OrderStatus.CANCELLED
            ? 'This gig was cancelled.'
            : 'Someone else already took this gig.',
        );
      }

      // Validate user is not accepting their own order
      if (order.requesterId === helperId) {
        throw new BadRequestException('You cannot accept your own gig');
      }

      // Older apps don't say what was on the screen
      if (
        (seen.title !== undefined && seen.title !== order.title) ||
        (seen.description !== undefined && seen.description !== (order.description ?? '')) ||
        (seen.rewardAmount !== undefined && toCents(seen.rewardAmount) !== toCents(order.rewardAmount))
      ) {
        throw new BadRequestException('This gig was just changed. Read it again before you accept.');
      }

      await this.safetyService.holdBlocks(manager, order.requesterId, helperId);
      if (await this.safetyService.isBlockedEitherWay(order.requesterId, helperId, manager)) {
        throw new BadRequestException('You cannot accept this gig');
      }

      await this.usersService.lockActiveUser(manager, helperId);
      // Theirs are being cancelled, or Stripe refused the refund and the team has to try again
      if (await manager.existsBy(User, { id: order.requesterId, suspendedAt: Not(IsNull()) })) {
        throw new BadRequestException(NOT_AVAILABLE);
      }

      if (demoGroupOfOrder(order) !== (await this.demoGroupOfUser(helperId, manager))) {
        // Demo orders are only for demo accounts of the same group, and demo
        // accounts can't take real orders. Neither side normally even sees the other.
        throw new BadRequestException('You cannot accept this gig');
      }
      const toDo = { helperId, status: OrderStatus.ACCEPTED, doneAt: IsNull(), cancelDeclinedAt: IsNull() };
      if (!order.isDemo && (await manager.countBy(Order, toDo)) >= LIMITS.gigsToDo) {
        throw new BadRequestException(
          `You already have ${LIMITS.gigsToDo} gigs to do. Mark one as done, or cancel one, before you accept another.`,
        );
      }
      if (order.isDemo) {
        // No money moves for demo orders, so no payout account is needed.
      } else if (order.paymentStatus === OrderPaymentStatus.PAID) {
        await this.paymentsService.assertCanReceivePayouts(helperId, manager);
      } else if (order.paymentStatus !== OrderPaymentStatus.NOT_REQUIRED || this.paymentsService.enabled) {
        // Also one from before cards: nobody's card would pay the helper
        throw new BadRequestException('This gig has not been paid yet');
      }

      // Update order status
      order.status = OrderStatus.ACCEPTED;
      order.helperId = helperId;
      order.doneAt = null;
      order.disputedAt = null;
      order.cancelRequestedAt = null;
      order.cancelDeclinedAt = null;
      order.happenedAt = null;
      // Database time, so it compares correctly with chat_messages.createdAt
      order.acceptedAt = (() => 'CURRENT_TIMESTAMP') as any;

      await manager.save(order);
    });
    await this.orSavedAnyway(work, { id: orderId, helperId, status: OrderStatus.ACCEPTED });

    // Load relations for response
    const updatedOrder = await this.findOrderById(orderId);
    if (!isNew) return updatedOrder;

    const { requester } = updatedOrder;
    const news: OrderUpdate = {
      to: requester.id,
      payload: {
        orderId: updatedOrder.id,
        title: updatedOrder.title,
        status: 'ACCEPTED',
        message: `${updatedOrder.helper.name} accepted "${updatedOrder.title}".`,
      },
    };
    // Someone may be at their door soon, and no push would tell them
    if (!requester.pushNotificationsEnabled || !requester.expoPushToken) {
      await this.holdUpdateMail(this.dataSource.manager, news).catch((error) =>
        this.logger.error(`Could not save the mail about ${orderId} being accepted: ${error.message}`),
      );
    }
    this.notifyOrderUpdate(news);

    return updatedOrder;
  }

  async completeOrder(orderId: string, userId: string, seenHelperId?: string): Promise<Order> {
    const order = await this.confirmAndPay(orderId, userId, seenHelperId).catch(async (error) => {
      // Stripe won't pay the helper, mostly because of their account. Without "done", nothing tries again
      if (!isRefusal(error)) throw error;
      await this.reportOnce(
        orderId,
        `Helper not paid for order ${orderId}`,
        `The requester confirmed the work, but Stripe refuses to pay the helper: ${error.message}\n\nThe reward is still held, and the requester can confirm again. If the helper marked the work done, PinGig also keeps retrying from 72 hours after that.`,
      );
      throw new BadRequestException(
        'The payment to your helper did not go through, so this gig is not completed yet. The reward is still held, and the PinGig team is told. Try again later.',
      );
    });
    this.notifyOrderUpdate(sayIfPractice(order, {
      to: order.helperId,
      payload: {
        orderId: order.id,
        title: order.title,
        status: 'COMPLETED',
        message: `"${order.title}" was confirmed and you were paid.`,
      },
    }));
    return order;
  }

  /** They confirmed, and only Stripe's answer got lost: then the gig is done, and must not look open for good. */
  private async finishIfPaid(orderId: string, error: Error): Promise<never> {
    if (error instanceof HelperAlreadyPaid) {
      const { requesterId, helperId } = await this.findOrderById(orderId);
      await this.completeOrder(orderId, requesterId, helperId).catch((e) =>
        this.logger.error(`Could not complete order ${orderId}, whose helper was paid: ${e.message}`),
      );
    }
    throw error;
  }

  private async confirmAndPay(
    orderId: string,
    userId: string,
    seenHelperId?: string,
    also?: (manager: EntityManager) => Promise<void>,
  ): Promise<Order> {
    // Older apps don't say who was on the screen, so the server goes by what it last sent there
    const onScreen =
      seenHelperId ?? (await this.fromRedis(() => this.redisService.getClient().get(shownHelperKey(orderId))));
    // Lock the order row so two concurrent "complete" requests cannot both
    // pay the helper, and do the payment and the status change in ONE DB
    // transaction so money never moves without the order being COMPLETED.
    await this.moneySurely(async (manager) => {
      const order = await this.lockOrder(manager, orderId);

      // Only requester can mark order as completed
      if (order.requesterId !== userId) {
        throw new BadRequestException('Only the requester can mark this gig as completed');
      }

      // Order must be ACCEPTED to be completed
      if (order.status !== OrderStatus.ACCEPTED) {
        throw new BadRequestException(
          order.status === OrderStatus.COMPLETED
            ? 'This gig is already completed.'
            : order.status === OrderStatus.CANCELLED
              ? 'This gig was cancelled.'
              : 'Nobody has accepted this gig yet.',
        );
      }

      // The helper dropped out and another took it while the question was up
      if (onScreen && onScreen !== order.helperId) {
        throw new BadRequestException('Someone else is helping with this gig now. See who it is before you confirm.');
      }

      await this.payHelper(manager, order);
      await also?.(manager);
    }).catch((error) => this.tellIfHelperCannotBePaid(error));

    return this.findOrderById(orderId);
  }

  private async tellIfHelperCannotBePaid(error: Error): Promise<never> {
    if (error instanceof HelperCannotBePaid) await this.paymentsService.tellCannotBePaid(error);
    throw error;
  }

  private moneySurely(work: (manager: EntityManager) => Promise<void>): Promise<void> {
    return surely(this.dataSource, work, (run) => this.paymentsService.moneyTransaction(run));
  }

  /** Pay the held reward to the helper and close a locked, ACCEPTED order. */
  private async payHelper(manager: EntityManager, order: Order): Promise<void> {
    if (order.isDemo) {
      // No money moves. Marked paid out only so the demo wallets show the gig
      // the way a real one would; there is no payment or transfer behind it.
      order.paymentStatus = OrderPaymentStatus.PAID_OUT;
      console.log(`🧪 Demo order ${order.id} completed; no money moves`);
    } else if (order.paymentStatus === OrderPaymentStatus.PAID) {
      // Real money: transfer reward minus fee to the helper's Stripe account.
      const { netCents } = await this.paymentsService.payoutOrder(manager, order);
      console.log(`💸 Stripe payout for order ${order.id}: $${(netCents / 100).toFixed(2)} to helper`);
    } else try {
      const escrowCents = toCents(order.escrowedAmount ?? 0);
      const result = escrowCents > 0
        ? await this.walletService.releaseEscrow(
            manager,
            order.helperId,
            order.escrowedAmount,
            order.id,
            DEFAULT_PLATFORM_FEE_PERCENTAGE,
          )
        : // Legacy order posted before escrow existed: pay from balance
          await this.walletService.transferWithManager(
            manager,
            order.requesterId,
            order.helperId,
            order.rewardAmount,
            order.id,
            DEFAULT_PLATFORM_FEE_PERCENTAGE,
          );

      console.log(
        `💰 Payment completed for order ${order.id}: ${order.rewardAmount} (${result.netAmount} after fee)`,
      );
    } catch (error) {
      throw new BadRequestException(
        `Payment failed: ${error.message}. The gig cannot be completed.`,
      );
    }

    order.status = OrderStatus.COMPLETED;
    order.completedAt = new Date();
    order.escrowedAmount = 0;
    await manager.save(Order, order);
  }

  /** The helper says the work is done. */
  async markDone(orderId: string, helperId: string): Promise<Order> {
    let notify: OrderUpdate;
    const doneAt = new Date();
    const work = this.dataSource.transaction(async (manager) => {
      const order = await this.lockOrder(manager, orderId);
      if (order.helperId !== helperId) {
        throw new BadRequestException('Only the helper can mark this gig as done');
      }
      if (order.status !== OrderStatus.ACCEPTED) {
        throw new BadRequestException('Only an accepted gig can be marked as done');
      }
      if (order.cancelDeclinedAt) {
        throw new BadRequestException('This cancellation is being settled. Contact team@pin-gig.com.');
      }
      if (order.cancelRequestedAt) {
        throw new BadRequestException('Answer the cancellation request first');
      }
      if (order.doneAt) {
        throw new BadRequestException('You already marked this gig as done');
      }
      order.doneAt = doneAt;
      await manager.save(Order, order);
      notify = {
        to: order.requesterId,
        payload: {
          orderId: order.id,
          title: order.title,
          status: 'DONE',
          // No clock runs while the bank decides
          message: order.chargebackAt
            ? `Your helper finished "${order.title}". Nobody is paid until your bank has decided about the payment. If something is wrong with the work, report a problem.`
            : `Your helper finished "${order.title}". Confirm it or report a problem within 72 hours, or the helper is paid automatically.`,
        },
      };
      await this.holdUpdateMail(manager, notify);
    });
    await this.orSavedAnyway(work, { id: orderId, helperId, doneAt });
    this.notifyOrderUpdate(notify);
    return this.findOrderById(orderId);
  }

  /**
   * The connection can break after the database has saved everything, but before
   * it could say so. Then nobody would be told, as a second try finds it done.
   */
  private async orSavedAnyway(work: Promise<void>, saved: FindOptionsWhere<Order>): Promise<void> {
    try {
      await work;
    } catch (error) {
      if (error instanceof HttpException) throw error;
      // The other connections of the pool usually broke with it
      for (let i = 0; i < 3; i++) {
        const isSaved = await this.ordersRepository.existsBy(saved).catch(() => null);
        if (isSaved) return;
        if (isSaved === false) break;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw error;
    }
  }

  /** The requester objects to work the helper marked as done. */
  async disputeOrder(orderId: string, requesterId: string, seenHelperId?: string): Promise<Order> {
    let notify: OrderUpdate;
    await surely(this.dataSource, async (manager) => {
      const order = await this.lockOrder(manager, orderId);
      if (order.requesterId !== requesterId) {
        throw new BadRequestException('Only the requester can report a problem with this gig');
      }
      if (order.status !== OrderStatus.ACCEPTED || !order.doneAt || order.disputedAt) {
        throw new BadRequestException('There is no finished work waiting for your answer');
      }
      if (seenHelperId && seenHelperId !== order.helperId) {
        throw new BadRequestException('Someone else is helping with this gig now. See who it is before you report a problem.');
      }
      // Nobody is paid while the bank decides, and the hours start over after it
      if (!order.chargebackAt && this.doneExpired(order)) {
        throw new BadRequestException(
          'The 72 hours to report a problem are over. Contact team@pin-gig.com if you still need help.',
        );
      }
      order.disputedAt = new Date();
      await manager.save(Order, order);
      const explain = await this.howToExplain(manager, order);
      this.logger.warn(
        `ORDER_DISPUTE order=${order.id} requester=${order.requesterId} helper=${order.helperId} reward=${order.rewardAmount}`,
      );
      notify = {
        to: order.helperId,
        payload: {
          orderId: order.id,
          title: order.title,
          status: 'DISPUTED',
          message: `The requester reported a problem with "${order.title}", so payment is on hold. ${explain}; ${this.whatNext(order)}.`,
        },
      };
      await this.holdUpdateMail(manager, notify);
    });
    this.notifyOrderUpdate(notify);
    return this.findOrderById(orderId);
  }

  /** A held gig is not judged until the bank is done. */
  private whatNext(order: Order): string {
    return order.chargebackAt ? 'PinGig settles this after the bank has decided' : 'PinGig then reviews both sides and decides';
  }

  /** To both, once one has blocked the other or can't log in. */
  private async isChatClosed({ requesterId, helperId }: Order, manager = this.dataSource.manager): Promise<boolean> {
    return (
      (await manager.existsBy(User, { id: In([requesterId, helperId]), suspendedAt: Not(IsNull()) })) ||
      (await this.safetyService.isBlockedEitherWay(requesterId, helperId, manager))
    );
  }

  private async howToExplain(manager: EntityManager, order: Order): Promise<string> {
    const where = (await this.isChatClosed(order, manager))
      ? 'Email team@pin-gig.com what happened'
      : 'Explain what happened in the chat';
    return order.chargebackAt ? where : `${where} within 24 hours`;
  }

  /**
   * Pay helpers whose requester never answered. Disputed orders are left
   * alone. Re-checked under the lock, like expireCancelRequests().
   */
  async payUnansweredOrders(): Promise<void> {
    const due = await this.ordersRepository.find({
      select: ['id'],
      where: {
        status: OrderStatus.ACCEPTED,
        disputedAt: IsNull(),
        chargebackAt: IsNull(),
        doneAt: LessThanOrEqual(new Date(Date.now() - DONE_RESPONSE_MS)),
      },
      order: { doneAt: 'ASC' },
    });
    for (const { id } of due) {
      // The next server does the rest, rather than be cut off halfway
      if (this.isStopping) return;
      try {
        const updates: OrderUpdate[] = [];
        await surely(this.dataSource, async (manager) => {
          const order = await this.lockOrder(manager, id);
          if (
            order.status !== OrderStatus.ACCEPTED ||
            order.disputedAt ||
            order.chargebackAt ||
            !this.doneExpired(order)
          ) {
            return;
          }
          await this.payHelper(manager, order);
          const tell = (to: string, who: string) =>
            updates.push({
              to,
              payload: {
                orderId: order.id,
                title: order.title,
                status: 'COMPLETED',
                message: `"${order.title}" was completed automatically and ${who} paid`,
              },
            });
          tell(order.helperId, 'you were');
          tell(order.requesterId, 'the helper was');
          for (const update of updates) await this.holdUpdateMail(manager, update);
        }).catch((error) => this.tellIfHelperCannotBePaid(error));
        updates.forEach((update) => this.notifyOrderUpdate(update));
      } catch (error) {
        this.logger.error(`Automatic payment of order ${id} failed, will retry: ${error.message}`);
        if (await this.changedMeanwhile(id)) continue;
        await this.reportOnce(id, `Helper not paid for order ${id}`, `${error.message}\n\nPinGig keeps retrying. If it can never work, decide who gets the money: ${settleCommand(id)}`);
      }
    }
  }

  /**
   * A chargeback was won, but the helper could not be paid again then. Tried
   * until they can; the order lock and Stripe's transfers keep it to once.
   */
  async repayOwedHelpers(): Promise<void> {
    const owed = await this.ordersRepository
      .createQueryBuilder('o')
      .where('o."stripeTransferReversalId" IS NOT NULL AND o."chargebackAt" IS NULL')
      .andWhere(`EXISTS (SELECT 1 FROM team_notices n WHERE n.key = 'repay ' || o.id)`)
      .getMany();
    for (const { id } of owed) {
      if (this.isStopping) return;
      try {
        const updates: OrderUpdate[] = [];
        await this.moneySurely(async (manager) => {
          updates.length = 0;
          const order = await this.lockOrder(manager, id);
          if (order.chargebackAt || !order.stripeTransferReversalId) return;
          await this.forgetRepayment(manager, id);
          // Lost after all, on a second look by the bank: they have heard
          if (order.bankReturnedAt) return;
          const tell = (status: string, message: string) =>
            updates.push({ to: order.helperId, payload: { orderId: id, title: order.title, status, message } });
          let news: string;
          if (
            !(await this.paymentsService.helperWasRepaid(order)) &&
            (order.returnedAt || (await this.paymentsService.isRefunded(order)))
          ) {
            tell('PAYMENT_LOST', `The requester got the money back, so your payment for "${order.title}" was not returned to your balance. Questions: team@pin-gig.com.`);
            news = 'The requester has the money back by now, so the helper was not paid again.\nDecide whether to pay the helper for work already done.';
          } else {
            await this.paymentsService.repayHelperAfterReversal(manager, order);
            await manager.save(Order, order);
            tell('COMPLETED', `The bank decided for us: your payment for "${order.title}" is back in your balance.`);
            news = 'The helper can be paid again, and was.';
          }
          for (const update of updates) await this.holdUpdateMail(manager, update);
          await this.queueTeamMail(manager, id, `${news}\n\nOrder: ${id} ("${order.title}")\n${await this.people(order, manager)}`);
        }).catch((error) => this.tellIfHelperCannotBePaid(error));
        updates.forEach((update) => this.notifyOrderUpdate(update));
        await this.sendUnsentTeamMail(id);
      } catch (error) {
        this.logger.error(`Paying the helper of order ${id} again failed, will retry: ${error.message}`);
        await this.remindOfRepayment(id, error.message);
      }
    }
  }

  /** The team was told not to pay by hand when the chargeback was won. It hears again while that stays undone. */
  private async remindOfRepayment(id: string, reason: string): Promise<void> {
    try {
      const reminded = await this.dataSource.transaction(async (manager) => {
        const order = await this.lockOrder(manager, id);
        // Paid by another server meanwhile, or not long enough since the last mail
        if (!order.stripeTransferReversalId || !(await this.claimNotice(manager, `repay ${id}`))) return false;
        await this.queueTeamMail(
          manager,
          id,
          `Helper still not paid again after a chargeback that was won\n\n${reason}\n\nPinGig keeps trying, so don't pay them by hand. Check that PinGig's Stripe balance covers it and that the helper's Stripe account can be sent money.\n\nOrder: ${id} ("${order.title}")\n${await this.people(order, manager)}`,
        );
        return true;
      });
      if (reminded) await this.sendUnsentTeamMail(id);
    } catch (error) {
      this.logger.error(`Could not remind the team of order ${id}: ${error.message}`);
    }
  }

  private async forgetRepayment(manager: EntityManager, orderId: string): Promise<void> {
    await manager.query('DELETE FROM team_notices WHERE key = $1', [`repay ${orderId}`]);
  }

  /**
   * Chargebacks and refunds made outside the app. A chargeback freezes the
   * money (PaymentsService refuses to move it) until the bank decides.
   */
  private async handlePaymentIssue(issue: PaymentIssue): Promise<void> {
    try {
      await this.applyPaymentIssue(issue);
    } catch (error) {
      // Stripe sends the event again, but only for a few days
      const order = isRefusal(error) && (await this.ordersRepository.findOneBy({ paymentIntentId: issue.paymentIntentId }));
      if (order) {
        const kind = issue.kind.replace(/_/g, ' ');
        await this.reportOnce(
          order.id,
          `Stripe refused to move money for order ${order.id}`,
          `PinGig heard "${kind}" for "${order.title}" ($${order.rewardAmount}), but could not act on it: ${error.message}\n\n${
            issue.kind === 'chargeback_won' ? 'The helper has not been paid again yet. ' : ''
          }Stripe repeats the event for a few days, and PinGig tries again each time. ${
            issue.kind === 'chargeback_won'
              ? 'Do not send them the money by hand meanwhile: PinGig does not see such a transfer and would pay again. If it still fails after that,'
              : 'If that does not help,'
          } settle it in the Stripe dashboard.\n\nStripe payment: ${issue.paymentIntentId}`,
        );
      }
      throw error;
    }
  }

  private async applyPaymentIssue(issue: PaymentIssue): Promise<void> {
    const { paymentIntentId, disputeId, disputedCents, inquiry, wasInquiry, refundedCents, failedCents, refundId } = issue;
    const updates: OrderUpdate[] = [];
    let mail: string | null = null;
    let found: Order | null = null;
    let lateWin = false;
    let cannotRepay: HelperCannotBePaid | null = null;
    const apply = async (manager: EntityManager) => {
      const order = await manager
        .createQueryBuilder(Order, 'o')
        .setLock('pessimistic_write')
        .where('o.paymentIntentId = :paymentIntentId', { paymentIntentId })
        .getOne();
      if (!order) return;
      found = order;
      let kind = issue.kind;
      if (kind === 'chargeback_escalated') {
        // Decided already: there is no deadline any more
        if (order.closedDisputeIds.includes(disputeId)) return;
        const known = order.openDisputeIds.includes(disputeId) || (!!order.chargebackAt && !order.openDisputeIds.length);
        // Heard of before its opening: this is the opening
        if (!known) {
          kind = 'chargeback_opened';
          await this.noteOnce(manager, `escalated ${disputeId}`);
        }
      }
      const open = order.status === OrderStatus.PENDING || order.status === OrderStatus.ACCEPTED;
      const lostAnswer =
        kind === 'chargeback_opened' &&
        order.status === OrderStatus.ACCEPTED &&
        !order.chargebackAt &&
        (await this.paymentsService.helperWasPaid(order));
      // The requester confirmed, but Stripe's answer never arrived: finish that first
      if (lostAnswer) await this.payHelper(manager, order);
      const held = order.paymentStatus === OrderPaymentStatus.PAID;
      const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
      const restCents = toCents(order.rewardAmount) - (disputedCents ?? toCents(order.rewardAmount));
      /** Rare: the bank wants only a part of the payment back. */
      const partOf = restCents > 0 ? `${dollars(disputedCents)} of the ${dollars(toCents(order.rewardAmount))}` : null;
      /** With what a refund in Stripe returned before, which the bank can't ask for again. */
      const isAllThatIsLeft = restCents <= (order.refundedCents ?? 0);
      const tell = (to: string | null, status: string, message: string) => {
        if (to) updates.push({ to, payload: { orderId: order.id, title: order.title, status, message } });
      };
      if (lostAnswer) {
        // Neither has heard: their try ended in an error
        tell(order.helperId, 'COMPLETED', `"${order.title}" was confirmed and you were paid.`);
        tell(order.requesterId, 'COMPLETED', `"${order.title}" is completed and your helper was paid. Your bank is now reviewing the payment. Questions: team@pin-gig.com.`);
      }
      const close = (message: string, toHelper = message, rest = '') => {
        order.paymentStatus = OrderPaymentStatus.REFUNDED;
        if (!open) {
          // Taken down for a chargeback that the bank then decided for us
          const what = partOf
            ? `Your bank returned ${partOf} you paid for "${order.title}" to you.${rest}`
            : `Your payment for "${order.title}" has been refunded.`;
          if (held) tell(order.requesterId, 'CANCELLED', what);
          return;
        }
        order.status = OrderStatus.CANCELLED;
        order.cancelledAt = new Date();
        tell(order.requesterId, 'CANCELLED', message);
        tell(order.helperId, 'CANCELLED', toHelper);
      };

      // Stripe can repeat events and send them out of order
      if (disputeId && order.closedDisputeIds.includes(disputeId)) {
        // Banks can change a lost one to won, weeks or months later
        lateWin = kind === 'chargeback_won' && !!order.bankReturnedAt;
        return;
      }
      const known = order.openDisputeIds.includes(disputeId) || (!!order.chargebackAt && !order.openDisputeIds.length);
      if (disputeId && kind === 'chargeback_lost' && !known) {
        // Fails the webhook, so Stripe sends it again after the opening
        throw new ConflictException('This chargeback has not been opened yet');
      }
      if (disputeId && kind !== 'chargeback_opened') {
        order.closedDisputeIds = [...order.closedDisputeIds, disputeId];
        order.openDisputeIds = order.openDisputeIds.filter((id) => id !== disputeId);
      }
      const othersOpen = order.openDisputeIds.length > 0;
      const backBefore = order.refundedCents ?? 0;
      if ((kind === 'refunded' || kind === 'partly_refunded') && refundedCents) {
        // Once a refund has failed, the event may be from before: Stripe knows what is back now
        order.refundedCents = order.refundFailedAt && kind === 'partly_refunded'
          ? await this.paymentsService.refundedCents(order)
          : Math.max(order.refundedCents ?? 0, refundedCents);
      }

      switch (kind) {
        case 'chargeback_escalated': {
          const asked =
            wasInquiry ||
            (await manager.query('SELECT 1 FROM team_notices WHERE key = $1', [`inquiry ${disputeId}`])).length > 0;
          if (!asked || !(await this.noteOnce(manager, `escalated ${disputeId}`))) return;
          mail = "The bank's question (inquiry) is now a chargeback: the bank has taken the money. Send evidence in the Stripe dashboard before its deadline, or it is lost automatically.";
          if (held) mail += ' The reward stays frozen.';
          else if (order.stripeTransferReversalId) mail += " The helper's share stays taken back until the bank decides.";
          else if (order.paymentStatus === OrderPaymentStatus.PAID_OUT) mail += ' The helper was already paid.';
          else mail += ' The payment is no longer held. If it was refunded, send the refund as evidence.';
          break;
        }
        case 'chargeback_opened':
          if (order.openDisputeIds.includes(disputeId)) return;
          if (inquiry) await this.noteOnce(manager, `inquiry ${disputeId}`);
          order.openDisputeIds = [...order.openDisputeIds, disputeId];
          if (order.chargebackAt) {
            const meanwhile = held
              ? 'The reward stays frozen until both are decided.'
              : order.stripeTransferReversalId
                ? "The helper's share stays taken back until both are decided."
                : order.paymentStatus === OrderPaymentStatus.PAID_OUT
                  ? 'The helper was already paid and keeps it, so losing both can cost PinGig the whole payment.'
                  : 'The payment is no longer held.';
            mail = `The bank opened another chargeback on the same payment. ${meanwhile} Answer this one in the Stripe dashboard too.`;
            break;
          }
          order.chargebackAt = new Date();
          // Paid again, with Stripe's answer lost: that payment is the one to take back now
          if (await this.paymentsService.helperWasRepaid(order)) {
            await this.paymentsService.repayHelperAfterReversal(manager, order);
          }
          // A dispute is looked at afresh once the bank is done
          order.aiRuling = null;
          if (order.status === OrderStatus.PENDING) {
            order.status = OrderStatus.CANCELLED;
            order.cancelledAt = new Date();
            tell(
              order.requesterId,
              'CANCELLED',
              `"${order.title}" was taken down because your bank is reviewing the payment. Questions: team@pin-gig.com.`,
            );
          }
          if (order.status === OrderStatus.ACCEPTED) {
            tell(
              order.helperId,
              'PAYMENT_ON_HOLD',
              `Payment for "${order.title}" is on hold because the requester's bank is reviewing it. ${order.doneAt ? '' : 'Please pause the work. '}Questions: team@pin-gig.com.`,
            );
            tell(
              order.requesterId,
              'PAYMENT_ON_HOLD',
              `Your bank is reviewing your payment for "${order.title}", so the gig is on hold${order.doneAt ? '' : ' and your helper was asked to pause'}. Questions: team@pin-gig.com.`,
            );
          }
          if (held) {
            mail = 'The bank opened a chargeback. The reward is frozen. Answer it in the Stripe dashboard before its deadline.';
          } else if (partOf && !isAllThatIsLeft && order.paymentStatus === OrderPaymentStatus.PAID_OUT) {
            mail = `The bank opened a chargeback over ${partOf} after the order was completed. The helper keeps their payment. Answer it in the Stripe dashboard before its deadline.`;
          } else if (
            order.paymentStatus === OrderPaymentStatus.PAID_OUT &&
            (await this.paymentsService.reverseHelperTransfer(order))
          ) {
            tell(
              order.helperId,
              'PAYMENT_ON_HOLD',
              `Your payment for "${order.title}" is on hold because the requester's bank is reviewing it. You get it back if the bank decides for us. Questions: team@pin-gig.com.`,
            );
            mail = "The bank opened a chargeback after the order was completed. The helper's share was taken back from their Stripe balance until the bank decides. Answer it in the Stripe dashboard before its deadline.";
          } else if (order.paymentStatus !== OrderPaymentStatus.PAID_OUT) {
            mail = 'The bank opened a chargeback on a payment that is no longer held. If it was refunded, answer it in the Stripe dashboard with the refund as evidence.';
          } else if (order.stripeTransferReversalId) {
            mail = "The bank opened a chargeback on a completed order whose helper's share is still taken back from the last one. They are not paid again until the bank decides. Answer it in the Stripe dashboard before its deadline.";
          } else {
            mail = "The bank opened a chargeback after the helper's money had already left Stripe. Answer it in the Stripe dashboard before its deadline.";
          }
          if (inquiry) {
            mail += ' So far this is only a question from the bank (an inquiry): it has not taken any money. Without an answer it can become a chargeback. A full refund also ends it.';
          }
          break;
        case 'chargeback_won':
          if (!order.chargebackAt) {
            // The opening may have failed half way, after the helper's share was taken back
            await this.paymentsService.noteLostReversal(order);
            if (!order.stripeTransferReversalId) break;
          }
          if (othersOpen) {
            mail = 'One of the chargebacks on this payment was closed in our favor. Another is still open, so nothing changes yet.';
            break;
          }
          order.chargebackAt = null;
          if (order.status === OrderStatus.ACCEPTED) {
            // Neither could act while the money was frozen, so the one who has to answer gets the full time again
            const confirming = !!order.doneAt && !order.disputedAt;
            const cancelling = !!order.cancelRequestedAt && !order.cancelDeclinedAt;
            const inDispute = !!order.disputedAt || !!order.cancelDeclinedAt;
            const startAgain = (what: keyof Order['happenedAt']) => {
              order.happenedAt = { [what]: order[what].toISOString(), ...order.happenedAt };
              order[what] = new Date();
            };
            if (confirming) startAgain('doneAt');
            if (cancelling) startAgain('cancelRequestedAt');
            // Nobody was given an end to explain by while it was on hold. One that was reviewed waits for the team
            const explaining = inDispute && !order.aiReviewedAt;
            if (explaining && order.disputedAt) startAgain('disputedAt');
            if (explaining && order.cancelDeclinedAt) startAgain('cancelDeclinedAt');
            const dispute = explaining
              ? `${await this.howToExplain(manager, order)}. PinGig settles this gig after that.`
              : 'PinGig still has to settle this gig.';
            tell(
              order.helperId,
              cancelling ? 'CANCEL_REQUESTED' : 'ACCEPTED',
              `Payment for "${order.title}" is no longer on hold. ` +
                (cancelling
                  ? "The requester still wants to cancel. If you don't respond within 48 hours, it will be cancelled and refunded."
                  : confirming
                    ? 'The requester has 72 hours to confirm your work.'
                    : inDispute
                      ? dispute
                      : 'You can go on with the work.'),
            );
            if (confirming) {
              tell(
                order.requesterId,
                'DONE',
                `Your bank finished its review of "${order.title}". Confirm the work or report a problem within 72 hours, or the helper is paid automatically.`,
              );
            } else {
              tell(
                order.requesterId,
                'ACCEPTED',
                `Your bank finished its review of your payment for "${order.title}". ` +
                  (cancelling
                    ? 'Your helper has 48 hours to answer your request to cancel.'
                    : inDispute
                      ? dispute
                      : 'Your helper can go on with the work.'),
              );
            }
          }
          if (
            order.stripeTransferReversalId &&
            !(await this.paymentsService.helperWasRepaid(order)) &&
            (order.bankReturnedAt || (await this.paymentsService.isRefunded(order)))
          ) {
            tell(
              order.helperId,
              'PAYMENT_LOST',
              `The requester got the money back, so your payment for "${order.title}" was not returned to your balance. Questions: team@pin-gig.com.`,
            );
            mail = 'The chargeback was closed in our favor, but the requester already has the money back, so the helper was not paid again.\nDecide whether to pay the helper for work already done.';
            break;
          }
          if (order.stripeTransferReversalId) {
            try {
              // Any other error fails the webhook, so Stripe retries it.
              await this.paymentsService.repayHelperAfterReversal(manager, order);
            } catch (error) {
              const theirAccount = error instanceof HelperCannotBePaid;
              // Our own balance can be short for longer than Stripe repeats the event
              if (!theirAccount && error.code !== 'balance_insufficient') throw error;
              // Stripe gives up after a few days, so the sweep takes it from here
              if (theirAccount) cannotRepay = error;
              // They wait for it, and it is not their doing. They hear again once it is there
              else tell(order.helperId, 'COMPLETED', `The bank decided for us: PinGig will return your payment for "${order.title}" to your balance as soon as it can.`);
              await this.claimNotice(manager, `repay ${order.id}`);
              mail = `The chargeback was closed in our favor, but ${theirAccount ? "the helper's Stripe account can't be sent money" : `PinGig's Stripe balance is too low to send the money`}, so they are not paid again yet. PinGig keeps trying and pays them as soon as it can: don't pay them by hand.`;
              break;
            }
            await this.forgetRepayment(manager, order.id);
            tell(order.helperId, 'COMPLETED', `The bank decided for us: your payment for "${order.title}" is back in your balance.`);
            mail = 'The chargeback was closed in our favor and the helper was paid again.';
            break;
          }
          if (held && !open) {
            tell(
              order.requesterId,
              'CANCELLED',
              `Your bank finished its review of your payment for "${order.title}". The gig stays cancelled and PinGig will refund you. Questions: team@pin-gig.com.`,
            );
          }
          mail = open
            ? order.disputedAt || (order.cancelDeclinedAt && !order.doneAt)
              ? `The chargeback was closed in our favor, but the two still have a dispute that ${order.aiReviewedAt || !this.disputeJudge ? 'waits for you' : 'the automatic review looks at next'}. To settle it: ${settleCommand(order.id)}`
              : 'The chargeback was closed in our favor. The order continues as normal.'
            : held
              ? 'The chargeback was closed in our favor, but the order is cancelled. Refund the requester in the Stripe dashboard.'
              : 'The chargeback was closed in our favor. Nothing else to do.';
          break;
        case 'chargeback_lost':
          if (!order.chargebackAt) return;
          if (!othersOpen) order.chargebackAt = null;
          const reward = toCents(order.rewardAmount);
          // All of it may be back already, by an earlier loss or a refund
          const refundedBefore =
            !order.refundFailedAt && (order.paymentStatus === OrderPaymentStatus.REFUNDED || !!order.returnedAt);
          const earlier = order.bankReturnedAt ? (order.bankReturnedCents ?? reward) : refundedBefore ? reward : 0;
          const total = earlier + (disputedCents ?? reward);
          order.bankReturnedCents = total < reward ? total : null;
          order.bankReturnedAt = new Date();
          // What a refund in Stripe had already sent back is not PinGig's to return again. One that failed is off it,
          // but for the oldest ones, where it still reads as all
          const refunded = order.refundedCents ?? 0;
          const left = reward - total - (order.refundFailedAt && refunded >= reward ? 0 : refunded);
          // A refund failed and the bank returns only a part: the rest is still the requester's
          const stillOwed = !!order.refundFailedAt && !!partOf && left > 0;
          // Otherwise the money is back now, also if an earlier refund failed
          if (!stillOwed) order.refundFailedAt = null;
          // Not heard of the payment yet, or it was still held
          const ours = held || order.paymentStatus === OrderPaymentStatus.REQUIRES_PAYMENT;
          mail = ours
            ? `The chargeback was lost, so the requester has the money back and the order is cancelled.${order.helperId ? ' Decide whether to pay the helper for work already done.' : ''}`
            : order.stripeTransferReversalId
              ? "The chargeback was lost. The helper's share had been taken back, so PinGig loses only its fee and Stripe's dispute fee. Decide whether to pay the helper for work already done."
              : 'The chargeback was lost after the helper was paid. PinGig bears the loss.';
          // Cancelled by an earlier loss or a refund, before anybody was paid
          const nobodyPaid = !ours && order.paymentStatus === OrderPaymentStatus.REFUNDED && !order.stripeTransferId;
          if (nobodyPaid) {
            mail = `The chargeback was lost on a gig that was already cancelled. Nobody was paid. Check in the Stripe dashboard what PinGig still holds.`;
          }
          if (stillOwed) {
            mail = `The chargeback over ${partOf} was lost on a payment whose refund had failed. The requester is still owed the other ${dollars(left)}: arrange a way to return it.`;
          } else if (partOf && !nobodyPaid) {
            mail = ours
              ? left > 0
                ? `The chargeback was lost, so the requester has ${partOf} back and the order is cancelled. PinGig still holds the other ${dollars(left)}: refund it in the Stripe dashboard${order.helperId ? ', or decide whether to pay the helper for work already done' : ''}.`
                : `The chargeback over ${partOf} was lost and the order is cancelled. Nothing of the reward is left to refund: the rest was refunded before.${order.helperId ? ' Decide whether to pay the helper for work already done.' : ''}`
              : order.stripeTransferReversalId
                ? mail
                : `The chargeback over ${partOf} was lost after the helper was paid. PinGig bears the loss.`;
          }
          if (ours) {
            const isPart = !!partOf && left > 0;
            const why = `"${order.title}" was cancelled because the bank returned ${isPart ? 'part of the payment' : 'the payment'}`;
            const rest = isPart ? ' PinGig will settle the rest. Questions: team@pin-gig.com.' : '';
            close(rest ? `${why}.${rest}` : why, `${why}. If you already did the work, write to team@pin-gig.com.`, rest);
          }
          if (order.paymentStatus === OrderPaymentStatus.PAID_OUT) {
            // Their Wallet shows it now, so their open screens have to hear of it
            if (!order.returnedAt) {
              const what = partOf ? `${partOf} you paid` : 'your payment';
              tell(order.requesterId, 'REFUNDED', `Your bank returned ${what} for "${order.title}" to you.`);
            }
            order.returnedAt ??= new Date();
            if (order.stripeTransferReversalId) {
              tell(
                order.helperId,
                'PAYMENT_LOST',
                `The bank decided for the requester, so your payment for "${order.title}" was not returned to your balance. Questions: team@pin-gig.com.`,
              );
            }
          }
          break;
        case 'refunded':
          // Tried again after one that failed, or old news of the one that failed
          if (order.refundFailedAt && !(await this.paymentsService.isRefunded(order))) return;
          order.refundFailedAt = null;
          // Not heard of the payment yet: Stripe may still tell us it succeeded
          if (held || order.paymentStatus === OrderPaymentStatus.REQUIRES_PAYMENT) {
            if (await this.paymentsService.helperWasPaid(order)) {
              mail = 'The payment was refunded in Stripe although the helper was already paid. The gig is shown as cancelled.';
            }
            close(`"${order.title}" has been cancelled and the reward refunded`);
          } else if (order.paymentStatus === OrderPaymentStatus.PAID_OUT) {
            // Stripe can report it more than once
            if (order.returnedAt) return;
            order.returnedAt = new Date();
            mail = order.stripeTransferReversalId
              ? "The payment was refunded in Stripe while the helper's share was taken back. Decide whether to pay the helper for work already done."
              : 'The payment was refunded in Stripe although the helper was already paid.';
            // Also so that their open screens show it
            tell(order.requesterId, 'REFUNDED', `Your payment for "${order.title}" has been refunded.`);
          }
          break;
        case 'partly_refunded':
          // The same sum again is news if the first one failed
          if (order.refundFailedAt ? order.refundedCents === backBefore : !(await this.claimNotice(manager, `${order.id} partly refunded ${refundedCents}`))) return;
          mail = 'Part of the payment was refunded in Stripe. The app still uses the full reward for this order.';
          break;
        case 'refund_failed':
          // Old news: the money got back another way since
          if (await this.paymentsService.isRefunded(order)) return;
          // Stripe can report it more than once, and the team may have tried again with another one
          const isNews = refundId ? await this.noteOnce(manager, `refund failed ${refundId}`) : !order.refundFailedAt;
          if (!isNews) return;
          // PinGig has that money again, so a later chargeback can be about it
          if (order.refundedCents && failedCents) order.refundedCents = Math.max(0, order.refundedCents - failedCents);
          if (order.bankReturnedAt) break;
          if (order.refundFailedAt) {
            mail = "Another refund did not reach the requester's card. Arrange another way to return the money.";
            break;
          }
          order.refundFailedAt = new Date();
          order.returnedAt = null;
          mail = "The refund did not reach the requester's card. Arrange another way to return the money.";
          if (await manager.existsBy(User, { id: order.requesterId, deletedAt: Not(IsNull()) })) {
            mail += ' They have deleted their PinGig account; Stripe still shows the email address with the payment.';
          }
          tell(
            order.requesterId,
            'REFUND_FAILED',
            `Your refund for "${order.title}" did not reach your card. PinGig will arrange another way to return it. Questions: team@pin-gig.com.`,
          );
          break;
      }
      if (mail) {
        const news = `Payment problem: ${kind.replace(/_/g, ' ')}\n\n${mail}\n\nOrder: ${order.id} ("${order.title}")\nReward: $${order.rewardAmount}\n${await this.people(order, manager)}\nStripe payment: ${paymentIntentId}`;
        order.unsentTeamMail = [order.unsentTeamMail, news].filter(Boolean).join(NEXT_NEWS);
      }
      await manager.save(Order, order);
    };
    // Stripe is asked meanwhile
    await this.moneySurely(async (manager) => {
      await apply(manager);
      // Also where apply returned early after it had something to tell
      for (const update of updates) await this.holdUpdateMail(manager, update);
    });
    if (!found) {
      this.logger.warn(`Payment issue ${issue.kind} for unknown payment ${paymentIntentId}`);
      return;
    }
    if (lateWin) {
      await this.reportOnce(
        found.id,
        'The bank changed its mind about a lost chargeback',
        `A chargeback for "${found.title}" ($${found.rewardAmount}) that was lost earlier is now marked as won in Stripe, so PinGig may have the money back. The app changes nothing by itself. Look at the payment in the Stripe dashboard and decide whether to pay the helper for work already done.\n\nStripe payment: ${paymentIntentId}`,
      );
    }
    updates.forEach((update) => this.notifyOrderUpdate(update));
    if (cannotRepay) await this.paymentsService.tellCannotBePaid(cannotRepay);
    if (mail) {
      this.logger.warn(`PAYMENT_ISSUE ${issue.kind} order=${found.id}`);
      const { id } = found;
      await atMost(NEWS_WAIT_MS, this.sendUnsentTeamMail(id), (e) => this.logger.error(`Team mail for ${id} failed: ${e.message}`));
    }
  }

  /** Whether nobody told the team yet, or not for a while. Two servers can't both get a yes. */
  private async claimNotice(manager: EntityManager, key: string): Promise<boolean> {
    const claimed = await manager.query(
      `INSERT INTO team_notices (key) VALUES ($1)
       ON CONFLICT (key) DO UPDATE SET "createdAt" = now() WHERE team_notices."createdAt" < now() - $2::interval
       RETURNING key`,
      [key, REMIND_TEAM],
    );
    return claimed.length > 0;
  }

  /** True the first time only, however long ago that was. */
  private async noteOnce(manager: EntityManager, key: string): Promise<boolean> {
    const added = await manager.query('INSERT INTO team_notices (key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING key', [key]);
    return added.length > 0;
  }

  /** Tell the team of something that keeps failing. Saved first, so it still arrives if mail is down now. */
  private async reportOnce(id: string, subject: string, text: string): Promise<void> {
    try {
      await this.dataSource.transaction(async (manager) => {
        if (!(await this.claimNotice(manager, `${id} ${subject}`))) return;
        const order = await manager.findOneBy(Order, { id });
        await this.queueTeamMail(manager, id, `${subject}\n\n${text}\n\nOrder: ${id}\n${order ? await this.people(order, manager) : ''}`);
      });
      await atMost(NEWS_WAIT_MS, this.sendUnsentTeamMail(id), (e) => this.logger.error(`Team mail for ${id} failed: ${e.message}`));
    } catch (error) {
      this.logger.error(`Could not report order ${id} to the team: ${error.message}`);
    }
  }

  private async queueTeamMail(manager: EntityManager, id: string, news: string): Promise<void> {
    await manager.query(`UPDATE orders SET "unsentTeamMail" = CONCAT("unsentTeamMail" || $2, $3::text) WHERE id = $1`, [
      id,
      NEXT_NEWS,
      news,
    ]);
  }

  /** A repeated Stripe event changes nothing, so news that could not be mailed waits for the sweep. */
  private async sendUnsentTeamMail(id: string): Promise<void> {
    await this.heldPlaces
      .run(() => this.mailTeamAbout(id))
      .catch((error) => this.logger.error(`News for the team about order ${id} is left to the sweep: ${error.message}`));
  }

  private async mailTeamAbout(id: string): Promise<void> {
    // Two servers must not both send it, but the gig itself stays usable: mail can be slow
    await this.dataSource.transaction(async (manager) => {
      const [{ mine }] = await manager.query(`SELECT pg_try_advisory_xact_lock(hashtext('team-mail'), hashtext($1)) AS mine`, [id]);
      if (!mine) return;
      const orders = this.ordersRepository;
      try {
        for (;;) {
          const news = (await orders.findOneBy({ id }))?.unsentTeamMail?.split(NEXT_NEWS)[0];
          if (!news) return;
          await this.tellTeam(news.split('\n')[0], news);
          // More may have been added meanwhile, so only this piece goes
          await orders.query(`UPDATE orders SET "unsentTeamMail" = NULLIF(SUBSTR("unsentTeamMail", $2::int), '') WHERE id = $1`, [
            id,
            [...news, ...NEXT_NEWS].length + 1,
          ]);
        }
      } catch (error) {
        this.logger.error(`Could not mail the team about order ${id}: ${error.message}`);
      }
    });
  }

  async retryTeamMails(): Promise<void> {
    const orders = await this.ordersRepository.find({ where: { unsentTeamMail: Not(IsNull()) }, order: { id: 'ASC' }, take: 20 });
    for (const { id } of orders) {
      if (this.isStopping) return;
      await this.sendUnsentTeamMail(id);
    }
  }

  /**
   * The bank sent a helper's withdrawal back, most likely because the account is
   * closed. Nothing else says so, so an error here makes Stripe send it again
   * until somebody was told.
   */
  private async handlePayoutReturned(
    stripeAccountId: string,
    payout: { id: string; amount: number },
    canceled: boolean,
  ): Promise<void> {
    const title = canceled ? 'Payout canceled' : 'Payout returned';
    const news = await this.dataSource.transaction(async (manager) => {
      // The same event can reach two servers at once
      await manager.query(`SELECT pg_advisory_xact_lock(hashtext('payout-returned'), hashtext($1))`, [payout.id]);
      // On this same connection: many at once would otherwise each wait for a second one
      const helper = await manager.findOneBy(User, { stripeAccountId });
      if (!helper || (await manager.existsBy(User, { id: helper.id, returnedPayoutId: payout.id }))) return null;
      this.logger.warn(`PAYOUT_RETURNED helper=${helper.id} cents=${payout.amount}`);
      const amount = `$${(payout.amount / 100).toFixed(2)}`;
      const next = paydayAfter(new Date().toISOString().slice(0, 7));
      const message = canceled
        ? `Your payout of ${amount} was canceled before it reached your bank. The money is safe in your Stripe balance; we pay it out again on ${next}.`
        : `Your bank returned your payout of ${amount}. The money is safe in your Stripe balance. ` +
          `Open Wallet and check your bank details; we pay it out again on ${next}.`;
      let mail: number | null = null;
      if (helper.deletedAt) {
        await this.tellTeam(
          `A deleted helper's payout was ${canceled ? 'canceled' : 'returned'}`,
          `${canceled ? `A payout of ${amount} was canceled for` : `The bank returned a payout of ${amount} to`} a helper who has deleted their account. The money is in their Stripe balance and is paid out again on ${next}${canceled ? '' : ', which fails again if the bank account is closed'}.\n\nStripe account: ${stripeAccountId}\nPayout: ${payout.id}`,
        );
      } else {
        mail = await this.holdPayoutMail(manager, helper, message, canceled ? PAYOUT_CANCELED : PAYOUT_RETURNED);
        // A push can't be kept for later, so without an email it has to get through now
        if (!mail) await this.pushReturnedPayout(helper, message, title);
      }
      await this.usersService.noteReturnedPayout(helper.id, payout.id, manager);
      return mail ? { helper, message, mail } : null;
    });
    if (!news) return;
    const push = this.notificationsService
      .sendToUser(news.helper.id, title, news.message, { type: 'PAYOUT_RETURNED' })
      .catch((error) => this.logger.error(`Payout push failed: ${error.message}`));
    await atMost(NEWS_WAIT_MS, Promise.all([push, this.sendHeld(news.mail)]));
  }

  /** Money on its way to the bank. The wallet only shows what was earned. */
  private async tellOfPayout(helper: User, cents: number, key: string): Promise<void> {
    const message =
      `PinGig sent $${(cents / 100).toFixed(2)} to your bank. It usually arrives within a few business days, ` +
      'and we tell you if your bank returns it.';
    // Two servers can both make the payout: Stripe gives the second one the first one's answer
    const news = await this.dataSource.transaction(async (manager) => {
      const claimed = await manager.query(
        `INSERT INTO team_notices (key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING key`,
        [`told of ${key}`],
      );
      if (!claimed.length) return null;
      return { mail: await this.holdPayoutMail(manager, helper, message, null) };
    });
    if (!news) return;
    // Not waited for: the payday only waits for the note above
    void beforeLeaving(
      Promise.all([
        this.notificationsService.sendToUser(helper.id, 'Payout sent', message, { type: 'PAYOUT_SENT' }),
        news.mail && this.sendHeld(news.mail),
      ]),
    ).catch((error) => this.logger.error(`Payout push failed: ${error.message}`));
  }

  private mailPayout({ email, name, suspendedAt }: User, message: string, subject = 'Your PinGig payout is on its way'): Promise<void> {
    const note = suspendedAt ? "\n\nWhile your account is suspended you can't open the app. Write to team@pin-gig.com instead." : '';
    return this.mailService.send(email, subject, `Hi ${name},\n\n${message}${note}`);
  }

  /** Once a month, for the team and the helper. Throws while the team can't be told, to be tried again. */
  private async tellOfPayoutsOff(helper: User, cents: number, month: string, forGood: boolean): Promise<void> {
    const amount = `$${(cents / 100).toFixed(2)}`;
    // Nothing they fill in helps then, and Wallet says the same
    const message = forGood
      ? `Your payout of ${amount} could not be sent, because Stripe has closed payouts for your account. ` +
        'The money is still in your Stripe balance. Please write to team@pin-gig.com.'
      : `Your payout of ${amount} could not be sent, because Stripe has paused payouts to your bank. ` +
        `The money is safe in your Stripe balance. Open Wallet to see what Stripe needs from you; we try again on ${paydayAfter(month)}.`;
    const news = await this.dataSource.transaction(async (manager) => {
      const claimed = await manager.query(
        `INSERT INTO team_notices (key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING key`,
        [`payouts off ${helper.stripeAccountId} ${month}`],
      );
      if (!claimed.length) return null;
      const who = helper.deletedAt ? 'Deleted account' : `${helper.name} <${helper.email}>`;
      await this.tellTeam(
        'A helper cannot be paid out',
        `${amount} is due for ${month}, but Stripe has switched off payouts for this account. The money stays in their Stripe balance.${forGood ? ' Stripe has refused the account for good, so this needs a look in the Stripe dashboard.' : ''}\n\n${who}\nStripe account: ${helper.stripeAccountId}`,
      );
      return { mail: await this.holdPayoutMail(manager, helper, message, PAYOUT_NOT_SENT) };
    });
    if (!news || helper.deletedAt) return;
    const push = this.notificationsService
      .sendToUser(helper.id, 'Payout not sent', message, { type: 'PAYOUTS_OFF' })
      .catch((error) => this.logger.error(`Payout push failed: ${error.message}`));
    await atMost(NEWS_WAIT_MS, Promise.all([push, news.mail && this.sendHeld(news.mail)]));
  }

  /**
   * Once per account, for the team, and for the helper unless they are setting up
   * payouts right now. Throws while the team can't be told, to be tried again.
   */
  private async tellOfGoneAccount(helper: User, account: string, found: 'at payday' | 'at payment' | 'at setup'): Promise<void> {
    const message =
      'Your payout account at Stripe can no longer be used. Open Wallet and set up payouts again. ' +
      'Payments for gigs that are still waiting go to the new account. Questions: team@pin-gig.com.';
    const news = await this.dataSource.transaction(async (manager) => {
      const claimed = await manager.query(
        `INSERT INTO team_notices (key) VALUES ($1) ON CONFLICT DO NOTHING RETURNING key`,
        [`account gone ${account}`],
      );
      if (!claimed.length) return null;
      const who = helper.deletedAt ? 'Deleted account' : `${helper.name} <${helper.email}>`;
      await this.tellTeam(
        "A helper's Stripe account is gone",
        `Stripe no longer knows this account, or no longer lets PinGig use it. The helper has to set up payouts again. Check in the Stripe dashboard whether money was left on the old account.\n\nHelper: ${who}\nOld Stripe account: ${account}`,
      );
      return { mail: found === 'at setup' ? null : await this.holdPayoutMail(manager, helper, message, PAYOUT_NOT_SENT) };
    });
    if (!news || found === 'at setup' || helper.deletedAt) return;
    await this.pushAndMailSetup(helper, message, news.mail);
  }

  private async tellOfTransfersOff(helper: User, account: string): Promise<void> {
    const message =
      'A payment to you is waiting, because Stripe can’t send money to your payout account yet. ' +
      'Open Wallet to check your payouts with Stripe. Questions: team@pin-gig.com.';
    const news = await this.dataSource.transaction(async (manager) => {
      // It can happen again months later, and the requester is told that the helper heard
      if (!(await this.claimNotice(manager, `transfers off ${account}`))) return null;
      const who = helper.deletedAt ? 'Deleted account' : `${helper.name} <${helper.email}>`;
      await this.tellTeam(
        'A helper cannot be sent money',
        `Stripe does not let PinGig send money to this account. A reward is held until that changes.\n\n${who}\nStripe account: ${account}`,
      );
      return { mail: await this.holdPayoutMail(manager, helper, message, PAYOUT_NOT_SENT) };
    });
    if (!news || helper.deletedAt) return;
    await this.pushAndMailSetup(helper, message, news.mail, 'Check your payouts');
  }

  private async pushAndMailSetup(helper: User, message: string, mail: number | null, title = 'Set up payouts again'): Promise<void> {
    const push = this.notificationsService
      .sendToUser(helper.id, title, message, { type: 'PAYOUTS_OFF' })
      .catch((error) => this.logger.error(`Payout push failed: ${error.message}`));
    await atMost(NEWS_WAIT_MS, Promise.all([push, mail && this.sendHeld(mail)]));
  }

  private async holdPayoutMail(manager: EntityManager, helper: User, message: string, state: string | null): Promise<number | null> {
    if (helper.deletedAt || !helper.email) return null;
    return this.holdMail(manager, { userId: helper.id, orderId: null, state, message });
  }

  /**
   * Saved in the transaction that notes the news as told, so a server that dies
   * before sending leaves it to the sweep. Send it with sendHeld after the commit.
   */
  private async holdMail(manager: EntityManager, mail: Omit<UnsentMail, 'id' | 'since'>): Promise<number> {
    const { identifiers } = await manager.insert(UnsentMail, { ...mail, since: new Date() });
    return identifiers[0].id;
  }

  /** The row lock keeps every other server's sweep off it, old ones too, and goes if this one dies. */
  private async sendHeld(id: number): Promise<void> {
    await this.heldPlaces
      .run(() => this.sendNextUnsentMail({ id }))
      .catch((error) => this.logger.error(`Mail ${id} is left to the sweep: ${error.message}`));
  }

  /** Fails the webhook if it doesn't get through, so Stripe sends it again. */
  private async pushReturnedPayout(helper: User, message: string, title: string): Promise<void> {
    const push = this.notificationsService
      .sendToUser(helper.id, title, message, { type: 'PAYOUT_RETURNED' })
      .then((sent) => sent !== false)
      .catch((error) => {
        this.logger.error(`Payout push failed: ${error.message}`);
        return false;
      });
    let told = false;
    await atMost(RETURNED_PAYOUT_WAIT_MS, push.then((sent) => (told = sent)));
    if (!told) throw new ConflictException('The helper could not be told yet');
  }

  private tellTeam(subject: string, text: string): Promise<void> {
    return this.mailService.send(process.env.SUPPORT_EMAIL ?? 'team@pin-gig.com', `[PinGig] ${subject}`, text);
  }


  async updateOrder(
    orderId: string,
    userId: string,
    updateOrderDto: UpdateOrderDto,
  ): Promise<Order> {
    this.moderationService.assertClean(updateOrderDto.title, updateOrderDto.description);

    await this.dataSource.transaction(async (manager) => {
      const order = await this.lockOrder(manager, orderId);

      // Only requester can edit order
      if (order.requesterId !== userId) {
        throw new BadRequestException('Only the requester can edit this gig');
      }

      // Only PENDING or CANCELLED orders can be edited
      if (order.status !== OrderStatus.PENDING && order.status !== OrderStatus.CANCELLED) {
        throw new BadRequestException(
          order.status === OrderStatus.ACCEPTED
            ? "A helper has accepted this gig, so it can't be changed any more."
            : "This gig is completed, so it can't be changed any more.",
        );
      }

      const wasCancelled = order.status === OrderStatus.CANCELLED;
      if (order.removedAt) {
        throw new BadRequestException("PinGig took this gig down, so it can't be opened again. Questions: team@pin-gig.com.");
      }

      // Deleting and suspending don't see a cancelled gig, so they must not run while it opens again
      if (wasCancelled) await this.usersService.lockActiveUser(manager, userId);

      // One from before cards has nothing behind its reward
      if (wasCancelled && !order.isDemo && this.paymentsService.enabled) {
        throw new BadRequestException('A cancelled gig cannot be opened again. Post a new gig instead.');
      }

      // Cancelled on another phone while the form was open. Older apps don't say
      if (wasCancelled && updateOrderDto.reopens === false && order.paymentStatus === OrderPaymentStatus.NOT_REQUIRED) {
        throw new ConflictException(
          'This gig was cancelled meanwhile, so nothing was saved. Save again to open it for helpers.',
        );
      }

      if (order.paymentStatus !== OrderPaymentStatus.NOT_REQUIRED) {
        // A card payment is fixed: the reward can't change and a cancelled
        // (refunded) order can't be reopened. Post a new order instead.
        if (wasCancelled) {
          throw new BadRequestException('A cancelled gig cannot be opened again. Post a new gig instead.');
        }
        if (
          updateOrderDto.rewardAmount !== undefined &&
          toCents(updateOrderDto.rewardAmount) !== toCents(order.rewardAmount)
        ) {
          throw new BadRequestException('The reward of a paid gig cannot be changed');
        }
        if (updateOrderDto.title !== undefined) order.title = updateOrderDto.title;
        if (updateOrderDto.description !== undefined) {
          order.description = order.agentKeyId
            ? withAgentNote(updateOrderDto.description ?? '', DESCRIPTION_MAX)
            : updateOrderDto.description;
        }
        await manager.save(Order, order);
        return;
      }
      const newReward = updateOrderDto.rewardAmount !== undefined
        ? updateOrderDto.rewardAmount
        : order.rewardAmount;

      if (toCents(newReward) <= 0) {
        throw new BadRequestException('Reward amount must be greater than 0');
      }
      if (order.isDemo && this.paymentsService.enabled) this.paymentsService.assertRewardAllowed(newReward);

      // Keep the escrow equal to the reward. A cancelled order has been
      // refunded, so reactivating it holds the full reward again.
      // Legacy PENDING orders (escrow 0) start being escrowed here too.
      const heldCents = wasCancelled ? 0 : toCents(order.escrowedAmount ?? 0);
      // No money is held for demo orders
      const diffCents = order.isDemo ? 0 : toCents(newReward) - heldCents;

      if (diffCents > 0) {
        await this.walletService.holdEscrow(manager, userId, diffCents / 100, order.id);
      } else if (diffCents < 0) {
        await this.walletService.refundEscrow(
          manager,
          userId,
          -diffCents / 100,
          order.id,
          `Reward lowered for order "${order.title}"`,
        );
      }

      if (wasCancelled) {
        order.status = OrderStatus.PENDING;
        order.cancelledAt = null;
        if (order.helperId) order.pastHelperIds = [...new Set([...order.pastHelperIds, order.helperId])];
        order.helperId = null;
        order.acceptedAt = null;
        order.cancelRequestedAt = null;
        order.cancelDeclinedAt = null;
        order.doneAt = null;
        order.disputedAt = null;
        order.aiReviewedAt = null;
        order.aiRuling = null;
        order.aiClaimedAt = null;
      }
      if (updateOrderDto.title !== undefined) {
        order.title = updateOrderDto.title;
      }
      if (updateOrderDto.description !== undefined) {
        order.description = updateOrderDto.description;
      }
      order.rewardAmount = newReward;
      order.escrowedAmount = order.isDemo ? 0 : newReward;

      await manager.save(Order, order);
    });

    return this.findOrderById(orderId);
  }

  async cancelOrder(
    orderId: string,
    userId: string,
    {
      onlyUnpaid = false,
      onlyOpen = false,
      expected = undefined as CancelOutcome | undefined,
      /** News for a requester who is not the one cancelling, if money goes back to them. */
      ifRefunded = undefined as OrderUpdate | undefined,
      /** News for a helper who is taken off the gig by the team. */
      ifLeft = undefined as OrderUpdate | undefined,
    } = {},
  ): Promise<Order> {
    let reopened: Order | null = null;
    let notify: OrderUpdate | null = null;

    await this.moneySurely(async (manager) => {
      const order = await this.lockOrder(manager, orderId);

      // Both requester and helper can cancel
      if (order.requesterId !== userId && order.helperId !== userId) {
        throw new BadRequestException('Only the requester or helper can cancel this gig');
      }
      if (onlyUnpaid && order.paymentStatus !== OrderPaymentStatus.REQUIRES_PAYMENT) {
        throw new BadRequestException('This gig has been paid in the meantime');
      }

      // Cannot cancel completed orders
      if (order.status === OrderStatus.COMPLETED) {
        throw new BadRequestException('Cannot cancel a completed gig');
      }

      // Already cancelled by requester
      if (order.status === OrderStatus.CANCELLED) {
        throw new BadRequestException('This gig is already cancelled');
      }

      const isRequester = order.requesterId === userId;
      if (onlyOpen && order.status === OrderStatus.ACCEPTED) {
        throw new ConflictException('Someone has just taken this gig');
      }

      const asks = isRequester && order.status === OrderStatus.ACCEPTED && !this.cancelRequestExpired(order);
      // They agreed to something else, so let them choose again. Older apps don't say
      const outcome: CancelOutcome = asks
        ? 'ASKED'
        : isRequester || order.cancelRequestedAt || order.disputedAt || order.chargebackAt
          ? 'CANCELLED'
          : 'REOPENED';
      // Where nothing can be done at all, the reasons below say why
      const possible = asks
        ? !order.doneAt && !order.cancelDeclinedAt && !order.cancelRequestedAt
        : isRequester || order.status === OrderStatus.ACCEPTED;
      if (expected && expected !== outcome && possible) {
        const change =
          outcome === 'ASKED'
            ? 'A helper has just taken this gig'
            : expected === 'ASKED'
              ? 'Your helper is no longer on this gig'
              : order.chargebackAt
                ? "The requester's bank is now reviewing the payment"
                : order.disputedAt
                  ? 'The requester has just reported a problem'
                  : 'The requester has just asked to cancel';
        throw new ConflictException(`${change}, so nothing was cancelled. Look at it again before you choose.`);
      }

      if (asks) {
        if (order.doneAt) {
          throw new BadRequestException(
            order.disputedAt
              ? 'This gig is being settled. Contact team@pin-gig.com.'
              : 'Your helper says the work is done. Confirm it or report a problem instead.',
          );
        }
        // Someone may already be doing the work, so ask them first
        if (order.cancelDeclinedAt) {
          throw new BadRequestException(
            'Your helper declined this cancellation. Contact team@pin-gig.com and we will settle it.',
          );
        }
        if (order.cancelRequestedAt) {
          throw new BadRequestException(
            order.chargebackAt
              ? 'You already asked to cancel. This is settled once your bank has decided.'
              : 'You already asked to cancel. Your helper has 48 hours to respond.',
          );
        }
        order.cancelRequestedAt = new Date();
        await manager.save(Order, order);
        notify = {
          to: order.helperId,
          payload: {
            orderId: order.id,
            title: order.title,
            status: 'CANCEL_REQUESTED',
            message: order.chargebackAt
              ? `The requester wants to cancel "${order.title}". This is settled once their bank has decided about the payment.`
              : `The requester wants to cancel "${order.title}". If you don't respond within 48 hours, it will be cancelled and refunded.`,
          },
        };
        await this.holdUpdateMail(manager, notify);
      } else if (isRequester || order.cancelRequestedAt || order.disputedAt) {
        // Nobody has accepted, the helper ran out of time, or the helper backs out
        // of a cancellation or dispute (which gives the requester what they asked)
        // A helper who gives up during a dispute was not asked to, and a suspension is not their choice
        const byRequester = (isRequester && !ifRefunded) || !!order.cancelRequestedAt;
        notify = await this.refundAndCancel(manager, order, isRequester ? order.helperId : order.requesterId, { onlyUnpaid, byRequester });
        // A helper who let the 48 hours pass may not see a push either, and money back is worth a mail
        if (notify) await this.holdUpdateMail(manager, notify);
        if (onlyUnpaid) {
          notify = {
            to: order.requesterId,
            payload: {
              orderId: order.id,
              title: order.title,
              status: 'CANCELLED',
              message: `Your AI agent withdrew "${order.title}", so there is nothing to pay.`,
            },
          };
        }
      } else if (order.chargebackAt) {
        // The money is frozen, so nobody else may start on it. The bank's
        // decision settles the payment (handlePaymentIssue).
        order.status = OrderStatus.CANCELLED;
        order.cancelledAt = new Date();
        await manager.save(Order, order);
        notify = {
          to: order.requesterId,
          payload: {
            orderId: order.id,
            title: order.title,
            status: 'CANCELLED',
            message: `Your helper withdrew from "${order.title}", so it was cancelled. Your bank is reviewing the payment and decides about the refund.`,
          },
        };
        await this.holdUpdateMail(manager, notify);
      } else {
        // Helper cancel: return to PENDING (escrow stays held)
        if (order.status === OrderStatus.PENDING) {
          throw new BadRequestException('Nobody has accepted this gig yet');
        }
        if (await this.paymentsService.helperWasPaid(order)) {
          throw new HelperAlreadyPaid('The requester already paid you for this gig. Questions: team@pin-gig.com.');
        }

        // Suspending cancels what nobody has taken, so this one can't open again
        // Locked, so a suspension under way is waited for and one to come finds the gig open
        const owner = await manager.findOne(User, {
          where: { id: order.requesterId },
          lock: { mode: 'for_no_key_update' },
        });
        if (owner.suspendedAt) {
          notify = await this.refundAndCancel(manager, order, order.requesterId);
          notify.payload.message = `Your helper dropped out of "${order.title}". It was cancelled and the reward refunded, as your account is suspended.`;
        } else {
          // Those nearby were told of it once; after a while they no longer look for it
          if (Date.now() - new Date(order.acceptedAt).getTime() > ANNOUNCE_AGAIN_MS) reopened = order;
          order.status = OrderStatus.PENDING;
          order.reopenedAt = new Date();
          order.pastHelperIds = [...new Set([...order.pastHelperIds, order.helperId])];
          order.helperId = null;
          order.acceptedAt = null;
          order.cancelRequestedAt = null;
          order.cancelDeclinedAt = null;
          order.doneAt = null;
          await manager.save(Order, order);

          notify = {
            to: order.requesterId,
            payload: {
              orderId: order.id,
              title: order.title,
              status: 'PENDING',
              message: `Your helper dropped out of "${order.title}". Other people can take it again.`,
            },
          };
        }
        await this.holdUpdateMail(manager, notify);
      }
      if (ifRefunded && order.paymentStatus === OrderPaymentStatus.REFUNDED) {
        await this.holdUpdateMail(manager, ifRefunded);
      }
      if (ifLeft) {
        // It may be open again or over
        ifLeft.payload.status = order.status;
        await this.holdUpdateMail(manager, ifLeft);
      }
    }).catch((error) => this.finishIfPaid(orderId, error));

    this.notifyOrderUpdate(notify);
    if (reopened) {
      // Also so that scripts/moderate waits for it before it exits
      beforeLeaving(this.notifyNearbyHelpers(reopened, userId)).catch((error) =>
        this.logger.error(`Could not announce order ${orderId} again: ${error.message}`),
      );
    }

    return this.findOrderById(orderId);
  }

  /** The helper's answer to a pending cancellation request. */
  async answerCancelRequest(orderId: string, helperId: string, answer: CancelAnswer): Promise<Order> {
    let notify: OrderUpdate | null = null;
    const save = async (manager: EntityManager) => {
      const order = await this.lockOrder(manager, orderId);
      if (order.helperId !== helperId) {
        throw new BadRequestException('Only the helper can answer a cancellation request');
      }
      if (
        order.status !== OrderStatus.ACCEPTED ||
        !order.cancelRequestedAt ||
        order.cancelDeclinedAt
      ) {
        throw new BadRequestException('There is no open cancellation request');
      }
      if (answer === CancelAnswer.APPROVE) {
        notify = await this.refundAndCancel(manager, order, order.requesterId, { byRequester: true });
        await this.holdUpdateMail(manager, notify);
        return;
      }
      // The 48 hours stand still while the bank decides
      if (this.cancelRequestExpired(order) && !order.chargebackAt) {
        throw new BadRequestException('The 48 hours to respond have passed');
      }
      order.cancelDeclinedAt = new Date();
      await manager.save(Order, order);
      const explain = await this.howToExplain(manager, order);
      // Settled by hand, like reports: WARN so it stands out in CloudWatch
      this.logger.warn(
        `CANCEL_DISPUTE order=${order.id} requester=${order.requesterId} helper=${order.helperId} reward=${order.rewardAmount}`,
      );
      notify = {
        to: order.requesterId,
        payload: {
          orderId: order.id,
          title: order.title,
          status: 'CANCEL_DECLINED',
          message: `Your helper declined to cancel "${order.title}". ${explain}; ${this.whatNext(order)}.`,
        },
      };
      await this.holdUpdateMail(manager, notify);
    };
    // A no moves no money, so it need not wait behind those that wait for Stripe
    await (answer === CancelAnswer.APPROVE ? this.moneySurely(save) : surely(this.dataSource, save)).catch((error) =>
      this.finishIfPaid(orderId, error),
    );
    this.notifyOrderUpdate(notify);
    return this.findOrderById(orderId);
  }

  /** The team takes a gig down after a report (scripts/moderate). Waits for the messages, as the script exits afterwards. */
  async removeGig(orderId: string): Promise<Order> {
    let updates: OrderUpdate[] = [];
    await this.moneySurely(async (manager) => {
      const order = await this.lockOrder(manager, orderId);
      if (order.status !== OrderStatus.PENDING && order.status !== OrderStatus.ACCEPTED) {
        throw new BadRequestException(`This gig is already ${order.status.toLowerCase()}`);
      }
      if (order.doneAt) {
        throw new BadRequestException(
          order.disputedAt
            ? `The helper says the work is done, so decide who gets the money: ${settleCommand(orderId)}`
            : 'The helper says the work is done. It ends by itself when the requester answers, or 72 hours after that. If the 72 hours are over or one of them is suspended, you can decide: ' +
                settleCommand(orderId),
        );
      }
      const paid = order.paymentStatus === OrderPaymentStatus.PAID;
      order.removedAt = new Date();
      await this.refundAndCancel(manager, order, null);
      const message = `PinGig took down "${order.title}" because it breaks our rules${paid ? ', and the reward was refunded' : ''}. Questions: team@pin-gig.com.`;
      updates = [order.requesterId, order.helperId]
        .filter(Boolean)
        .map((to) => ({ to, payload: { orderId, title: order.title, status: 'CANCELLED', message } }));
      for (const update of updates) await this.holdUpdateMail(manager, update);
    });
    await Promise.all(updates.map((update) => this.notifyOrderUpdate(update)));
    return this.findOrderById(orderId);
  }

  /**
   * What nobody has taken is cancelled and refunded, and gigs they were going
   * to help with are open to others again: without a login they can't mark them
   * done. Work that is done is still paid, and a helper of theirs may finish.
   */
  async closeGigsOfSuspended(userId: string) {
    const gigs = await this.ordersRepository.find({
      where: [
        { requesterId: userId, status: In([OrderStatus.PENDING, OrderStatus.ACCEPTED]) },
        { helperId: userId, status: OrderStatus.ACCEPTED },
      ],
      order: { createdAt: 'ASC' },
    });
    const removed: string[] = [];
    const reopened: string[] = [];
    const failed: string[] = [];
    const taken: Order[] = [];
    for (const gig of gigs) {
      const { id } = gig;
      const helps = gig.helperId === userId;
      // Work that was done, or a cancellation they said no to, is for the team to settle
      if (gig.status === OrderStatus.ACCEPTED && (!helps || gig.doneAt || gig.cancelDeclinedAt)) {
        taken.push(gig);
        continue;
      }
      try {
        // They can't look it up any more
        const told: OrderUpdate = {
          to: userId,
          payload: {
            orderId: id,
            title: gig.title,
            status: 'CANCELLED',
            message: helps
              ? `Your account was suspended, so you are no longer the helper for "${gig.title}". Please don't go there or carry on with it, as you wouldn't be paid.`
              : `Your account was suspended, so "${gig.title}" was cancelled and your payment refunded. It can take a few days to show up on your card.`,
          },
        };
        // Of their own gigs only open ones: someone who took it meanwhile is not asked to cancel
        const { status } = await this.cancelOrder(id, userId, { onlyOpen: !helps, ...(helps ? { ifLeft: told } : { ifRefunded: told }) });
        // A helper leaving can also end the gig: a cancellation was waiting, or the bank holds the money
        (status === OrderStatus.CANCELLED ? removed : reopened).push(id);
        // Waited for, as the script exits afterwards. No mail held: nothing was refunded
        if (told.mail) await this.notifyOrderUpdate(told);
      } catch (error) {
        if (error instanceof ConflictException) taken.push(gig);
        else failed.push(`${id}: ${error.message}`);
      }
    }
    for (const { id, requesterId } of taken) {
      if (requesterId !== userId) continue;
      await this.tellOwnerIsAway(id).catch((error) => failed.push(`${id}: ${error.message}`));
    }
    return { removed, reopened, failed, taken };
  }

  /** The helper writes to someone who can't read it, and may be on their way to a closed door. */
  private async tellOwnerIsAway(orderId: string): Promise<void> {
    let update: OrderUpdate | null = null;
    await surely(this.dataSource, async (manager) => {
      update = null;
      const order = await this.lockOrder(manager, orderId);
      // Otherwise it ends by itself, and there is nothing for the helper to do
      if (order.status !== OrderStatus.ACCEPTED || order.doneAt || order.disputedAt || order.cancelRequestedAt) return;
      const owner = await manager.findOneByOrFail(User, { id: order.requesterId });
      // The command may be run again. Allowed back and suspended anew is new
      if (!owner.suspendedAt || !(await this.noteOnce(manager, `away ${orderId} ${order.helperId} ${owner.suspendedAt.getTime()}`))) return;
      update = {
        to: order.helperId,
        payload: {
          orderId,
          title: order.title,
          status: 'ACCEPTED',
          message: `${owner.name} can't use PinGig right now and won't see your messages about "${order.title}". ${
            order.chargebackAt
              ? 'Their bank is still reviewing the payment, so please wait with the work, or drop out with "Cancel gig" on its page.'
              : 'If you can do it without them, mark it done and you get paid. If not, you can drop out with "Cancel gig" on its page.'
          }`,
        },
      };
      await this.holdUpdateMail(manager, update);
    });
    await this.notifyOrderUpdate(update);
  }

  /**
   * Settle a dispute, by the judge or by hand (scripts/resolve-dispute), and
   * tell both people. Waits for those messages, as the script exits afterwards.
   */
  async resolveDispute(orderId: string, outcome: 'refund' | 'payout', reason = '', appeal = '', teamNews = ''): Promise<Order> {
    const order = await this.findOrderById(orderId);
    // A suspended requester can't report a problem, and a suspended helper can't mend the account the money goes to
    const canDecide =
      !!order.doneAt &&
      (this.doneExpired(order) ||
        (await this.dataSource
          .getRepository(User)
          .existsBy({ id: In([order.requesterId, order.helperId]), suspendedAt: Not(IsNull()) })));
    const isOpen = (o: Order) =>
      o.status === OrderStatus.ACCEPTED && !!(o.cancelDeclinedAt || o.disputedAt || (canDecide && o.doneAt));
    if (!isOpen(order)) throw new BadRequestException('This gig has no open dispute');
    const ruling = `PinGig ${order.cancelDeclinedAt || order.disputedAt ? 'reviewed the dispute about' : 'looked at'} "${order.title}" and ${outcome === 'payout' ? 'paid the helper' : 'refunded the requester'}.`;
    const payload = {
      orderId,
      title: order.title,
      status: outcome === 'payout' ? 'COMPLETED' : 'CANCELLED',
      message: [ruling, reason, appeal].filter(Boolean).join(' '),
    };
    // The reason can repeat what was said in the chat
    const push = [ruling, appeal].filter(Boolean).join(' ');
    let updates: OrderUpdate[] = [];
    /** With the decision, so that no restart loses the news of it. */
    const note = async (manager: EntityManager) => {
      updates = [order.requesterId, order.helperId].map((to) => ({ to, payload, push }));
      for (const update of updates) await this.holdUpdateMail(manager, update);
      if (teamNews) await this.queueTeamMail(manager, orderId, teamNews);
    };
    if (outcome === 'payout') {
      // Whoever is on it now: there is no screen here that could show an earlier helper
      await this.confirmAndPay(orderId, order.requesterId, order.helperId, note).catch((error) => {
        if (!(error instanceof HelperCannotBePaid)) throw error;
        // Its own words are for the requester, on whose behalf this pays
        throw new BadRequestException(
          `${error.gone ? "The helper's Stripe account is gone, so they have to set up payouts again" : "Stripe can't send money to the helper's account right now"}. The reward is still held. Once that is sorted out, run the same command again.`,
        );
      });
    } else {
      await surely(this.dataSource, async (manager) => {
        const locked = await this.lockOrder(manager, orderId);
        if (!isOpen(locked)) {
          throw new BadRequestException('This gig was settled in the meantime');
        }
        await this.refundAndCancel(manager, locked, null);
        await note(manager);
      });
    }
    await Promise.all(updates.map((update) => this.notifyOrderUpdate(update)));
    return this.findOrderById(orderId);
  }

  /**
   * Cancel and refund orders whose helper never answered, so the requester's
   * money isn't stuck. Each order is re-checked under its lock, so several
   * servers can run this at once.
   */
  async expireCancelRequests(): Promise<void> {
    const due = await this.ordersRepository.find({
      select: ['id'],
      where: {
        status: OrderStatus.ACCEPTED,
        cancelDeclinedAt: IsNull(),
        chargebackAt: IsNull(),
        cancelRequestedAt: LessThanOrEqual(new Date(Date.now() - CANCEL_RESPONSE_MS)),
      },
      order: { cancelRequestedAt: 'ASC' },
    });
    for (const { id } of due) {
      // The next server does the rest, rather than be cut off halfway
      if (this.isStopping) return;
      try {
        const updates: OrderUpdate[] = [];
        await surely(this.dataSource, async (manager) => {
          const order = await this.lockOrder(manager, id);
          if (order.status !== OrderStatus.ACCEPTED || order.chargebackAt || !this.cancelRequestExpired(order)) return;
          const toHelper = await this.refundAndCancel(manager, order, order.helperId, { byRequester: true });
          updates.push(toHelper, { ...toHelper, to: order.requesterId });
          for (const update of updates) await this.holdUpdateMail(manager, update);
        });
        updates.forEach((update) => this.notifyOrderUpdate(update));
      } catch (failure) {
        const error = await this.finishIfPaid(id, failure).catch((e) => e);
        this.logger.error(`Could not expire cancel request of order ${id}: ${error.message}`);
        if (await this.changedMeanwhile(id)) continue;
        await this.reportOnce(
          id,
          `Requester not refunded for order ${id}`,
          `The helper did not answer the cancel request within 48 hours, but the refund failed: ${error.message}\n\nPinGig keeps retrying.`,
        );
      }
    }
  }

  /** The money of a gig that nobody takes must not be held for good. */
  async refundUntakenGigs(now = Date.now()): Promise<void> {
    const since = new Date(now - UNTAKEN_DAYS * 24 * 60 * 60 * 1000);
    const due = (manager = this.dataSource.manager) =>
      manager
        .createQueryBuilder(Order, 'o')
        .select('o.id')
        .where('o.status = :open AND NOT o.isDemo AND o.chargebackAt IS NULL', { open: OrderStatus.PENDING })
        // With cards on, the others are from before cards and nothing was paid for them
        .andWhere('o.paymentStatus = :held', {
          held: this.paymentsService.enabled ? OrderPaymentStatus.PAID : OrderPaymentStatus.NOT_REQUIRED,
        })
        .andWhere('COALESCE(o.reopenedAt, o.paidAt, o.createdAt) <= :since', { since });
    for (const { id } of await due().orderBy('o.createdAt').getMany()) {
      // The next server does the rest, rather than be cut off halfway
      if (this.isStopping) return;
      try {
        let update: OrderUpdate | null = null;
        await this.moneySurely(async (manager) => {
          update = null;
          const order = await this.lockOrder(manager, id);
          // Taken, cancelled or open anew while this waited for the lock
          if (!(await due(manager).andWhere('o.id = :id', { id }).getExists())) return;
          const isCard = order.paymentStatus === OrderPaymentStatus.PAID;
          update = await this.refundAndCancel(manager, order, order.requesterId);
          const reward = `$${Number(order.rewardAmount).toFixed(2)}`;
          const back = isCard
            ? `the full ${reward} is on its way back to your card. Banks take a few days to show it`
            : `the full ${reward} is back in your balance`;
          update.payload.message = `Nobody took "${order.title}" within ${UNTAKEN_DAYS} days, so it was cancelled and ${back}. You can post it again.`;
          await this.holdUpdateMail(manager, update);
        });
        this.notifyOrderUpdate(update);
      } catch (error) {
        this.logger.error(`Could not refund order ${id}, which nobody took: ${error.message}`);
        await this.reportOnce(
          id,
          `Requester not refunded for order ${id}`,
          `Nobody took the gig within ${UNTAKEN_DAYS} days, but the refund failed: ${error.message}\n\nPinGig keeps retrying.`,
        );
      }
    }
  }

  /** News from the bank that was waiting for the same gig can explain why a sweep could not finish it. */
  private changedMeanwhile(id: string): Promise<boolean> {
    return this.dataSource.transaction(async (manager) => {
      const order = await this.lockOrder(manager, id);
      return order.status !== OrderStatus.ACCEPTED || !!order.chargebackAt;
    });
  }

  private doneExpired(order: Order): boolean {
    return !!order.doneAt && Date.now() - new Date(order.doneAt).getTime() >= DONE_RESPONSE_MS;
  }

  private cancelRequestExpired(order: Order): boolean {
    return (
      !!order.cancelRequestedAt &&
      !order.cancelDeclinedAt &&
      Date.now() - new Date(order.cancelRequestedAt).getTime() >= CANCEL_RESPONSE_MS
    );
  }

  /** Give the held reward back and close the order. Returns the message for `notifyUserId`. */
  private async refundAndCancel(
    manager: EntityManager,
    order: Order,
    notifyUserId: string | null,
    { onlyUnpaid = false, byRequester = false } = {},
  ): Promise<OrderUpdate | null> {
    if (order.paymentStatus !== OrderPaymentStatus.NOT_REQUIRED) {
      await this.paymentsService.refundOrder(manager, order, { onlyUnpaid });
    } else if (toCents(order.escrowedAmount ?? 0) > 0) {
      await this.walletService.refundEscrow(
        manager,
        order.requesterId,
        order.escrowedAmount,
        order.id,
        `Refund for cancelled order "${order.title}"`,
      );
    }
    // Also if Stripe had the payment before we heard of it
    if (byRequester && order.paymentStatus === OrderPaymentStatus.REFUNDED) order.paidCancelAt = new Date();
    order.status = OrderStatus.CANCELLED;
    order.cancelledAt = new Date();
    order.escrowedAmount = 0;
    await manager.save(Order, order);

    if (!notifyUserId) return null;
    return sayIfPractice(order, {
      to: notifyUserId,
      payload: {
        orderId: order.id,
        title: order.title,
        status: 'CANCELLED',
        message: `"${order.title}" has been cancelled and the reward refunded`,
      },
    });
  }

  /**
   * In-app event plus a push, since the other person may not have the app open.
   * Also emailed when silence has consequences, as push may be turned off.
   */
  private async notifyOrderUpdate(update: OrderUpdate | null): Promise<void> {
    if (!update) return;
    this.locationGateway.sendOrderAcceptedNotification(update.to, update.payload);
    const push = this.notificationsService
      .sendToUser(update.to, 'Gig update', update.push ?? update.payload.message, {
        type: 'ORDER_UPDATE',
        orderId: update.payload.orderId,
      })
      .catch((error) => this.logger.error(`Order update push failed: ${error.message}`));
    await beforeLeaving(Promise.all([push, update.mail && this.sendHeld(update.mail)]).then(() => undefined));
  }

  /** Call it after the last change to the gig: the state saved here drops the mail once it is old news. */
  private async holdUpdateMail(manager: EntityManager, update: OrderUpdate): Promise<void> {
    const { to: userId, payload: { orderId } } = update;
    const order = await manager.findOneByOrFail(Order, { id: orderId });
    const { message } = sayIfPractice(order, update).payload;
    const state = this.stateFrom(order);
    update.mail = await this.holdMail(manager, { userId, orderId, state, message });
  }

  private async mailOrderUpdate(to: string, message: string, note = ''): Promise<void> {
    const user = await this.usersService.findById(to);
    if (!user?.email || !user.emailVerified) return;
    await this.mailService.send(
      user.email,
      'News about your PinGig gig',
      `Hi ${user.name},\n\n${message}${/[.!?]$/.test(message) ? '' : '.'}\n\n${note}${user.suspendedAt ? "While your account is suspended you can't answer in the app. Write to team@pin-gig.com instead." : 'Open the PinGig app and go to My gigs to see it.'}`,
    );
  }

  /** What a message about a gig says is true until one of these changes. */
  private async stateOf(orderId: string): Promise<string> {
    return this.stateFrom(await this.ordersRepository.findOneByOrFail({ id: orderId }));
  }

  private stateFrom(o: Order): string {
    const unpaid = o.paymentStatus === OrderPaymentStatus.REQUIRES_PAYMENT;
    return JSON.stringify([o.status, unpaid, o.helperId, o.doneAt, o.disputedAt, o.cancelRequestedAt, o.cancelDeclinedAt, o.chargebackAt, o.refundFailedAt]);
  }

  /** Tried again after an outage, by whichever server gets there, also one started since. */
  private async retryMails(): Promise<void> {
    await this.mailService.saveKept();
    // Too late to matter, also while mail is still down
    await this.dataSource.query(
      `DELETE FROM unsent_mails WHERE id IN (SELECT id FROM unsent_mails WHERE since < $1 FOR UPDATE SKIP LOCKED)`,
      [new Date(Date.now() - MAIL_AGAIN_MS)],
    );
    // One address that is always refused must not hold up the others, but if mail is down they all fail
    let isFromTheStart = !this.lastMailTried;
    for (let failures = 0; failures < 3 && !this.isStopping; ) {
      const next = await this.heldPlaces.run(() => this.sendNextUnsentMail({ id: MoreThan(this.lastMailTried) })).catch((error) => {
        this.logger.error(`Could not send kept mail: ${error.message}`);
        return null;
      });
      this.lastMailTried = next?.id ?? 0;
      if (!next && isFromTheStart) return;
      isFromTheStart ||= !next;
      if (next) failures = next.sent ? 0 : failures + 1;
    }
  }

  /** The first of these that nobody else is sending. */
  private sendNextUnsentMail(where: FindOptionsWhere<UnsentMail>): Promise<{ id: number; sent: boolean } | null> {
    return this.dataSource.transaction(async (manager) => {
      // Locked until it is sent, so the other server takes another one. No gig is locked
      const mail = await manager.findOne(UnsentMail, {
        where,
        order: { id: 'ASC' },
        lock: { mode: 'pessimistic_write', onLocked: 'skip_locked' },
      });
      if (!mail) return null;
      try {
        await this.sendUnsentMail(mail);
      } catch (error) {
        this.logger.error(`Kept email failed for user ${mail.userId}: ${error.message}`);
        return { id: mail.id, sent: false };
      }
      await manager.delete(UnsentMail, mail.id);
      return { id: mail.id, sent: true };
    });
  }

  /** Sends nothing if nobody is there to read it, or the gig has moved on. */
  private async sendUnsentMail({ userId, orderId, state, message, since }: UnsentMail): Promise<void> {
    const user = await this.usersService.findById(userId);
    if (!user?.email) return;
    if (state === PASSWORD_CHANGED) return this.mailService.sendPasswordChanged(user, message);
    // For payouts, the state is the subject where it is not "on its way"
    if (!orderId) return this.mailPayout(user, message, state ?? undefined);
    // Without a state (the database was out too) a mail that may be old news beats none
    if (state !== null && (await this.stateOf(orderId)) !== state) return;
    const hours = Math.round((Date.now() - since.getTime()) / 3_600_000);
    await this.mailOrderUpdate(
      userId,
      message,
      // News like "you were paid" is as good hours later. "Dog sitting for 3 hours" is a title, not a deadline
      !hours || !/\d+ hours/.test(message.replace(/".*"/s, ''))
        ? ''
        : `This mail is ${hours === 1 ? 'an hour' : `${hours} hours`} late, so you have less time than it says. The gig's page in the app shows until when.\n\n`,
    );
  }

  /**
   * SELECT ... FOR UPDATE on an order inside the given transaction.
   */
  private async lockOrder(manager: EntityManager, orderId: string): Promise<Order> {
    const order = await manager
      .createQueryBuilder(Order, 'order')
      .setLock('pessimistic_write')
      .where('order.id = :orderId', { orderId })
      .getOne();

    if (!order) {
      throw new NotFoundException(`There is no gig ${orderId}`);
    }
    return order;
  }

}
