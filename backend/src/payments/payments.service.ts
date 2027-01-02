import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, EntityManager } from 'typeorm';
import { isUUID } from 'class-validator';
import { User } from '../users/user.entity';
import { assertMayPost } from '../orders/fair-use';
import { Order, OrderPaymentStatus, OrderStatus } from '../orders/order.entity';
import { FakeStripeGateway, PaymentGateway, StripeGateway } from './stripe-gateway';
import { toCents } from '../wallet/wallet.service';
import { atMost } from '../common/at-most';
import { choiceSetting, numberSetting } from '../common/settings';
import { Turnstile } from '../common/turnstile';
import { surely } from '../common/surely';

/** Something Stripe told us about a payment after it was made. */
export type PaymentIssue = {
  kind: 'chargeback_opened' | 'chargeback_escalated' | 'chargeback_won' | 'chargeback_lost' | 'refunded' | 'partly_refunded' | 'refund_failed';
  paymentIntentId: string;
  /** Which chargeback, for telling a new one from a repeated event */
  disputeId?: string;
  /** What the bank wants back, which can be less than the payment */
  disputedCents?: number;
  /** The bank only asks about the payment: Stripe has not taken any money */
  inquiry?: boolean;
  /** Stripe says it was an inquiry before this event. */
  wasInquiry?: boolean;
  /** Of a payment refunded in part: how much so far */
  refundedCents?: number;
  /** Of a refund that failed: how much of that did not arrive */
  failedCents?: number;
  /** Which refund that was */
  refundId?: string;
};

/** Stripe said no, so trying again soon hardly helps, unlike after a lost connection. */
export const isRefusal = (error: any): boolean =>
  error?.type === 'StripeInvalidRequestError' || error?.type === 'StripeCardError';

/**
 * Stripe's definite answer that there is no account by this id that we can use:
 * https://docs.stripe.com/error-codes#account-invalid. Lost connections and outages look different.
 */
const isGoneAccount = (error: any): boolean => error?.code === 'account_invalid' && error?.statusCode === 403;

/** Deleted in Stripe's dashboard, or made with the test key: https://docs.stripe.com/error-codes#resource-missing */
const isGone = (error: any, what: 'customer' | 'intent'): boolean =>
  error?.code === 'resource_missing' && error?.param === what;

/** Stripe paid the helper, but its answer never reached us, so the gig still looks open. */
export class HelperAlreadyPaid extends BadRequestException {}

/** The held reward can't reach the helper until they set up payouts again. */
export class HelperCannotBePaid extends BadRequestException {
  constructor(
    readonly helper: User,
    readonly stripeAccountId: string,
    readonly gone: boolean,
  ) {
    super(
      (gone
        ? 'Your helper has to set up payouts again before they can be paid'
        : 'Stripe can’t send money to your helper’s payout account right now') +
        ', so this gig is not completed yet. The reward is still held. ' +
        (gone ? 'Confirm again once they have.' : 'Your helper has been told. Confirm again once it is sorted out.'),
    );
  }
  /** Its own words are for the requester, whose yes it answers. */
  get forTeam(): string {
    return this.gone
      ? "The helper's Stripe account is gone, so they have to set up payouts again."
      : "Stripe can't send money to the helper's account right now.";
  }
}

const CHARGEBACK_HOLD =
  "The requester's bank is reviewing this payment, so it is on hold. Contact team@pin-gig.com if you need help.";

/** 'prevented' is refunded by a rule of ours, or blocked by the card network, and then nothing was taken. */
const isBlocked = (dispute: any) =>
  dispute.status === 'prevented' && dispute.payment_method_details?.card?.case_type === 'block';
const bankHasIt = (dispute: any) =>
  dispute.status === 'lost' || (dispute.status === 'prevented' && !isBlocked(dispute));

/** Whether they may take paid gigs: money we can't send them would be stuck, even with payouts on. */
const canBePaid = (status: { payoutsEnabled: boolean; transfersOff?: boolean }) =>
  status.payoutsEnabled && !status.transfersOff;

/**
 * Real-money payments through Stripe Connect ("separate charges and
 * transfers"):
 *
 *   post order   → requester pays the reward with a PaymentIntent; the order
 *                  only becomes visible once Stripe confirms the payment
 *   complete     → reward minus platform fee is transferred to the helper's
 *                  Stripe Express account
 *   1st of month → each helper's Stripe balance is paid out to their bank if
 *                  it reaches MIN_PAYOUT_USD (default $25); smaller balances
 *                  roll over. Stripe charges per active account per month and
 *                  per payout, so batching keeps small tasks from losing
 *                  money, and money still in the helper's balance can be
 *                  taken back if the requester's bank opens a chargeback.
 *   cancel       → requester gets a full refund
 *
 * PinGig never stores a spendable balance, so there is no stored-value
 * wallet to regulate. Enabled with PAYMENTS_MODE=stripe; the default
 * PAYMENTS_MODE=virtual keeps the old virtual-credit escrow.
 */
