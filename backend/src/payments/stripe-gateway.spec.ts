import { createServer, IncomingHttpHeaders, Server } from 'http';
import { AddressInfo } from 'net';
import Stripe from 'stripe';
import { StripeGateway } from './stripe-gateway';

/**
 * The real gateway against a local server that records what it is asked, since
 * the fake gateway used everywhere else can't notice a wrong amount, a missing
 * idempotency key or a payout from the wrong account.
 */
type Call = { method: string; path: string; body: Record<string, string>; headers: IncomingHttpHeaders };

const WEBHOOK_SECRET = 'whsec_unit_test';
let server: Server;
let calls: Call[];
let reply: (call: Call) => { status?: number; json: object };
let gateway: StripeGateway;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const call: Call = {
        method: req.method,
        path: req.url.split('?')[0],
        body: Object.fromEntries(new URLSearchParams(raw)),
        headers: req.headers,
      };
      calls.push(call);
      const { status = 200, json } = reply(call);
      res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(json));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  gateway = new StripeGateway('sk_unit_test', WEBHOOK_SECRET);
  (gateway as any).stripe = new Stripe('sk_unit_test', {
    host: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    protocol: 'http',
    maxNetworkRetries: 0,
  });
});
afterAll(() => new Promise((done) => server.close(done)));
beforeEach(() => {
  calls = [];
  reply = () => ({ json: { id: 'obj_1' } });
});

