import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { parse } from 'qs';
import Stripe from 'stripe';

/**
 * A local HTTP server that the real `stripe` SDK talks to, behaving as
 * docs.stripe.com says, as far as this app can tell. It refuses parameters it
 * doesn't know, like the real one (parameter_unknown).
 */
type Json = Record<string, any>;
type Answer = { status: number; body: Json };

class Refusal extends Error {
  constructor(readonly code: string, message: string, readonly status = 400, readonly type = 'invalid_request_error') {
    super(message);
  }
}

/** The parameters each request may carry; nested ones as a.b */
const ALLOWED: Record<string, string[]> = {
  'POST /v1/customers': ['email', 'name', 'metadata.*'],
  'POST /v1/ephemeral_keys': ['customer'],
  'POST /v1/payment_intents': ['amount', 'currency', 'customer', 'automatic_payment_methods.enabled', 'transfer_group', 'metadata.*', 'description'],
  'GET /v1/payment_intents/:id': [],
  'POST /v1/payment_intents/:id/cancel': [],
  'POST /v1/refunds': ['payment_intent', 'metadata.*', 'amount'],
  'GET /v1/refunds': ['payment_intent', 'limit'],
  'POST /v1/transfers': ['amount', 'currency', 'destination', 'transfer_group', 'source_transaction', 'metadata.*'],
  'GET /v1/transfers': ['transfer_group', 'limit'],
  'POST /v1/transfers/:id/reversals': ['metadata.*', 'amount'],
  'GET /v1/transfers/:id/reversals': ['limit'],
  'POST /v1/accounts': ['type', 'country', 'email', 'capabilities.transfers.requested', 'business_type', 'business_profile.url', 'business_profile.mcc', 'business_profile.product_description', 'settings.payouts.schedule.interval', 'metadata.*'],
  'GET /v1/accounts/:id': [],
  'POST /v1/accounts/:id': ['settings.payouts.schedule.interval'],
  'POST /v1/accounts/:id/login_links': [],
  'POST /v1/account_links': ['account', 'refresh_url', 'return_url', 'type'],
  'GET /v1/balance': [],
  'POST /v1/payouts': ['amount', 'currency', 'metadata.*'],
  'GET /v1/payouts': ['limit'],
};

const paths = (params: Json, prefix = ''): string[] =>
  Object.entries(params).flatMap(([k, v]) =>
    prefix === 'metadata.' ? [`metadata.${k}`] : typeof v === 'object' ? paths(v, `${prefix}${k}.`) : [prefix + k],
  );

export type Account = {
  id: string;
  payouts_enabled: boolean;
  details_submitted: boolean;
  interval: string;
  available: Record<string, number>;
  pending: Record<string, number>;
  /** Stripe or the bank says no to payouts for this account */
  refusesPayouts?: boolean;
  /** Stripe has taken the account's ability to receive transfers */
  refusesTransfers?: boolean;
};

export class StripeStandIn {
  port: number;
  readonly requests: Array<{ route: string; params: Json; account?: string; key?: string; status: number }> = [];
  /** Requests the real API would not accept as they are */
  readonly unaccepted: string[] = [];
  readonly intents = new Map<string, Json>();
  readonly charges = new Map<string, Json>();
  readonly refunds: Json[] = [];
  readonly transfers: Json[] = [];
  readonly reversals: Json[] = [];
  readonly payouts: Json[] = [];
  readonly accounts = new Map<string, Account>();
  platformAvailable = 1_000_000;
  /** Answers the next requests to a route with these statuses (429 or 500). 'lost': done, but the answer never arrives */
  readonly trouble: Array<{ route: string; account?: string; status: 429 | 500 | 'lost' }> = [];
  /** How long a write takes; a real payout can take seconds */
  writeMs = 30;
  private readonly keys = new Map<string, { fingerprint: string; answer?: Answer }>();
  private server: Server;
  private serial = 0;