@Injectable()
export class PaymentsService implements OnModuleInit {
  private readonly logger = new Logger(PaymentsService.name);
  readonly enabled: boolean;
  readonly feePercentage: number;
  readonly minRewardCents: number;
  readonly maxRewardCents: number;
  readonly minPayoutCents: number;
  readonly publishableKey: string | undefined;
  private gateway: PaymentGateway | null = null;
  /** Less than half of the database connections (10), so everyone else gets theirs */
  private readonly moneyPlaces = new Turnstile(4);
  private readonly onboardingReturnUrl: string;
  private readonly onboardingRefreshUrl: string;

  /** Hooks the orders module registers (avoids a circular import). */
  onOrderPaid?: (order: Order) => Promise<void>;
  onPaymentIssue?: (issue: PaymentIssue) => Promise<void>;
  /** Charged after the requester cancelled, and refunded. Returns what to do once that is committed. */
  onLateRefund?: (manager: EntityManager, order: Order) => Promise<() => void>;
  onLateRefundRefused?: (orderId: string, error: Error) => Promise<void>;
  onPayoutSent?: (helper: User, amountCents: number, key: string) => Promise<void>;
  /** A helper has money due, but Stripe has switched their payouts off. */
  onPayoutsOff?: (helper: User, amountCents: number, month: string, forGood: boolean) => Promise<void>;
  /** Throwing keeps the old account id, which is otherwise lost. */
  onAccountGone?: (helper: User, stripeAccountId: string, found: 'at payday' | 'at payment' | 'at setup') => Promise<void>;
  onTransfersOff?: (helper: User, stripeAccountId: string) => Promise<void>;
  onPayoutReturned?: (stripeAccountId: string, payout: { id: string; amount: number }, canceled: boolean) => Promise<void>;

  constructor(
    private readonly config: ConfigService,
    private readonly dataSource: DataSource,
  ) {
    const read = (name: string) => config.get<string>(name);
    this.enabled = choiceSetting('PAYMENTS_MODE', ['stripe', 'virtual'], read) === 'stripe';
    this.feePercentage = numberSetting('PLATFORM_FEE_PERCENTAGE', 15, { max: 100, read });
    this.minRewardCents = toCents(numberSetting('MIN_REWARD_USD', 10, { read }));
    this.maxRewardCents = toCents(numberSetting('MAX_REWARD_USD', 200, { read }));
    this.minPayoutCents = toCents(numberSetting('MIN_PAYOUT_USD', 25, { read }));
    this.publishableKey = config.get<string>('STRIPE_PUBLISHABLE_KEY');
    this.onboardingReturnUrl =
      config.get<string>('STRIPE_CONNECT_RETURN_URL') ?? 'https://pin-gig.com/payouts/done';
    this.onboardingRefreshUrl =
      config.get<string>('STRIPE_CONNECT_REFRESH_URL') ?? 'https://pin-gig.com/payouts/retry';
  }

  onModuleInit() {
    if (!this.enabled) return;
    const isProd = this.config.get<string>('NODE_ENV') === 'production';
    if (!isProd && this.config.get<string>('STRIPE_FAKE') === 'true') {
      this.gateway = new FakeStripeGateway();
      this.logger.warn('Using FakeStripeGateway (no real payments)');
      return;
    }
    const key = this.config.get<string>('STRIPE_SECRET_KEY');
    const webhookSecret = this.config.get<string>('STRIPE_WEBHOOK_SECRET');
    if (!key || !webhookSecret || !this.publishableKey) {
      throw new Error(
        'PAYMENTS_MODE=stripe needs STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET and STRIPE_PUBLISHABLE_KEY',
      );
    }
    if (isProd && key.startsWith('sk_test_')) {
      this.logger.warn('Production is running with a Stripe TEST key');
    }
    // Events about helpers' own accounts come from a second webhook with its own secret
    const connectSecret = this.config.get<string>('STRIPE_CONNECT_WEBHOOK_SECRET');
    // Only a warning: the server still takes money without it
    if (!connectSecret) {
      this.logger.warn('STRIPE_CONNECT_WEBHOOK_SECRET is not set: news about helpers\' accounts is not checked');
    }
    this.gateway = new StripeGateway(key, webhookSecret, connectSecret);
  }

  /** Exposed for tests in fake mode only. */
  get fakeGateway(): FakeStripeGateway | null {
    return this.gateway instanceof FakeStripeGateway ? this.gateway : null;
  }

  private get gw(): PaymentGateway {
    if (!this.gateway) throw new BadRequestException('Payments are not enabled');
    return this.gateway;
  }

  feeCents(amountCents: number): number {
    return Math.round((amountCents * this.feePercentage) / 100);
  }

  // ── Requester side ──────────────────────────────────────────────────

  assertRewardAllowed(rewardAmount: number) {
    if (toCents(rewardAmount) < this.minRewardCents) {
      throw new BadRequestException(
        `The minimum reward is $${(this.minRewardCents / 100).toFixed(2)}`,
      );
    }
    if (toCents(rewardAmount) > this.maxRewardCents) {
      throw new BadRequestException(
        `The maximum reward is $${(this.maxRewardCents / 100).toFixed(2)}`,
      );
    }
  }

