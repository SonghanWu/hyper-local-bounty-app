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
  createTransfer(args: {
    amountCents: number;
    destinationAccountId: string;
    sourceChargeId: string | null;
    orderId: string;
  }): Promise<string>;
  createExpressAccount(email: string | null, userId: string): Promise<string>;
  createAccountLink(accountId: string, refreshUrl: string, returnUrl: string): Promise<string>;
  getAccountStatus(accountId: string): Promise<{ payoutsEnabled: boolean; detailsSubmitted: boolean }>;
  constructWebhookEvent(rawBody: Buffer, signature: string | undefined): Stripe.Event;
}

export class StripeGateway implements PaymentGateway {
  private readonly stripe: Stripe;

  constructor(secretKey: string, private readonly webhookSecret: string) {
    this.stripe = new Stripe(secretKey);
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

  async createPaymentIntent({ amountCents, customerId, orderId, requesterId }) {
    const pi = await this.stripe.paymentIntents.create(
      {
        amount: amountCents,
        currency: 'usd',
        customer: customerId,
        automatic_payment_methods: { enabled: true },
        transfer_group: `order_${orderId}`,
        metadata: { orderId, requesterId },
        description: `PinGig task ${orderId}`,
      },
      { idempotencyKey: `pi-${orderId}` },
    );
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
    const r = await this.stripe.refunds.create(
      { payment_intent: paymentIntentId, metadata: { orderId } },
      { idempotencyKey: `refund-${orderId}` },
    );
    return r.id;
  }

  async createTransfer({ amountCents, destinationAccountId, sourceChargeId, orderId }) {
    const t = await this.stripe.transfers.create(
      {
        amount: amountCents,
        currency: 'usd',
        destination: destinationAccountId,
        transfer_group: `order_${orderId}`,
        ...(sourceChargeId ? { source_transaction: sourceChargeId } : {}),
        metadata: { orderId },
      },
      { idempotencyKey: `payout-${orderId}` },
    );
    return t.id;
  }

  async createExpressAccount(email: string | null, userId: string) {
    const a = await this.stripe.accounts.create({
      type: 'express',
      country: 'US',
      email: email ?? undefined,
      capabilities: { transfers: { requested: true } },
      business_type: 'individual',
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

  async getAccountStatus(accountId: string) {
    const a = await this.stripe.accounts.retrieve(accountId);
    return { payoutsEnabled: !!a.payouts_enabled, detailsSubmitted: !!a.details_submitted };
  }

  constructWebhookEvent(rawBody: Buffer, signature: string | undefined) {
    return this.stripe.webhooks.constructEvent(rawBody, signature ?? '', this.webhookSecret);
  }
}

/** In-memory gateway for local runs and CI. Never used in production. */
export class FakeStripeGateway implements PaymentGateway {
  readonly paymentIntents = new Map<string, { amount: number; status: string; orderId: string }>();
  readonly refunds: Array<{ paymentIntentId: string; orderId: string }> = [];
  readonly transfers: Array<{ amount: number; destination: string; orderId: string }> = [];
  readonly accounts = new Map<string, { payoutsEnabled: boolean }>();
  private readonly usedKeys = new Map<string, string>();

  private once(key: string, make: () => string) {
    if (!this.usedKeys.has(key)) this.usedKeys.set(key, make());
    return this.usedKeys.get(key)!;
  }

  async createCustomer() {
    return `cus_fake_${randomUUID()}`;
  }
  async createEphemeralKey() {
    return `ek_fake_${randomUUID()}`;
  }
  async createPaymentIntent({ amountCents, orderId }) {
    const id = this.once(`pi-${orderId}`, () => `pi_fake_${randomUUID()}`);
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
    if (pi) pi.status = 'canceled';
  }
  async getLatestChargeId(id: string) {
    return `ch_fake_${id}`;
  }
  async refundPaymentIntent(paymentIntentId: string, orderId: string) {
    return this.once(`refund-${orderId}`, () => {
      this.refunds.push({ paymentIntentId, orderId });
      return `re_fake_${randomUUID()}`;
    });
  }
  async createTransfer({ amountCents, destinationAccountId, orderId }) {
    return this.once(`payout-${orderId}`, () => {
      this.transfers.push({ amount: amountCents, destination: destinationAccountId, orderId });
      return `tr_fake_${randomUUID()}`;
    });
  }
  async createExpressAccount() {
    const id = `acct_fake_${randomUUID().slice(0, 8)}`;
    this.accounts.set(id, { payoutsEnabled: false });
    return id;
  }
  async createAccountLink(accountId: string) {
    return `https://connect.stripe.com/setup/fake/${accountId}`;
  }
  async getAccountStatus(accountId: string) {
    const a = this.accounts.get(accountId);
    return { payoutsEnabled: !!a?.payoutsEnabled, detailsSubmitted: !!a?.payoutsEnabled };
  }
  constructWebhookEvent(rawBody: Buffer) {
    // No signature in fake mode: tests post events directly.
    return JSON.parse(rawBody.toString('utf8'));
  }
}
