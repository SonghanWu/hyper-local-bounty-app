import Stripe from 'stripe';
import { randomUUID } from 'crypto';

/**
 * The subset of Stripe the app uses. StripeGateway talks to Stripe;
 * FakeStripeGateway is an in-memory stand-in for local runs and CI, which
 * can't reach api.stripe.com and must never move real money.
 */
export interface PaymentGateway {
  createCustomer(email: string | null, name: string, userId: string): Promise<string>;
  createEphemeralKey(customerId: string): Promise<string>;
  createPaymentIntent(args: {
    amountCents: number;
    customerId: string;
    orderId: string;
    requesterId: string;
    /** One that was canceled, which can't be paid any more. */
    insteadOf?: string;
    /** Asked before for a customer that Stripe no longer has: the answer to that is kept under the usual key. */
    isNewCustomer?: boolean;
  }): Promise<{ id: string; clientSecret: string }>;
  getPaymentIntent(paymentIntentId: string): Promise<{
    id: string;
    clientSecret: string;
    status: string;
    chargeId: string | null;
  }>;
  cancelPaymentIntent(paymentIntentId: string): Promise<void>;
  getLatestChargeId(paymentIntentId: string): Promise<string | null>;
  refundPaymentIntent(paymentIntentId: string, orderId: string): Promise<string>;
  /** Whether all of the money went back to the card. */
  isRefunded(paymentIntentId: string): Promise<boolean>;
  /** How much of it is back on the card, without what failed. */
  getRefundedCents(paymentIntentId: string): Promise<number>;
  /** A refund of this payment that did not fail. */
  findRefund(paymentIntentId: string): Promise<string | null>;
  createTransfer(args: {
    amountCents: number;
    destinationAccountId: string;
    sourceChargeId: string | null;
    orderId: string;
    /** The reversal this transfer makes up for. Part of the idempotency key, so each one is repaid once. */
    afterReversalId?: string;
  }): Promise<string>;
  /** The helper's payment for an order, if Stripe made one. */
  /** The latest transfer for this order, or the one that made up for a reversal. */
  findTransfer(orderId: string, afterReversalId?: string): Promise<string | null>;
  /** Takes a transfer back from the helper's Stripe balance. Idempotent per order. */
  reverseTransfer(transferId: string, orderId: string): Promise<string>;
  findReversal(transferId: string): Promise<string | null>;
  /** Helpers are paid out by PinGig once a month, not by Stripe after each transfer. */
  setManualPayouts(accountId: string): Promise<void>;
  getAvailableBalanceCents(accountId: string): Promise<number>;
  createPayout(accountId: string, amountCents: number, idempotencyKey: string): Promise<string>;
  /** Was a payout made whose idempotency key starts like this? */
  hasPayout(accountId: string, keyStart: string): Promise<boolean>;
  findPayoutCents(accountId: string, keyStart: string): Promise<number | null>;
  createExpressAccount(email: string | null, userId: string): Promise<string>;
  createAccountLink(accountId: string, refreshUrl: string, returnUrl: string): Promise<string>;
  /** The helper's own page at Stripe. Only there can they change their bank once their details are in. */
  createDashboardLink(accountId: string): Promise<string>;
  /** requirementsDue: Stripe is waiting for something that only its setup form takes. */
  getAccountStatus(
    accountId: string,
  ): Promise<{ payoutsEnabled: boolean; detailsSubmitted: boolean; requirementsDue?: boolean; transfersOff?: boolean; review?: Review }>;
  constructWebhookEvent(rawBody: Buffer, signature: string | undefined): Stripe.Event;
}

/**
 * Stripe repeats its first answer to an idempotency key for a day, a refusal
 * and a server error too. Nothing moved under a key that was refused, so once the
 * reason is gone the next try gets a key of its own. After a server error something
 * may have: callers look for it first, and Stripe moves no more than was paid.
 */