  private async ensureCustomer(user: User): Promise<string> {
    if (user.stripeCustomerId) return user.stripeCustomerId;
    return this.createOnce(user.id, 'stripeCustomerId', () =>
      this.gw.createCustomer(user.email, user.name, user.id),
    );
  }

  /**
   * Create a Stripe object for a user and store its id, holding the user row
   * so parallel requests share one object instead of each creating their own.
   */
  private createOnce(
    userId: string,
    column: 'stripeCustomerId' | 'stripeAccountId',
    create: () => Promise<string>,
  ): Promise<string> {
    return this.moneyTransaction(async (manager) => {
      const user = await manager.findOne(User, {
        where: { id: userId },
        // Stripe can be slow, and messages to and from them must not wait for it
        lock: { mode: 'for_no_key_update' },
      });
      if (user[column]) return user[column];
      const id = await create();
      await manager.update(User, userId, { [column]: id });
      return id;
    });
  }

  /** Creates (or re-fetches) the PaymentIntent for an unpaid order. */
  async preparePayment(order: Order, requester: User) {
    if (order.paymentStatus !== OrderPaymentStatus.REQUIRES_PAYMENT) {
      throw new BadRequestException('This gig is already paid, or was cancelled. Nothing was charged.');
    }
    const customerId = await this.ensureCustomer(requester);
    try {
      return await this.preparePaymentAs(customerId, order, requester);
    } catch (error) {
      if (!isGone(error, 'customer')) throw error;
      // Or they could never pay again. Nobody can pay with the old customer's payment either
      this.logger.warn(`Stripe has no customer ${customerId} any more: making user ${requester.id} a new one`);
      if (order.paymentIntentId) {
        await this.gw.cancelPaymentIntent(order.paymentIntentId).catch((refused) => {
          if (!isRefusal(refused)) throw refused;
        });
      }
      await this.dataSource
        .getRepository(User)
        .update({ id: requester.id, stripeCustomerId: customerId }, { stripeCustomerId: null });
      const anew = await this.ensureCustomer({ ...requester, stripeCustomerId: null } as User);
      return this.preparePaymentAs(anew, order, requester, true);
    }
  }

  private async preparePaymentAs(customerId: string, order: Order, requester: User, isNewCustomer = false) {
    // Reuse the stored PaymentIntent: Stripe forgets idempotency keys after
    // about a day, and a second intent would let one order be paid twice.
    const known = order.paymentIntentId
      ? await this.gw.getPaymentIntent(order.paymentIntentId).catch((error) => {
          if (isGone(error, 'intent')) return null;
          throw error;
        })
      : null;
    // Also for gigs that were posted before they cancelled so many
    if (known?.status !== 'succeeded') await assertMayPost(this.dataSource.manager, requester.id);
    // Canceled in the dashboard, or by a cancellation that was not saved here
    const insteadOf = known?.status === 'canceled' ? known.id : undefined;
    const pi = known && !insteadOf
      ? known
      : {
          ...(await this.gw.createPaymentIntent({
            insteadOf,
            isNewCustomer,
            amountCents: toCents(order.rewardAmount),
            customerId,
            orderId: order.id,
            requesterId: requester.id,
          })),
          status: 'requires_payment_method',
          chargeId: null,
        };
    if (pi.status === 'succeeded') {
      // Paid already, but the webhook is late or got lost: catch up now.
      await this.markPaid(order.id, pi.id, pi.chargeId);
      throw new BadRequestException('This gig is already paid. Reopen it to see the update.');
    }
    if (order.paymentIntentId !== pi.id) {
      // Not if it was cancelled while Stripe made the payment: it must not be charged
      const { affected } = await this.dataSource
        .getRepository(Order)
        .update({ id: order.id, paymentStatus: OrderPaymentStatus.REQUIRES_PAYMENT }, { paymentIntentId: pi.id });
      if (!affected) {
        // A second tap gets the same payment, so it may be cancelled, or even paid, already
        await this.gw.cancelPaymentIntent(pi.id).catch((error) => {
          if (!isRefusal(error)) throw error;
        });
        throw new BadRequestException('This gig is already paid, or was cancelled. Reopen it to see the update.');
      }
    }
    const ephemeralKey = await this.gw.createEphemeralKey(customerId);
    return {
      paymentIntentClientSecret: pi.clientSecret,
      customerId,
      customerEphemeralKeySecret: ephemeralKey,
      publishableKey: this.publishableKey,
    };
  }

  /** A transaction that may have to wait for Stripe. */
  moneyTransaction<T>(work: (manager: EntityManager) => Promise<T>): Promise<T> {
    return this.moneyPlaces.run(() => this.dataSource.transaction(work));
  }

  /** Stripe may have paid the helper although its answer never reached us. */
  async helperWasPaid(order: Order): Promise<boolean> {
    return order.paymentStatus === OrderPaymentStatus.PAID && !!(await this.gw.findTransfer(order.id));
  }