  async start() {
    this.server = createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      req.on('end', () => this.serve(req, raw, res));
    });
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
    this.port = (this.server.address() as AddressInfo).port;
  }

  stop() {
    this.server.closeAllConnections();
    return new Promise((done) => this.server.close(done));
  }

  private id(prefix: string) {
    return `${prefix}_${++this.serial}${Math.random().toString(36).slice(2, 8)}`;
  }

  private async serve(req: any, raw: string, res: any) {
    const url = new URL(req.url, 'http://stripe');
    const account: string | undefined = req.headers['stripe-account'];
    const key: string | undefined = req.headers['idempotency-key'];
    const params = parse(req.method === 'GET' ? url.search.slice(1) : raw) as Json;
    let id: string | undefined;
    const route = `${req.method} ${url.pathname.replace(/(payment_intents|transfers|accounts)\/([^/]+)/, (_, kind, found) => ((id = found), `${kind}/:id`))}`;
    const send = ({ status, body }: Answer, headers = {}) => {
      this.requests.push({ route, params, account, key, status });
      res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
    };
    const error = (e: Refusal) => ({ status: e.status, body: { error: { type: e.type, code: e.code, message: e.message } } });

    if (req.method === 'POST' && raw && !String(req.headers['content-type']).startsWith('application/x-www-form-urlencoded')) {
      this.unaccepted.push(`${route}: not form-encoded`);
    }
    if (req.headers.authorization !== 'Bearer sk_unit_test') this.unaccepted.push(`${route}: wrong key`);
    const unknown = paths(params).filter((p) => !ALLOWED[route]?.some((a) => (a.endsWith('.*') ? p.startsWith(a.slice(0, -1)) : a === p)));
    if (!ALLOWED[route] || unknown.length) {
      this.unaccepted.push(`${route} ${unknown}`);
      return send(error(new Refusal('parameter_unknown', `Received unknown parameter: ${unknown}`)));
    }
    if (key && key.length > 255) this.unaccepted.push(`${route}: idempotency key too long`);

    const trouble = this.trouble.findIndex((t) => t.route === route && (!t.account || t.account === account));
    const status = trouble >= 0 ? this.trouble.splice(trouble, 1)[0].status : null;
    // https://docs.stripe.com/api/idempotent_requests: nothing is saved for a 429 or a concurrent request
    if (status === 429) {
      return send(error(new Refusal('rate_limit', 'Too many requests', 429)), { 'stripe-should-retry': 'false' });
    }
    const slot = key && req.method === 'POST' ? `${account ?? ''} ${key}` : null;
    const fingerprint = `${route} ${id ?? ''} ${raw}`;
    const before = slot ? this.keys.get(slot) : undefined;
    if (before) {
      if (before.fingerprint !== fingerprint) {
        return send(error(new Refusal('idempotency_key_reused', 'Keys for idempotent requests can only be used with the same parameters', 400, 'idempotency_error')));
      }
      if (!before.answer) {
        return send(error(new Refusal('idempotency_key_in_use', 'Another request with this key is in progress', 409)));
      }
      return send(before.answer, { 'Idempotent-Replayed': 'true' });
    }
    const entry: { fingerprint: string; answer?: Answer } = { fingerprint };
    if (slot) this.keys.set(slot, entry);
    // A write takes a moment, so two of them can cross
    if (req.method === 'POST') await new Promise((done) => setTimeout(done, this.writeMs));

    let answer: Answer;
    if (status === 500) {
      // "including 500 errors": saved and replayed like any answer
      answer = { status: 500, body: { error: { type: 'api_error', message: 'Something went wrong' } } };
    } else {
      try {
        answer = { status: 200, body: this.handle(route, id, params, account) };
      } catch (e) {
        if (!(e instanceof Refusal)) throw e;
        answer = error(e);
      }
    }
    entry.answer = answer;
    if (status === 'lost') return void res.destroy();
    send(answer, status === 500 ? { 'stripe-should-retry': 'false' } : {});
  }

  private account(id: string | undefined): Account {
    const found = this.accounts.get(id);
    if (!found) throw new Refusal('account_invalid', `No such account: '${id}'`, 403);
    return found;
  }

  private find(list: Map<string, Json>, id: string): Json {
    const found = list.get(id);
    if (!found) throw new Refusal('resource_missing', `No such object: '${id}'`, 404);
    return found;
  }

  /** Newest first, https://docs.stripe.com/api/pagination */
  private list(all: Json[], limit = '10'): Json {
    const newest = [...all].reverse();
    return { object: 'list', data: newest.slice(0, Number(limit)), has_more: newest.length > Number(limit) };
  }

  private cents(value: string): number {
    if (!/^[1-9]\d*$/.test(value)) throw new Refusal('parameter_invalid_integer', `Invalid positive integer: ${value}`);
    return Number(value);
  }

  private refunded(intentId: string) {
    return this.refunds.filter((r) => r.payment_intent === intentId && r.status !== 'failed').reduce((s, r) => s + r.amount, 0);
  }

  private reversed(transferId: string) {
    return this.reversals.filter((r) => r.transfer === transferId).reduce((s, r) => s + r.amount, 0);
  }

  private handle(route: string, id: string | undefined, p: Json, header: string | undefined): Json {
    switch (route) {
      case 'POST /v1/customers':
        return { id: this.id('cus'), object: 'customer', ...p };
      case 'POST /v1/ephemeral_keys':
        return { id: this.id('ephkey'), object: 'ephemeral_key', secret: this.id('ek_test') };
      case 'POST /v1/payment_intents': {
        const amount = this.cents(p.amount);
        if (amount < 50) throw new Refusal('amount_too_small', 'Amount must be at least $0.50 usd');
        const pid = this.id('pi');
        const pi = { id: pid, object: 'payment_intent', ...p, amount, amount_received: 0, status: 'requires_payment_method', latest_charge: null, client_secret: `${pid}_secret_x` };
        this.intents.set(pid, pi);
        return pi;
      }
      case 'GET /v1/payment_intents/:id':
        return this.find(this.intents, id);
      case 'POST /v1/payment_intents/:id/cancel': {
        const pi = this.find(this.intents, id);
        if (['succeeded', 'canceled', 'processing'].includes(pi.status)) {
          throw new Refusal('payment_intent_unexpected_state', `You cannot cancel this PaymentIntent because it has a status of ${pi.status}.`);
        }
        pi.status = 'canceled';
        return pi;
      }
      case 'POST /v1/refunds': {
        const pi = this.find(this.intents, p.payment_intent);
        const charge = this.charges.get(pi.latest_charge);
        if (!charge) throw new Refusal('charge_not_found', 'This PaymentIntent does not have a successful charge to refund.');
        if (charge.disputed) throw new Refusal('charge_disputed', 'This charge has been disputed and cannot be refunded.');
        const left = pi.amount_received - this.refunded(pi.id);
        if (left <= 0) throw new Refusal('charge_already_refunded', `Charge ${charge.id} has already been refunded.`);
        const refund = { id: this.id('re'), object: 'refund', amount: p.amount ? this.cents(p.amount) : left, payment_intent: pi.id, charge: charge.id, metadata: p.metadata ?? {}, status: 'succeeded' };
        if (refund.amount > left) throw new Refusal('amount_too_large', 'Refund amount is greater than unrefunded amount');
        this.refunds.push(refund);
        return refund;
      }
      case 'GET /v1/refunds':
        return this.list(this.refunds.filter((r) => r.payment_intent === p.payment_intent), p.limit);
      case 'POST /v1/transfers': {
        const to = this.account(p.destination);
        const amount = this.cents(p.amount);
        if (to.refusesTransfers) {
          throw new Refusal('insufficient_capabilities_for_transfer', 'Your destination account needs to have at least one of the following capabilities enabled: transfers');
        }
        // https://docs.stripe.com/connect/separate-charges-and-transfers#transfer-availability
        if (p.source_transaction) {
          const charge = this.find(this.charges, p.source_transaction);
          const used = this.transfers.filter((t) => t.source_transaction === charge.id).reduce((s, t) => s + t.amount - this.reversed(t.id), 0);
          if (used + amount > charge.amount) throw new Refusal('transfer_source_balance_parameters_mismatch', 'Transfers exceed the amount of the source charge');
          to.pending.usd = (to.pending.usd ?? 0) + amount;
        } else {
          if (amount > this.platformAvailable) throw new Refusal('balance_insufficient', 'You have insufficient funds in your Stripe account.');
          to.available.usd = (to.available.usd ?? 0) + amount;
        }
        this.platformAvailable -= amount;
        const transfer = { id: this.id('tr'), object: 'transfer', ...p, amount, metadata: p.metadata ?? {} };
        this.transfers.push(transfer);
        return transfer;
      }
      case 'GET /v1/transfers':
        return this.list(this.transfers.filter((t) => t.transfer_group === p.transfer_group), p.limit);
      case 'POST /v1/transfers/:id/reversals': {
        const transfer = this.transfers.find((t) => t.id === id);
        const left = transfer.amount - this.reversed(id);
        if (left <= 0) throw new Refusal('transfer_already_reversed', 'This transfer has already been fully reversed.');
        const amount = p.amount ? this.cents(p.amount) : left;
        const to = this.account(transfer.destination);
        // https://docs.stripe.com/api/transfer_reversals: only if the destination's balance covers it
        if ((to.available.usd ?? 0) + (to.pending.usd ?? 0) < amount) {
          throw new Refusal('balance_insufficient', 'Insufficient funds in the destination account to reverse this transfer.');
        }
        const fromPending = Math.min(to.pending.usd ?? 0, amount);
        to.pending.usd = (to.pending.usd ?? 0) - fromPending;
        to.available.usd = (to.available.usd ?? 0) - (amount - fromPending);
        this.platformAvailable += amount;
        const reversal = { id: this.id('trr'), object: 'transfer_reversal', transfer: id, amount, metadata: p.metadata ?? {} };
        this.reversals.push(reversal);
        return reversal;
      }
      case 'GET /v1/transfers/:id/reversals':
        return this.list(this.reversals.filter((r) => r.transfer === id), p.limit);
      case 'POST /v1/accounts': {
        const account: Account = { id: this.id('acct'), payouts_enabled: false, details_submitted: false, interval: p.settings?.payouts?.schedule?.interval ?? 'daily', available: {}, pending: {} };
        this.accounts.set(account.id, account);
        return { object: 'account', ...account };
      }
      case 'GET /v1/accounts/:id':
        return { object: 'account', ...this.account(id) };
      case 'POST /v1/accounts/:id': {
        const account = this.account(id);
        account.interval = p.settings?.payouts?.schedule?.interval ?? account.interval;
        return { object: 'account', ...account };
      }
      case 'POST /v1/accounts/:id/login_links':
        if (!this.account(id).details_submitted) {
          throw new Refusal('account_invalid', 'Cannot create a login link for an account that has not completed onboarding.');
        }
        return { object: 'login_link', url: `https://connect.stripe.com/express/${id}` };
      case 'POST /v1/account_links':
        this.account(p.account);
        return { object: 'account_link', url: `https://connect.stripe.com/setup/e/${p.account}` };
      case 'GET /v1/balance': {
        const account = this.account(header);
        const amounts = (of: Record<string, number>) => Object.entries(of).map(([currency, amount]) => ({ currency, amount, source_types: { card: amount } }));
        return { object: 'balance', available: amounts(account.available), pending: amounts(account.pending) };
      }
      case 'POST /v1/payouts': {
        const account = this.account(header);
        const amount = this.cents(p.amount);
        if (account.refusesPayouts) throw new Refusal('payouts_not_allowed', 'Payouts are not enabled for this account.');
        if (amount > (account.available[p.currency] ?? 0)) throw new Refusal('balance_insufficient', 'You have insufficient funds in your Stripe account for this transfer.');
        account.available[p.currency] -= amount;
        const payout = { id: this.id('po'), object: 'payout', amount, currency: p.currency, metadata: p.metadata ?? {}, status: 'pending', account: account.id };
        this.payouts.push(payout);
        return payout;
      }
      case 'GET /v1/payouts':
        return this.list(this.payouts.filter((po) => po.account === this.account(header).id), p.limit);
    }
  }

  // ── What happens at Stripe by itself ─────────────────────────────────

  /** The requester pays in the app's payment sheet */
  pay(intentId: string) {
    const pi = this.find(this.intents, intentId);
    if (pi.status === 'canceled') throw new Error('A canceled PaymentIntent cannot be confirmed');
    const charge = { id: this.id('ch'), object: 'charge', amount: pi.amount, payment_intent: pi.id, disputed: false };
    this.charges.set(charge.id, charge);
    Object.assign(pi, { status: 'succeeded', latest_charge: charge.id, amount_received: pi.amount });
    this.platformAvailable += pi.amount;
    return pi;
  }

  /** Card money reaches a connected account's available balance after a few days */
  settle() {
    for (const a of this.accounts.values()) {
      for (const [currency, amount] of Object.entries(a.pending)) a.available[currency] = (a.available[currency] ?? 0) + amount;
      a.pending = {};
    }
  }

  dispute(intentId: string, status = 'needs_response') {
    const pi = this.find(this.intents, intentId);
    this.charges.get(pi.latest_charge).disputed = true;
    return { id: `dp_${intentId}`, object: 'dispute', payment_intent: intentId, amount: pi.amount, status };
  }

  /** https://docs.stripe.com/refunds#failed-refunds */
  failRefund(intentId: string) {
    const refund = this.refunds.find((r) => r.payment_intent === intentId);
    refund.status = 'failed';
    return refund;
  }

  failPayout(payoutId: string) {
    const payout = this.payouts.find((p) => p.id === payoutId);
    payout.status = 'failed';
    this.accounts.get(payout.account).available[payout.currency] += payout.amount;
    return payout;
  }

  /** A webhook body and its real signature, https://docs.stripe.com/webhooks#verify-events */
  signed(type: string, object: Json, secret: string, account?: string) {
    const payload = JSON.stringify({ id: this.id('evt'), object: 'event', type, account, created: Math.floor(Date.now() / 1000), data: { object } });
    return { payload, signature: Stripe.webhooks.generateTestHeaderString({ payload, secret }) };
  }
}