async function pastRefusals<T>(key: string, send: (idempotencyKey: string) => Promise<T>): Promise<T> {
  try {
    return await send(key);
  } catch (error) {
    const isAnswer = error?.type === 'StripeInvalidRequestError' || error?.type === 'StripeAPIError';
    if (!isAnswer || error.headers?.['idempotent-replayed'] !== 'true') throw error;
    return send(`${key}-${Date.now()}`);
  }
}

export class StripeGateway implements PaymentGateway {
  private readonly stripe: Stripe;

  constructor(secretKey: string, private readonly webhookSecret: string, private readonly connectWebhookSecret?: string) {
    this.stripe = new Stripe(secretKey, { timeout: 10_000, maxNetworkRetries: 1 });
  }

  async createCustomer(email: string | null, name: string, userId: string) {
    const c = await this.stripe.customers.create({
      email: email ?? undefined,
      name,
      metadata: { userId },
    });
    return c.id;
  }

  async createEphemeralKey(customerId: string) {
    const key = await this.stripe.ephemeralKeys.create(
      { customer: customerId },
      { apiVersion: Stripe.API_VERSION },
    );
    return key.secret!;
  }

  async createPaymentIntent({ amountCents, customerId, orderId, requesterId, insteadOf = undefined, isNewCustomer = false }) {
    const payment = {
      amount: amountCents,
      currency: 'usd',
      customer: customerId,
      automatic_payment_methods: { enabled: true },
      transfer_group: `order_${orderId}`,
      metadata: { orderId, requesterId },
      description: `PinGig task ${orderId}`,
    };
    const key = ['pi', orderId, insteadOf, isNewCustomer && customerId].filter(Boolean).join('-');
    // One made twice is paid once: only the newest reaches the phone
    const pi = await pastRefusals(key, (idempotencyKey) => this.stripe.paymentIntents.create(payment, { idempotencyKey }));
    return { id: pi.id, clientSecret: pi.client_secret! };
  }

  async getPaymentIntent(paymentIntentId: string) {
    const pi = await this.stripe.paymentIntents.retrieve(paymentIntentId);
    const charge = pi.latest_charge;
    return {
      id: pi.id,
      clientSecret: pi.client_secret!,
      status: pi.status as string,
      chargeId: typeof charge === 'string' ? charge : charge?.id ?? null,
    };
  }

  async cancelPaymentIntent(paymentIntentId: string) {
    await this.stripe.paymentIntents.cancel(paymentIntentId);
  }

  async getLatestChargeId(paymentIntentId: string) {
    return (await this.getPaymentIntent(paymentIntentId)).chargeId;
  }

  async refundPaymentIntent(paymentIntentId: string, orderId: string) {
    const r = await pastRefusals(`refund-${orderId}`, (idempotencyKey) =>
      this.stripe.refunds.create({ payment_intent: paymentIntentId, metadata: { orderId } }, { idempotencyKey }),
    );
    return r.id;
  }

  async isRefunded(paymentIntentId: string) {
    const [pi, back] = await Promise.all([
      this.stripe.paymentIntents.retrieve(paymentIntentId),
      this.getRefundedCents(paymentIntentId),
    ]);
    return pi.amount_received > 0 && back >= pi.amount_received;
  }

  async getRefundedCents(paymentIntentId: string) {
    const { data } = await this.stripe.refunds.list({ payment_intent: paymentIntentId, limit: 100 });
    // One that failed gave the money back to us, not to the card
    return data.filter((r) => r.status !== 'failed' && r.status !== 'canceled').reduce((sum, r) => sum + r.amount, 0);
  }

  async findRefund(paymentIntentId: string) {
    const { data } = await this.stripe.refunds.list({ payment_intent: paymentIntentId, limit: 100 });
    return data.find((r) => r.status !== 'failed' && r.status !== 'canceled')?.id ?? null;
  }