  /** Whether an earlier try to pay the helper again went through, with its answer lost. */
  async helperWasRepaid(order: Order): Promise<boolean> {
    return !!order.stripeTransferReversalId && !!(await this.gw.findTransfer(order.id, order.stripeTransferReversalId));
  }

  /** Notes a share that was taken back although nobody heard Stripe's answer. */
  async noteLostReversal(order: Order): Promise<void> {
    if (order.paymentStatus !== OrderPaymentStatus.PAID_OUT || !order.stripeTransferId) return;
    order.stripeTransferReversalId ??= await this.gw.findReversal(order.stripeTransferId);
  }

  /** Whether the requester has all of the money back on their card, as Stripe sees it now. */
  refundedCents(order: Order): Promise<number> {
    return this.gw.getRefundedCents(order.paymentIntentId);
  }

  isRefunded(order: Order): Promise<boolean> {
    return this.gw.isRefunded(order.paymentIntentId);
  }

  /** Refund (or void) the requester's payment inside an order transaction. `onlyUnpaid`: never undoes a payment. */
  async refundOrder(manager: EntityManager, order: Order, { onlyUnpaid = false } = {}): Promise<void> {
    if (order.paymentStatus === OrderPaymentStatus.PAID) {
      if (order.chargebackAt) throw new BadRequestException(CHARGEBACK_HOLD);
      if (await this.helperWasPaid(order)) {
        throw new HelperAlreadyPaid('The helper was already paid for this gig. Contact team@pin-gig.com.');
      }
      order.stripeRefundId = await this.refundPayment(order);
      order.paymentStatus = OrderPaymentStatus.REFUNDED;
    } else if (order.paymentStatus === OrderPaymentStatus.REQUIRES_PAYMENT && order.paymentIntentId) {
      await this.voidUnpaidOrder(order, onlyUnpaid);
    } else if (order.paymentStatus === OrderPaymentStatus.REQUIRES_PAYMENT) {
      order.paymentStatus = OrderPaymentStatus.CANCELLED;
    }
  }

  /** Stripe forgets idempotency keys after a day, and then refuses what an earlier try has done already. */
  private async refundPayment({ paymentIntentId, id }: Order): Promise<string> {
    try {
      return await this.gw.refundPaymentIntent(paymentIntentId, id);
    } catch (error) {
      const done = isRefusal(error) && (await this.gw.isRefunded(paymentIntentId));
      const earlier = done && (await this.gw.findRefund(paymentIntentId));
      if (!earlier) throw error;
      return earlier;
    }
  }

  /**
   * Cancel the PaymentIntent of an order we believe is unpaid. Stripe refuses
   * if the payment went through and only the webhook is missing; then the
   * requester gets a refund instead of an error.
   */
  private async voidUnpaidOrder(order: Order, onlyUnpaid: boolean): Promise<void> {
    try {
      await this.gw.cancelPaymentIntent(order.paymentIntentId);
    } catch (error) {
      const status = await this.gw.getPaymentIntent(order.paymentIntentId).then(
        (intent) => intent.status,
        (gone) => {
          // From test mode, or removed at Stripe: nobody can pay it any more
          if (isGone(gone, 'intent')) return 'canceled';
          throw gone;
        },
      );
      if (status === 'succeeded') {
        if (onlyUnpaid) throw new BadRequestException('This gig has been paid in the meantime');
        order.stripeRefundId = await this.refundPayment(order);
        order.paymentStatus = OrderPaymentStatus.REFUNDED;
        return;
      }
      if (status === 'processing') {
        throw new BadRequestException('Your payment is still processing. Try again in a minute.');
      }
      if (status !== 'canceled') throw error;
    }
    order.paymentStatus = OrderPaymentStatus.CANCELLED;
  }

  // ── Helper side ─────────────────────────────────────────────────────

  /**
   * account.updated events for connected accounts need a separate Connect
   * webhook destination; ask Stripe directly so onboarding works without it.
   */
  async refreshPayoutsEnabled(helperId: string): Promise<void> {
    if (!this.enabled) return;
    const repo = this.dataSource.getRepository(User);
    const helper = await repo.findOne({ where: { id: helperId } });
    if (!helper?.stripeAccountId || helper.stripePayoutsEnabled) return;
    const status = await this.accountStatus(helper.stripeAccountId);
    if (status && canBePaid(status)) await this.savePayoutsEnabled(helper.id, helper.stripeAccountId, true);
  }

