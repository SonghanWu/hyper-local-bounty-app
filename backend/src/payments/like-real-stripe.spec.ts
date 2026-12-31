import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import Stripe from 'stripe';
import { StripeGateway } from './stripe-gateway';

/**
 * The real gateway against a stand-in that treats idempotency keys as
 * https://docs.stripe.com/api/idempotent_requests says: the first answer to a
 * key, a failure too, is repeated for 24 hours, and the same key with other
 * parameters is an error.
 */
let server: Server;
let gateway: StripeGateway;
/** Connected accounts that can receive transfers right now */
const able = new Set<string>();
const saved = new Map<string, { params: string; status: number; json: object }>();

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const send = (status: number, json: object, headers = {}) =>
        res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(json));
      const key = req.headers['idempotency-key'] as string;
      const before = saved.get(key);
      if (before) {
        if (before.params === raw) return send(before.status, before.json, { 'Idempotent-Replayed': 'true' });
        return send(400, { error: { type: 'idempotency_error', message: 'Keys can only be reused with the same parameters' } });
      }
      const ok = able.has(new URLSearchParams(raw).get('destination'));
      const answer = ok
        ? { params: raw, status: 200, json: { id: 'tr_1', object: 'transfer' } }
        : {
            params: raw,
            status: 400,
            json: {
              error: {
                type: 'invalid_request_error',
                code: 'insufficient_capabilities_for_transfer',
                message: 'Your destination account needs to have the transfers capability enabled',
              },
            },
          };
      saved.set(key, answer);
      send(answer.status, answer.json);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  gateway = new StripeGateway('sk_unit_test', 'whsec_unit_test');
  (gateway as any).stripe = new Stripe('sk_unit_test', {
    host: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    protocol: 'http',
    maxNetworkRetries: 0,
  });
});
afterAll(() => new Promise((done) => server.close(done)));

const pay = (orderId: string, destinationAccountId: string) =>
  gateway.createTransfer({ amountCents: 1700, destinationAccountId, sourceChargeId: 'ch_1', orderId });

describe('A transfer that Stripe refused once', () => {
  it('goes through when tried again after the helper’s account is put right', async () => {
    await expect(pay('o1', 'acct_late')).rejects.toMatchObject({ type: 'StripeInvalidRequestError' });
    able.add('acct_late');

    await expect(pay('o1', 'acct_late')).resolves.toBe('tr_1');
  });

  it('is made once when the same try is repeated after it worked', async () => {
    able.add('acct_fine');
    const before = saved.size;
    await pay('o3', 'acct_fine');
    await pay('o3', 'acct_fine');
    expect(saved.size).toBe(before + 1);
  });

  it('is refused again, not tried forever, while the reason is still there', async () => {
    const before = saved.size;
    for (let i = 0; i < 3; i++) await expect(pay('o4', 'acct_broken')).rejects.toMatchObject({ type: 'StripeInvalidRequestError' });
    expect(saved.size).toBeLessThanOrEqual(before + 3);
  });

  it('does not stop another helper from being paid for the same gig', async () => {
    await expect(pay('o2', 'acct_broken')).rejects.toMatchObject({ type: 'StripeInvalidRequestError' });
    able.add('acct_other');

    await expect(pay('o2', 'acct_other')).resolves.toBe('tr_1');
  });
});