  async createTransfer({ amountCents, destinationAccountId, sourceChargeId, orderId, afterReversalId = undefined }) {
    const key = `payout-${orderId}-${destinationAccountId}${afterReversalId ? `-${afterReversalId}` : ''}`;
    const transfer = {
      amount: amountCents,
      currency: 'usd',
      destination: destinationAccountId,
      transfer_group: `order_${orderId}`,
      ...(sourceChargeId ? { source_transaction: sourceChargeId } : {}),
      metadata: { orderId, ...(afterReversalId ? { afterReversalId } : {}) },
    };
    const t = await pastRefusals(key, (idempotencyKey) => this.stripe.transfers.create(transfer, { idempotencyKey }));
    return t.id;
  }

  async findTransfer(orderId: string, afterReversalId?: string) {
    const { data } = await this.stripe.transfers.list({ transfer_group: `order_${orderId}`, limit: 100 });
    return data.find((t) => !afterReversalId || t.metadata?.afterReversalId === afterReversalId)?.id ?? null;
  }

  async reverseTransfer(transferId: string, orderId: string) {
    const r = await pastRefusals(`reversal-${transferId}`, (idempotencyKey) =>
      this.stripe.transfers.createReversal(transferId, { metadata: { orderId, reason: 'chargeback' } }, { idempotencyKey }),
    );
    return r.id;
  }

  async findReversal(transferId: string) {
    const { data } = await this.stripe.transfers.listReversals(transferId, { limit: 100 });
    // Not one the team made by hand, which may be for a part only
    return data.find((r) => r.metadata?.reason === 'chargeback')?.id ?? null;
  }

  async setManualPayouts(accountId: string) {
    await this.stripe.accounts.update(accountId, {
      settings: { payouts: { schedule: { interval: 'manual' } } },
    });
  }

  async getAvailableBalanceCents(accountId: string) {
    const balance = await this.stripe.balance.retrieve({}, { stripeAccount: accountId });
    return balance.available.filter((b) => b.currency === 'usd').reduce((sum, b) => sum + b.amount, 0);
  }

  async createPayout(accountId: string, amountCents: number, idempotencyKey: string) {
    const p = await this.stripe.payouts.create(
      { amount: amountCents, currency: 'usd', metadata: { reason: 'monthly', key: idempotencyKey } },
      { stripeAccount: accountId, idempotencyKey },
    );
    return p.id;
  }

  async hasPayout(accountId: string, keyStart: string) {
    const { data } = await this.stripe.payouts.list({ limit: 20 }, { stripeAccount: accountId });
    return data.some((p) => p.metadata?.key?.startsWith(keyStart));
  }

  async findPayoutCents(accountId: string, keyStart: string) {
    const { data } = await this.stripe.payouts.list({ limit: 20 }, { stripeAccount: accountId });
    return data.find((p) => p.status !== 'failed' && p.status !== 'canceled' && p.metadata?.key?.startsWith(keyStart))?.amount ?? null;
  }

  async createExpressAccount(email: string | null, userId: string) {
    const a = await this.stripe.accounts.create({
      type: 'express',
      country: 'US',
      email: email ?? undefined,
      capabilities: { transfers: { requested: true } },
      business_type: 'individual',
      // Helpers are individuals without a website of their own; prefill the
      // business profile so Stripe's onboarding doesn't ask them for one.
      business_profile: {
        url: 'https://pin-gig.com',
        mcc: '7299',
        product_description: 'Local errands and small tasks done for people nearby through the PinGig app',
      },
      settings: { payouts: { schedule: { interval: 'manual' } } },
      metadata: { userId },
    });
    return a.id;
  }

  async createAccountLink(accountId: string, refreshUrl: string, returnUrl: string) {
    const link = await this.stripe.accountLinks.create({
      account: accountId,
      refresh_url: refreshUrl,
      return_url: returnUrl,
      type: 'account_onboarding',
    });
    return link.url;
  }

  async createDashboardLink(accountId: string) {
    return (await this.stripe.accounts.createLoginLink(accountId)).url;
  }