  async assertCanReceivePayouts(helperId: string, manager: EntityManager) {
    const helper = await manager.getRepository(User).findOne({ where: { id: helperId } });
    if (!helper?.stripeAccountId || !helper.stripePayoutsEnabled) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'PAYOUTS_NOT_SET_UP',
        // True for someone who never set up and for someone Stripe has stopped paying
        message: 'Your payouts have to be on before you can accept paid gigs. Check your Wallet.',
      });
    }
  }

  /** Pay the helper inside the completion transaction. Idempotent per order. */
  async payoutOrder(manager: EntityManager, order: Order): Promise<{ netCents: number; feeCents: number }> {
    if (order.paymentStatus !== OrderPaymentStatus.PAID) {
      throw new BadRequestException('This gig has not been paid');
    }
    // Only the requester can ask for this
    if (order.chargebackAt) throw new BadRequestException(CHARGEBACK_HOLD.replace("The requester's", 'Your'));
    const helper = await manager.getRepository(User).findOne({ where: { id: order.helperId } });
    if (!helper?.stripeAccountId) {
      throw new BadRequestException('The helper has not set up payouts');
    }
    const amountCents = toCents(order.rewardAmount);
    const feeCents = this.feeCents(amountCents);
    const netCents = amountCents - feeCents;
    const chargeId = order.stripeChargeId ?? (await this.gw.getLatestChargeId(order.paymentIntentId));
    // Accounts made before monthly payouts still pay out automatically; switch
    // them before money arrives so it waits in their balance.
    await this.gw.setManualPayouts(helper.stripeAccountId).catch((error) =>
      this.logger.error(`Could not switch ${helper.stripeAccountId} to manual payouts: ${error.message}`),
    );
    // Stripe forgets idempotency keys after a day, so look for an earlier try first
    const account = helper.stripeAccountId;
    const earlier = await this.gw.findTransfer(order.id);
    // A refund we haven't heard of yet: paying the helper too would be from our own money
    if (!earlier && (await this.gw.isRefunded(order.paymentIntentId))) {
      throw new BadRequestException('The payment for this gig was already refunded. Contact team@pin-gig.com.');
    }
    order.stripeTransferId =
      earlier ??
      (await this.transferTo(helper, {
        amountCents: netCents,
        destinationAccountId: account,
        sourceChargeId: chargeId,
        orderId: order.id,
      }));
    order.stripeChargeId = chargeId;
    order.paymentStatus = OrderPaymentStatus.PAID_OUT;
    return { netCents, feeCents };
  }

  /** Throws HelperCannotBePaid if it is their account that stands in the way. */
  private transferTo(helper: User, transfer: Parameters<PaymentGateway['createTransfer']>[0]): Promise<string> {
    const account = transfer.destinationAccountId;
    return this.gw.createTransfer(transfer).catch(async (error) => {
      // A lost connection while asking leaves Stripe's first answer to speak for itself
      const gone = !(await this.accountStatus(account).catch(() => true));
      if (!gone && error.code !== 'insufficient_capabilities_for_transfer') throw error;
      this.logger.error(`Helper ${helper.id} can't be paid for order ${transfer.orderId}: ${error.message}`);
      throw new HelperCannotBePaid(helper, account, gone);
    });
  }

  /** Outside the money transaction, which was rolled back. Once per account. */
  async tellCannotBePaid({ helper, stripeAccountId, gone }: HelperCannotBePaid): Promise<void> {
    // No account at all: they are setting up a new one right now
    if (!stripeAccountId) return;
    try {
      if (!gone) {
        // No more paid gigs meanwhile. Accepting and the Wallet ask Stripe again
        await this.savePayoutsEnabled(helper.id, stripeAccountId, false);
        return await this.onTransfersOff?.(helper, stripeAccountId);
      }
      await this.onAccountGone?.(helper, stripeAccountId, 'at payment');
      await this.savePayoutsEnabled(helper.id, stripeAccountId, false);
    } catch (error) {
      // The next try to pay them tells again
      this.logger.error(`Could not tell of helper ${helper.id} who can't be paid: ${error.message}`);
    }
  }

  /**
   * Take the helper's share back while the requester's bank reviews a
   * chargeback. Works while the money is still in the helper's Stripe balance
   * (it is paid out monthly). Returns false if Stripe refused for good, for
   * example because the balance was already paid out. Temporary errors
   * (network, rate limit, Stripe outage) are thrown so the webhook fails and
   * Stripe sends it again.
   */
  async reverseHelperTransfer(order: Order): Promise<boolean> {
    if (!order.stripeTransferId || order.stripeTransferReversalId) return false;
    try {
      order.stripeTransferReversalId = await this.gw.reverseTransfer(order.stripeTransferId, order.id);
      return true;
    } catch (error) {
      // For an account that is gone Stripe says no in its own way, and for good
      if (!isRefusal(error) && !isGoneAccount(error)) throw error;
      // An earlier try may have gone through, with its answer lost and its key forgotten since
      order.stripeTransferReversalId = await this.gw.findReversal(order.stripeTransferId);
      if (order.stripeTransferReversalId) return true;
      this.logger.error(`Could not reverse transfer for order ${order.id}: ${error.message}`);
      return false;
    }
  }

  /** Pay the helper again after a chargeback we won. */
  async repayHelperAfterReversal(manager: EntityManager, order: Order): Promise<void> {
    if (!order.stripeTransferReversalId) return;
    const helper = await manager.getRepository(User).findOne({ where: { id: order.helperId } });
    if (!helper?.stripeAccountId) throw new HelperCannotBePaid(helper, null, true);
    const amountCents = toCents(order.rewardAmount);
    // As in payoutOrder: an earlier try may have gone through
    order.stripeTransferId =
      (await this.gw.findTransfer(order.id, order.stripeTransferReversalId)) ??
      (await this.transferTo(helper, {
        amountCents: amountCents - this.feeCents(amountCents),
        destinationAccountId: helper.stripeAccountId,
        sourceChargeId: null,
        orderId: order.id,
        afterReversalId: order.stripeTransferReversalId,
      }));
    order.stripeTransferReversalId = null;
  }

  /**
   * Monthly payout to helpers' banks. Safe to run repeatedly and from several
   * servers: a payout empties the balance, and Stripe is asked first whether
   * there was one this month. Returns how many helpers were paid and how many failed,
   * and `busy` if another server's payout was still on its way.
   */
  async payOutHelpers(
    now = new Date(),
    isTooLate = () => false,
  ): Promise<{ paid: number; failed: number; errors: string[]; busy?: true }> {
    const errors: string[] = [];
    if (!this.enabled) return { paid: 0, failed: 0, errors };
    const month = now.toISOString().slice(0, 7);
    const helpers = await this.dataSource
      .getRepository(User)
      .createQueryBuilder('u')
      .where('u.stripeAccountId IS NOT NULL')
      // Switched off matters only if we ever sent them enough to be due
      .andWhere(
        `(u."stripePayoutsEnabled" OR (SELECT COALESCE(SUM(o."rewardAmount"), 0) FROM orders o
          WHERE o."helperId" = u.id AND o."stripeTransferId" IS NOT NULL)
          >= CASE WHEN u."deletedAt" IS NULL THEN :due ELSE 0.01 END)`,
        { due: this.minPayoutCents / 100 },
      )
      .getMany();
    let paid = 0;
    let failed = 0;
    let busy = false;
    const noted: Promise<void>[] = [];
    for (const helper of helpers) {
      if (isTooLate()) break;
      try {
        // Money can't be sent for an account that Stripe no longer has
        if (!helper.stripePayoutsEnabled && !(await this.accountStatus(helper.stripeAccountId))) continue;
        await this.gw.setManualPayouts(helper.stripeAccountId);
        const available = await this.gw.getAvailableBalanceCents(helper.stripeAccountId);
        // Someone who deleted their account can't earn the rest of the minimum
        if (available < (helper.deletedAt ? 1 : this.minPayoutCents)) {
          // A server that died right after making the payout told nobody. Telling is once per month
          const made =
            !helper.deletedAt &&
            (await this.gw.findPayoutCents(helper.stripeAccountId, `monthly-${helper.stripeAccountId}-${month}`));
          if (made) noted.push(this.tellPayoutSent(helper, made, `monthly-${helper.stripeAccountId}-${month}`));
          continue;
        }
        const before = helper.stripePayoutsEnabled ? null : await this.payoutsOn(helper);
        if (before && !before.on) {
          await this.onPayoutsOff?.(helper, available, month, before.refused);
          continue;
        }
        const key = `monthly-${helper.stripeAccountId}-${month}`;
        // Paid earlier today, and earned more since: that waits for next month
        if (await this.gw.hasPayout(helper.stripeAccountId, key)) {
          // By a server that died, or lost the database, before it could tell them
          const made = !helper.deletedAt && (await this.gw.findPayoutCents(helper.stripeAccountId, key));
          if (made) noted.push(this.tellPayoutSent(helper, made, key));
          continue;
        }
        // Stripe repeats its first answer to a key, a refusal too, so a later try needs a new one
        const sent = `${key}-${now.getUTCDate()}-${now.getUTCHours()}-${available}`;
        // The last moment to leave it to the next server
        if (isTooLate()) break;
        let off: { refused: boolean } | null = null;
        let theirs = false;
        await this.gw.createPayout(helper.stripeAccountId, available, sent).catch(async (error) => {
          // Made, with the answer lost: the next run would find nothing to pay, and nobody would tell them
          if (await this.gw.hasPayout(helper.stripeAccountId, sent).catch(() => false)) return;
          // Another server, which started in another hour, was a moment quicker
          theirs = await this.gw.hasPayout(helper.stripeAccountId, key).catch(() => false);
          if (theirs) return;
          // Switched off without our having heard of it
          const current = error.code === 'payouts_not_allowed' ? await this.payoutsOn(helper) : null;
          if (!current || current.on) throw error;
          off = current;
        });
        // That server tells them
        if (theirs) continue;
        if (off) {
          await this.onPayoutsOff?.(helper, available, month, off.refused);
          continue;
        }
        paid += 1;
        if (!helper.deletedAt) noted.push(this.tellPayoutSent(helper, available, key));
        this.logger.log(`Monthly payout of $${(available / 100).toFixed(2)} to helper ${helper.id}`);
      } catch (caught) {
        let error = caught;
        // Another server is making this very payout right now. It can still fail, also on a server
        // that is just stopping, so the month is not done yet
        if (error.code === 'idempotency_key_in_use') {
          busy = true;
          continue;
        }
        // An account that is gone is news once, not a failed payout every month
        const gone = helper.stripePayoutsEnabled && !(await this.accountStatus(helper.stripeAccountId).catch(() => true));
        if (gone) {
          try {
            await this.onAccountGone?.(helper, helper.stripeAccountId, 'at payday');
            await this.savePayoutsEnabled(helper.id, helper.stripeAccountId, false);
            continue;
          } catch (untold) {
            error = untold;
          }
        }
        failed += 1;
        const who = helper.deletedAt ? 'Deleted account' : `${helper.name} <${helper.email}>`;
        errors.push(`${who}, Stripe account ${helper.stripeAccountId}: ${error.message}`);
        this.logger.error(`Monthly payout failed for helper ${helper.id}: ${error.message}`);
      }
    }
    // The caller marks the month as done: not before each helper's news is saved
    await Promise.all(noted);
    return { paid, failed, errors, ...(busy && { busy }) };
  }

  /** Waited for at the end only: the other helpers' payouts go on meanwhile. */
  private async tellPayoutSent(helper: User, cents: number, key: string): Promise<void> {
    await this.onPayoutSent?.(helper, cents, key).catch((error) =>
      this.logger.error(`Could not tell helper ${helper.id} of their payout: ${error.message}`),
    );
  }

  /** Asks Stripe how it is now, and remembers it. */
  private async payoutsOn(helper: User): Promise<{ on: boolean; refused: boolean }> {
    const status = await this.gw.getAccountStatus(helper.stripeAccountId);
    if (canBePaid(status) !== helper.stripePayoutsEnabled) {
      await this.savePayoutsEnabled(helper.id, helper.stripeAccountId, canBePaid(status));
    }
    // What is in their balance already can go to the bank even with transfers off
    return { on: status.payoutsEnabled, refused: status.review === 'refused' };
  }

  /** What Stripe said holds for that account only: they may have a new one by now. */
  private async savePayoutsEnabled(id: string, stripeAccountId: string, stripePayoutsEnabled: boolean): Promise<void> {
    await this.dataSource.getRepository(User).update({ id, stripeAccountId }, { stripePayoutsEnabled });
  }

  /** Null only if Stripe says the account is gone. */
  private async accountStatus(accountId: string) {
    try {
      return await this.gw.getAccountStatus(accountId);
    } catch (error) {
      if (!isGoneAccount(error)) throw error;
      return null;
    }
  }

  async startOnboarding(user: User): Promise<string> {
    let existing = user.stripeAccountId;
    const status = existing && (await this.accountStatus(existing));
    if (status) {
      await this.gw.setManualPayouts(existing);
      // Once everything is filled in, the setup form has nothing left to change, unless
      // Stripe asks for more: https://docs.stripe.com/connect/hosted-onboarding
      if (status.detailsSubmitted && !status.requirementsDue) return this.gw.createDashboardLink(existing);
    } else if (existing) {
      // Earlier transfers are still found by gig, so a new account can't be paid for them twice
      this.logger.warn(`ACCOUNT_GONE helper=${user.id} account=${existing}`);
      await this.onAccountGone?.(user, existing, 'at setup');
      await this.dataSource
        .getRepository(User)
        .update({ id: user.id, stripeAccountId: existing }, { stripeAccountId: null, stripePayoutsEnabled: false });
      existing = null;
    }
    const accountId =
      existing ??
      (await this.createOnce(user.id, 'stripeAccountId', () =>
        this.gw.createExpressAccount(user.email, user.id),
      ));
    return this.gw.createAccountLink(accountId, this.onboardingRefreshUrl, this.onboardingReturnUrl);
  }

  async refreshPayoutStatus(user: User) {
    const none = { connected: false, payoutsEnabled: false, detailsSubmitted: false };
    if (!user.stripeAccountId) return none;
    const status = (await this.accountStatus(user.stripeAccountId)) ?? none;
    const { transfersOff, ...shown } = { transfersOff: false, ...status };
    const payoutsEnabled = canBePaid(status);
    if (payoutsEnabled !== user.stripePayoutsEnabled) {
      await this.savePayoutsEnabled(user.id, user.stripeAccountId, payoutsEnabled);
    }
    // gone: they had an account, so "not set up yet" would be untrue
    return { connected: status !== none, ...shown, payoutsEnabled, ...(status === none && { gone: true }) };
  }

  // ── Webhooks ────────────────────────────────────────────────────────

  async handleWebhook(rawBody: Buffer, signature: string | undefined) {
    let event;
    try {
      event = this.gw.constructWebhookEvent(rawBody, signature);
    } catch (err) {
      throw new BadRequestException(`Webhook signature verification failed: ${err.message}`);
    }

    switch (event.type) {
      case 'payment_intent.succeeded': {
        const pi = event.data.object as any;
        await this.markPaid(pi.metadata?.orderId, pi.id, pi.latest_charge ?? null);
        break;
      }
      case 'account.updated': {
        const users = this.dataSource.getRepository(User);
        const stripeAccountId = (event.data.object as any).id;
        // Events can come late, so ask how it is now
        if (stripeAccountId && (await users.existsBy({ stripeAccountId }))) {
          // Null if Stripe no longer lets us see it
          const status = await this.accountStatus(stripeAccountId);
          await users.update({ stripeAccountId }, { stripePayoutsEnabled: !!status && canBePaid(status) });
        }
        break;
      }
      case 'charge.dispute.created':
        await this.reportIssue('chargeback_opened', event.data.object);
        // Some cannot be answered and open as already decided
        if (bankHasIt(event.data.object)) await this.reportIssue('chargeback_lost', event.data.object);
        if (isBlocked(event.data.object)) await this.reportIssue('chargeback_won', event.data.object);
        break;
      // An inquiry that becomes a chargeback sends these, not a second 'created'
      case 'charge.dispute.updated':
      case 'charge.dispute.funds_withdrawn': {
        // Updates are also sent for evidence: the team is told of the change only once
        const { object, previous_attributes } = event.data as any;
        if (object.status === 'needs_response') {
          await this.reportIssue('chargeback_escalated', object, !!previous_attributes?.status?.startsWith('warning_'));
        }
        break;
      }
      case 'charge.dispute.closed': {
        // 'won', 'lost', 'prevented', or 'warning_closed' for an inquiry that went nowhere
        const lost = bankHasIt(event.data.object);
        await this.reportIssue(lost ? 'chargeback_lost' : 'chargeback_won', event.data.object);
        break;
      }
      case 'charge.refunded': {
        // Also sent for our own refunds, which are already recorded by then
        const full = (event.data.object as any).refunded;
        await this.reportIssue(full ? 'refunded' : 'partly_refunded', event.data.object);
        break;
      }
      case 'refund.failed':
        await this.reportIssue('refund_failed', event.data.object);
        break;
      case 'payout.failed':
      case 'payout.canceled':
        // Without an account it is PinGig's own payout
        if (event.account) await this.onPayoutReturned?.(event.account, event.data.object as any, event.type === 'payout.canceled');
        break;
      default:
        break;
    }
    return { received: true };
  }

  /** An error here fails the webhook, so Stripe sends it again later. */
  private async reportIssue(kind: PaymentIssue['kind'], object: any, wasInquiry = false) {
    const pi = object.payment_intent;
    const paymentIntentId = typeof pi === 'string' ? pi : pi?.id;
    const dispute = kind.startsWith('chargeback') && {
      disputeId: object.id,
      disputedCents: object.amount,
      inquiry: !!object.status?.startsWith('warning_'),
      wasInquiry,
    };
    if (paymentIntentId) await this.onPaymentIssue?.({ kind, paymentIntentId, ...dispute, refundedCents: object.amount_refunded, ...(kind === 'refund_failed' && { failedCents: object.amount, refundId: object.id }) });
  }

  private async markPaid(orderId: string | undefined, paymentIntentId: string, chargeId: string | null) {
    if (!isUUID(orderId)) return;
    let paidOrder: Order | null = null;
    let refundLateCancel = false;
    let refunded: Order | null = null;
    let tellOfRefund: (() => void) | undefined;
    await surely(this.dataSource, async (manager) => {
      const order = await manager
        .createQueryBuilder(Order, 'o')
        .setLock('pessimistic_write')
        .where('o.id = :orderId', { orderId })
        .getOne();
      if (!order || order.paymentIntentId !== paymentIntentId) return;
      if (order.paymentStatus === OrderPaymentStatus.REQUIRES_PAYMENT) {
        order.paymentStatus = OrderPaymentStatus.PAID;
        order.paidAt = new Date();
        order.stripeChargeId = typeof chargeId === 'string' ? chargeId : null;
        await manager.save(Order, order);
        // Not if a chargeback, heard of first, has taken it down
        if (order.status === OrderStatus.PENDING) paidOrder = order;
      } else if (order.paymentStatus === OrderPaymentStatus.CANCELLED) {
        // Paid after the requester cancelled: give the money back.
        refundLateCancel = true;
        order.stripeRefundId = await this.refundPayment(order);
        order.paymentStatus = OrderPaymentStatus.REFUNDED;
        refunded = await manager.save(Order, order);
        tellOfRefund = await this.onLateRefund?.(manager, refunded);
      }
    }).catch(async (error) => {
      if (refundLateCancel && isRefusal(error)) await this.onLateRefundRefused?.(orderId, error);
      throw error;
    });
    if (refunded) {
      this.logger.warn(`Refunded late payment for cancelled order ${orderId}`);
      tellOfRefund?.();
    }
    if (paidOrder && this.onOrderPaid) {
      // Pushes to people nearby; Stripe doesn't have to wait for them
      const log = (e: Error) => this.logger.error(`onOrderPaid failed for ${orderId}: ${e.message}`);
      await atMost(2000, this.onOrderPaid(paidOrder), log).catch(log);
    }
  }
}