describe('Requests sent to Stripe', () => {
  it('charges the reward in dollars and ties it to the order', async () => {
    reply = () => ({ json: { id: 'pi_1', client_secret: 'pi_1_secret' } });
    const pi = await gateway.createPaymentIntent({
      amountCents: 1999,
      customerId: 'cus_1',
      orderId: 'o1',
      requesterId: 'u1',
    });
    expect(pi).toEqual({ id: 'pi_1', clientSecret: 'pi_1_secret' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1/payment_intents' });
    expect(calls[0].body).toMatchObject({
      amount: '1999',
      currency: 'usd',
      customer: 'cus_1',
      transfer_group: 'order_o1',
      'metadata[orderId]': 'o1',
    });
    expect(calls[0].headers['idempotency-key']).toBe('pi-o1');
  });

  it('knows a payment that went back to the card in full from one that did not', async () => {
    const refund = (amount: number, status = 'succeeded') => ({ amount, status });
    const cases: Array<[number, object[], boolean]> = [
      [2000, [refund(2000)], true],
      [2000, [refund(2000, 'pending')], true],
      [2000, [refund(500), refund(1500)], true],
      [2000, [refund(500)], false],
      [2000, [], false],
      // The card did not take it, then the team tried again
      [2000, [refund(2000, 'failed')], false],
      [2000, [refund(2000), refund(2000, 'failed')], true],
      // Never paid
      [0, [], false],
    ];
    for (const [amount_received, data, back] of cases) {
      reply = ({ path }) => ({ json: path === '/v1/refunds' ? { data } : { id: 'pi_1', amount_received } });
      expect(await gateway.isRefunded('pi_1')).toBe(back);
    }
    expect(calls.slice(0, 2).map((c) => `${c.method} ${c.path}`).sort()).toEqual(['GET /v1/payment_intents/pi_1', 'GET /v1/refunds']);
  });

  it('pays the helper out of the charge of that order', async () => {
    const args = { amountCents: 1700, destinationAccountId: 'acct_1', sourceChargeId: 'ch_1', orderId: 'o1' };
    await gateway.createTransfer(args);
    expect(calls[0].path).toBe('/v1/transfers');
    expect(calls[0].body).toMatchObject({
      amount: '1700',
      currency: 'usd',
      destination: 'acct_1',
      source_transaction: 'ch_1',
    });
    expect(calls[0].headers['stripe-account']).toBeUndefined();
  });

  it('asks with another key for a new customer, since Stripe repeats its answer about the one that is gone', async () => {
    const args = { amountCents: 2000, customerId: 'cus_2', orderId: 'o1', requesterId: 'u1' };
    await gateway.createPaymentIntent({ ...args, isNewCustomer: true });
    await gateway.createPaymentIntent({ ...args, insteadOf: 'pi_1' });
    await gateway.createPaymentIntent({ ...args, insteadOf: 'pi_1', isNewCustomer: true });
    expect(calls.map((c) => c.headers['idempotency-key'])).toEqual(['pi-o1-cus_2', 'pi-o1-pi_1', 'pi-o1-pi_1-cus_2']);
  });

  it('reuses the transfer key on a retry and changes it for each reversal it makes up for', async () => {
    const args = { amountCents: 1700, destinationAccountId: 'acct_1', sourceChargeId: null, orderId: 'o1' };
    await gateway.createTransfer(args);
    await gateway.createTransfer(args);
    await gateway.createTransfer({ ...args, afterReversalId: 'trr_1' });
    expect(calls.map((c) => c.headers['idempotency-key'])).toEqual(['payout-o1-acct_1', 'payout-o1-acct_1', 'payout-o1-acct_1-trr_1']);
    expect(calls[0].body).not.toHaveProperty('source_transaction');
  });

  it('refunds the whole payment, with a key per order', async () => {
    await gateway.refundPaymentIntent('pi_1', 'o1');
    expect(calls[0].path).toBe('/v1/refunds');
    expect(calls[0].body.payment_intent).toBe('pi_1');
    expect(calls[0].body).not.toHaveProperty('amount');
    expect(calls[0].headers['idempotency-key']).toBe('refund-o1');
  });

  it('finds what an earlier try has done, but not what failed or the team did by hand', async () => {
    reply = () => ({ json: { data: [{ id: 're_1', status: 'failed' }, { id: 're_2', status: 'succeeded' }] } });
    expect(await gateway.findRefund('pi_1')).toBe('re_2');
    reply = () => ({ json: { data: [{ id: 'trr_1', metadata: {} }, { id: 'trr_2', metadata: { reason: 'chargeback' } }] } });
    expect(await gateway.findReversal('tr_1')).toBe('trr_2');
    expect(calls.map((c) => c.path)).toEqual(['/v1/refunds', '/v1/transfers/tr_1/reversals']);
  });

  it('reverses the whole transfer, with a key per transfer', async () => {
    await gateway.reverseTransfer('tr_1', 'o1');
    expect(calls[0].path).toBe('/v1/transfers/tr_1/reversals');
    expect(calls[0].body).not.toHaveProperty('amount');
    expect(calls[0].headers['idempotency-key']).toBe('reversal-tr_1');
  });

  it("reads and pays out the helper's own balance, never PinGig's", async () => {
    reply = ({ path }) => ({
      json:
        path === '/v1/balance'
          ? {
              available: [
                { currency: 'usd', amount: 3000 },
                { currency: 'eur', amount: 9900 },
              ],
              pending: [{ currency: 'usd', amount: 5000 }],
            }
          : { id: 'po_1' },
    });
    expect(await gateway.getAvailableBalanceCents('acct_1')).toBe(3000);
    await gateway.createPayout('acct_1', 3000, 'monthly-acct_1-2027-01');
    expect(calls.map((c) => [c.path, c.headers['stripe-account']])).toEqual([
      ['/v1/balance', 'acct_1'],
      ['/v1/payouts', 'acct_1'],
    ]);
    expect(calls[1].body).toMatchObject({ amount: '3000', currency: 'usd' });
    expect(calls[1].headers['idempotency-key']).toBe('monthly-acct_1-2027-01');
  });

  it('opens helper accounts with manual payouts', async () => {
    await gateway.createExpressAccount('h@example.com', 'u1');
    expect(calls[0].path).toBe('/v1/accounts');
    expect(calls[0].body).toMatchObject({
      type: 'express',
      'settings[payouts][schedule][interval]': 'manual',
      'capabilities[transfers][requested]': 'true',
    });
  });

  it('reads the charge id whether or not Stripe expands it', async () => {
    const pi = { id: 'pi_1', client_secret: 's', status: 'succeeded' };
    for (const [charge, expected] of [['ch_1', 'ch_1'], [{ id: 'ch_2' }, 'ch_2'], [null, null]]) {
      reply = () => ({ json: { ...pi, latest_charge: charge } });
      expect(await gateway.getLatestChargeId('pi_1')).toBe(expected);
    }
  });

  it('reports a refusal with the error type the chargeback code looks for', async () => {
    reply = () => ({
      status: 400,
      json: { error: { type: 'invalid_request_error', message: 'Insufficient funds' } },
    });
    await expect(gateway.reverseTransfer('tr_1', 'o1')).rejects.toMatchObject({
      type: 'StripeInvalidRequestError',
    });
  });
});

describe('Webhook signatures', () => {
  const payload = JSON.stringify({ id: 'evt_1', object: 'event', type: 'payment_intent.succeeded' });
  const sign = (options: { payload?: string; secret?: string; timestamp?: number } = {}) =>
    Stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET, ...options });

  it('accepts an event Stripe signed', () => {
    expect(gateway.constructWebhookEvent(Buffer.from(payload), sign()).type).toBe('payment_intent.succeeded');
  });

  it('accepts the second webhook, about helpers’ own accounts, once its secret is set', () => {
    const header = sign({ secret: 'whsec_connect' });
    expect(() => gateway.constructWebhookEvent(Buffer.from(payload), header)).toThrow();
    const both = new StripeGateway('sk_test_x', 'whsec_x', 'whsec_connect');
    expect(both.constructWebhookEvent(Buffer.from(payload), header).type).toBe('payment_intent.succeeded');
    expect(() => both.constructWebhookEvent(Buffer.from(payload), sign({ secret: 'whsec_other' }))).toThrow();
  });

  it.each([
    ['no signature', undefined],
    ['a signature made with another secret', () => sign({ secret: 'whsec_other' })],
    ['a signature for a different body', () => sign({ payload: `${payload} ` })],
    ['a replay from an hour ago', () => sign({ timestamp: Math.floor(Date.now() / 1000) - 3600 })],
  ])('refuses %s', (_, header) => {
    expect(() => gateway.constructWebhookEvent(Buffer.from(payload), header?.())).toThrow();
  });
});

// A canceled payout's money went back to the balance: nothing was sent
it('does not count a canceled payout as sent', async () => {
  reply = () => ({ json: { object: 'list', data: [{ id: 'po_1', amount: 3000, status: 'canceled', metadata: { key: 'monthly-acct_1-2027-01' } }] } });
  await expect(gateway.findPayoutCents('acct_1', 'monthly-acct_1-2027-01')).resolves.toBeNull();
});