  async getAccountStatus(accountId: string) {
    const a = await this.stripe.accounts.retrieve(accountId);
    const due = [...(a.requirements?.currently_due ?? []), ...(a.requirements?.past_due ?? [])];
    return {
      payoutsEnabled: !!a.payouts_enabled,
      detailsSubmitted: !!a.details_submitted,
      requirementsDue: due.length > 0,
      transfersOff: !!a.capabilities?.transfers && a.capabilities.transfers !== 'active',
      review: reviewOf(a),
    };
  }

  constructWebhookEvent(rawBody: Buffer, signature: string | undefined) {
    const check = (secret: string) => this.stripe.webhooks.constructEvent(rawBody, signature ?? '', secret);
    try {
      return check(this.webhookSecret);
    } catch (error) {
      if (!this.connectWebhookSecret) throw error;
      return check(this.connectWebhookSecret);
    }
  }
}

/** While Stripe checks what they filled in there is nothing for them to do; after a no there is nothing they can do. */
type Review = 'checking' | 'refused' | undefined;
function reviewOf({ requirements, capabilities }: any): Review {
  const reason: string = requirements?.disabled_reason ?? '';
  if (reason.startsWith('rejected.')) return 'refused';
  if (requirements?.currently_due?.length || requirements?.past_due?.length) return undefined;
  const isChecking =
    ['requirements.pending_verification', 'under_review', 'listed'].includes(reason) ||
    requirements?.pending_verification?.length ||
    capabilities?.transfers === 'pending';
  return isChecking ? 'checking' : undefined;
}

/** Shaped like the SDK's error for a request Stripe understood and said no to. */
const refused = (message: string, code: string) =>
  Object.assign(new Error(message), { type: 'StripeInvalidRequestError', code });

function assertCustomer(gone: Set<string>, id: string) {
  if (!gone.has(id)) return;
  throw Object.assign(new Error(`No such customer: '${id}'`), {
    type: 'StripeInvalidRequestError', code: 'resource_missing', param: 'customer', statusCode: 400,
  });
}

/** In-memory gateway for local runs and CI. Never used in production. */
export class FakeStripeGateway implements PaymentGateway {
  readonly paymentIntents = new Map<string, { amount: number; status: string; orderId: string }>();
  readonly refunds: Array<{ id: string; paymentIntentId: string; orderId: string }> = [];
  readonly transfers: Array<{ id: string; amount: number; destination: string; orderId: string; afterReversalId?: string }> = [];
  readonly accounts = new Map<
    string,
    { payoutsEnabled: boolean; detailsSubmitted?: boolean; requirementsDue?: boolean; transfersOff?: boolean; review?: Review; manualPayouts?: boolean }
  >();
  readonly reversals: Array<{ id: string; transferId: string; orderId: string }> = [];
  readonly payouts: Array<{ accountId: string; amount: number; key: string }> = [];
  /** Test hook: each account's available Stripe balance in cents. */
  readonly balances = new Map<string, number>();
  /** Accounts that no longer let us in. */
  private readonly goneAccounts = new Set<string>();
  private readonly usedKeys = new Map<string, string>();
  /** What the newest event said about a payment's refund or an account; an old one changes nothing. */
  private readonly heard = new Map<string, { at: number; yes: boolean }>();
  /** What the events so far add up to. */
  private readonly refundedCents = new Map<string, number>();

  private hear(id: string, at: number, yes: boolean) {
    if (at < (this.heard.get(id)?.at ?? 0)) return false;
    this.heard.set(id, { at, yes });
    return true;
  }

  /** Each event counts once, however often it is sent. */
  // A field, as Stripe's own gateway has no such method
  private readonly addRefund = (paymentIntentId: string, eventId: string | undefined, next: (before: number) => number) => {
    if (eventId && this.usedKeys.has(`refund news ${eventId}`)) return;
    if (eventId) this.usedKeys.set(`refund news ${eventId}`, '');
    this.refundedCents.set(paymentIntentId, next(this.refundedCents.get(paymentIntentId) ?? 0));
  };

  private once(key: string, make: () => string) {
    if (!this.usedKeys.has(key)) this.usedKeys.set(key, make());
    return this.usedKeys.get(key)!;
  }

  async createCustomer() {
    return `cus_fake_${randomUUID()}`;
  }
  /** For tests: deleted in the dashboard, or from the time before live payments. */
  readonly goneCustomers = new Set<string>();
  async createEphemeralKey(customerId: string) {
    assertCustomer(this.goneCustomers, customerId);
    return `ek_fake_${randomUUID()}`;
  }
  async createPaymentIntent({ amountCents, orderId, customerId, insteadOf = undefined }) {
    assertCustomer(this.goneCustomers, customerId);
    const id = this.once(`pi-${orderId}${insteadOf ?? ''}`, () => `pi_fake_${randomUUID()}`);
    if (!this.paymentIntents.has(id)) {
      this.paymentIntents.set(id, { amount: amountCents, status: 'requires_payment_method', orderId });
    }
    return { id, clientSecret: `${id}_secret_fake` };
  }
  async getPaymentIntent(id: string) {
    return {
      id,
      clientSecret: `${id}_secret_fake`,
      status: this.paymentIntents.get(id)?.status ?? 'requires_payment_method',
      chargeId: `ch_fake_${id}`,
    };
  }
  async cancelPaymentIntent(id: string) {
    const pi = this.paymentIntents.get(id);
    if (pi?.status === 'succeeded' || pi?.status === 'canceled') {
      throw refused(`This PaymentIntent is ${pi.status} and can't be canceled`, 'payment_intent_unexpected_state');
    }
    if (pi) pi.status = 'canceled';
  }
  async getLatestChargeId(id: string) {
    return `ch_fake_${id}`;
  }
  async refundPaymentIntent(paymentIntentId: string, orderId: string) {
    return this.once(`refund-${orderId}`, () => {
      const id = `re_fake_${randomUUID()}`;
      this.refunds.push({ id, paymentIntentId, orderId });
      return id;
    });
  }
  async findRefund(paymentIntentId: string) {
    return this.refunds.find((refund) => refund.paymentIntentId === paymentIntentId)?.id ?? null;
  }
  async isRefunded(paymentIntentId: string) {
    return this.heard.get(paymentIntentId)?.yes ?? this.refunds.some((refund) => refund.paymentIntentId === paymentIntentId);
  }
  async getRefundedCents(paymentIntentId: string) {
    return this.refundedCents.get(paymentIntentId) ?? 0;
  }
  async createTransfer({ amountCents, destinationAccountId, orderId, afterReversalId = undefined }) {
    return this.once(afterReversalId ? `payout-${orderId}-${afterReversalId}` : `payout-${orderId}`, () => {
      const id = `tr_fake_${randomUUID()}`;
      this.transfers.push({ id, amount: amountCents, destination: destinationAccountId, orderId, afterReversalId });
      this.balances.set(destinationAccountId, (this.balances.get(destinationAccountId) ?? 0) + amountCents);
      return id;
    });
  }
  async findTransfer(orderId: string, afterReversalId?: string) {
    const isIt = (t: { orderId: string; afterReversalId?: string }) =>
      t.orderId === orderId && (!afterReversalId || t.afterReversalId === afterReversalId);
    // Stripe lists the newest first
    return [...this.transfers].reverse().find(isIt)?.id ?? null;
  }
  async reverseTransfer(transferId: string, orderId: string) {
    return this.once(`reversal-${transferId}`, () => {
      // Stripe only reverses a transfer_group transfer that the helper's balance still covers
      const transfer = this.transfers.find((t) => t.id === transferId);
      if (transfer) {
        const balance = this.balances.get(transfer.destination) ?? 0;
        if (balance < transfer.amount) throw refused('Insufficient funds to reverse this transfer', 'balance_insufficient');
        this.balances.set(transfer.destination, balance - transfer.amount);
      }
      const id = `trr_fake_${randomUUID()}`;
      this.reversals.push({ id, transferId, orderId });
      return id;
    });
  }
  async findReversal(transferId: string) {
    return this.reversals.find((reversal) => reversal.transferId === transferId)?.id ?? null;
  }
  async setManualPayouts(accountId: string) {
    const a = this.accounts.get(accountId);
    if (a) a.manualPayouts = true;
  }
  async getAvailableBalanceCents(accountId: string) {
    return this.balances.get(accountId) ?? 0;
  }
  async createPayout(accountId: string, amountCents: number, idempotencyKey: string) {
    return this.once(idempotencyKey, () => {
      this.payouts.push({ accountId, amount: amountCents, key: idempotencyKey });
      this.balances.set(accountId, (this.balances.get(accountId) ?? 0) - amountCents);
      return `po_fake_${randomUUID()}`;
    });
  }
  async hasPayout(accountId: string, keyStart: string) {
    return this.payouts.some((p) => p.accountId === accountId && p.key.startsWith(keyStart));
  }
  async findPayoutCents(accountId: string, keyStart: string) {
    return this.payouts.find((p) => p.accountId === accountId && p.key.startsWith(keyStart))?.amount ?? null;
  }
  async createExpressAccount() {
    const id = `acct_fake_${randomUUID().slice(0, 8)}`;
    this.accounts.set(id, { payoutsEnabled: false, manualPayouts: true });
    return id;
  }
  async createAccountLink(accountId: string) {
    return `https://connect.stripe.com/setup/fake/${accountId}`;
  }
  async createDashboardLink(accountId: string) {
    return `https://connect.stripe.com/express/fake/${accountId}`;
  }
  async getAccountStatus(accountId: string): ReturnType<PaymentGateway['getAccountStatus']> {
    if (this.goneAccounts.has(accountId)) throw Object.assign(refused('No access to this account', 'account_invalid'), { statusCode: 403 });
    const a = this.accounts.get(accountId);
    return {
      payoutsEnabled: !!a?.payoutsEnabled,
      // Stripe only pays out to accounts whose details are in
      detailsSubmitted: !!(a?.detailsSubmitted || a?.payoutsEnabled),
      requirementsDue: !!a?.requirementsDue,
      transfersOff: !!a?.transfersOff,
      review: a?.review,
    };
  }
  constructWebhookEvent(rawBody: Buffer) {
    // No signature in fake mode: tests post events directly.
    const event = JSON.parse(rawBody.toString('utf8'));
    // They stand for something that happened at Stripe, so the answers given here must agree with them
    const at = event.created ?? Date.now() / 1000;
    const { id, payment_intent, refunded, payouts_enabled, details_submitted, requirements, capabilities } = event.data?.object ?? {};
    if (event.type === 'charge.refunded' && refunded) this.hear(payment_intent, at, true);
    if (event.type === 'refund.failed') this.hear(payment_intent, at, false);
    const { amount, amount_refunded } = event.data?.object ?? {};
    if (event.type === 'charge.refunded') this.addRefund(payment_intent, event.id, () => amount_refunded ?? 0);
    if (event.type === 'refund.failed') this.addRefund(payment_intent, id, (before) => Math.max(0, before - (amount ?? before)));
    if (event.type === 'account.application.deauthorized') this.goneAccounts.add(event.account);
    if (event.type === 'account.updated' && this.hear(id, at, !!payouts_enabled)) {
      const before = this.accounts.get(id);
      this.accounts.set(id, {
        ...before,
        payoutsEnabled: !!payouts_enabled,
        // Details once given stay given
        detailsSubmitted: details_submitted ?? !!(payouts_enabled || before?.detailsSubmitted || before?.payoutsEnabled),
        requirementsDue: !!requirements?.currently_due?.length,
        transfersOff: !!capabilities?.transfers && capabilities.transfers !== 'active',
        review: reviewOf({ requirements, capabilities }),
      });
    }
    return event;
  }
}
