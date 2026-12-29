import { NotificationsService } from '../src/notifications/notifications.service';
import { User } from '../src/users/user.entity';
import { Harness, HOUR, stripeError } from './harness';
import { secondServer } from './two-servers';

/** The 1st of the month with a crowd of helpers, and things going wrong along the way. */
let a: Harness;
let b: Harness;
// Stopped at the end: stopping one midway would take the database from the others
const restarted: Harness[] = [];
let ann: User;
const pushes: Array<{ to: string; body: string }> = [];
jest.setTimeout(60000);

beforeAll(async () => {
  a = await Harness.start();
  b = await secondServer(a);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const s of [a, b]) {
    jest.spyOn((s.get(NotificationsService) as any).expo, 'sendPushNotificationsAsync').mockImplementation(async (m: any) => {
      pushes.push(...m);
      return [];
    });
  }
  ann = await a.user('Ann');
});
afterAll(async () => {
  for (const server of restarted) await server.stop();
  await b.stop();
  await a.stop();
});

const sweep = (server: Harness, at: string): Promise<void> => (server.orders as any).monthlyHelperPayouts(new Date(at));
const paidTo = (helper: User) => a.stripe.payouts.filter((p) => p.accountId === helper.stripeAccountId).map((p) => p.amount);

async function crowd(count: number) {
  const balances = [2499, 2500, 2501, 0, 1700, 3400, 100000];
  return Promise.all(
    Array.from({ length: count }, async (_, i) => {
      // Every tenth one never finished Stripe's setup
      const ready = i % 10 !== 9;
      const helper = await a.user(`H${i}`);
      if (!ready) await a.db.getRepository(User).update(helper.id, { stripePayoutsEnabled: false });
      const balance = balances[i % balances.length];
      a.stripe.balances.set(helper.stripeAccountId, balance);
      return { helper, due: ready && balance >= 2500 ? [balance] : [] };
    }),
  );
}

/**
 * Payouts as Stripe treats them: the first answer for a key, good or bad, is given again, and the same
 * key with another amount is refused. `trouble` says what happens to the first try.
 */
function likeStripe(trouble: (account: string, call: number) => 'answer lost' | 'Stripe error' | 'hangs' | undefined) {
  const real = a.stripe.createPayout;
  const first = new Map<string, { cents: number; error?: Error }>();
  let calls = 0;
  return jest.spyOn(a.stripe, 'createPayout').mockImplementation(async (account, cents, key) => {
    const earlier = first.get(key);
    if (earlier) {
      if (earlier.cents !== cents) throw stripeError('StripeIdempotencyError');
      if (earlier.error) throw earlier.error;
      return 'po_again';
    }
    const what = trouble(account, ++calls);
    if (what === 'hangs') return new Promise<string>(() => undefined);
    if (what === 'Stripe error') {
      const error = stripeError('StripeAPIError', 'Something went wrong at Stripe');
      first.set(key, { cents, error });
      throw error;
    }
    first.set(key, { cents });
    const id = await real.call(a.stripe, account, cents, key);
    if (what === 'answer lost') throw stripeError('StripeConnectionError');
    return id;
  });
}

describe('The 1st of the month', () => {
  it('60 helpers, two servers, answers getting lost: everyone due is paid their balance once', async () => {
    const people = await crowd(60);
    const stripe = likeStripe((_, call) => (call % 7 === 0 ? 'answer lost' : undefined));
    await Promise.all([sweep(a, '2031-01-01T00:00:00Z'), sweep(b, '2031-01-01T00:00:00Z')]);
    await sweep(a, '2031-01-01T00:10:00Z');
    await sweep(b, '2031-01-01T23:59:59Z');
    await sweep(a, '2031-01-02T00:00:00Z');
    stripe.mockRestore();
    expect(people.map((p) => paidTo(p.helper))).toEqual(people.map((p) => p.due));
  });

  it('a server that stops halfway, late in the day, is finished by the next one', async () => {
    const people = await crowd(30);
    let stuck = false;
    const stripe = likeStripe((_, call) => (call === 8 ? ((stuck = true), 'hangs') : undefined));
    void sweep(a, '2031-02-01T23:40:00Z'); // never finishes: the server is gone
    while (!stuck) await new Promise((r) => setTimeout(r, 20));
    const next = await secondServer(a);
    await sweep(next, '2031-02-01T23:50:00Z');
    restarted.push(next);
    stripe.mockRestore();
    expect(people.map((p) => paidTo(p.helper))).toEqual(people.map((p) => p.due));
  });

  it('a payout that failed is made by a later try the same day', async () => {
    const helper = await a.user('Ben');
    a.stripe.balances.set(helper.stripeAccountId, 4000);
    let failed = false;
    const stripe = likeStripe((account) =>
      account === helper.stripeAccountId && !failed ? ((failed = true), 'Stripe error') : undefined,
    );
    (a.orders as any).payoutsDoneFor = null;
    await sweep(a, '2031-03-01T00:00:00Z');
    expect(paidTo(helper)).toEqual([]);
    await sweep(a, '2031-03-01T06:00:00Z'); // Stripe is fine again
    stripe.mockRestore();
    expect(paidTo(helper)).toEqual([4000]);
  });

  it('work nobody confirmed is paid once and told once, even when Stripe’s answer gets lost', async () => {
    const jobs = [];
    for (let i = 0; i < 6; i++) {
      const helper = await a.user(`J${i}`);
      await a.http('POST', '/users/push-token', { as: helper, body: { expoPushToken: `ExponentPushToken[${helper.id}]` } });
      const order = await a.acceptedOrder(ann, helper);
      await a.set(order.id, { doneAt: new Date(Date.now() - 73 * HOUR) });
      jobs.push({ helper, order });
    }
    const lost = new Set([jobs[1].order.id, jobs[4].order.id]);
    const real = a.stripe.createTransfer;
    const transfer = jest.spyOn(a.stripe, 'createTransfer').mockImplementation(async (args) => {
      const id = await real.call(a.stripe, args);
      if (lost.delete(args.orderId)) throw stripeError('StripeConnectionError');
      return id;
    });
    await Promise.all([a.orders.payUnansweredOrders(), b.orders.payUnansweredOrders()]);
    await Promise.all([a.orders.payUnansweredOrders(), b.orders.payUnansweredOrders()]);
    transfer.mockRestore();
    const told = (helper: User) =>
      pushes.filter((p) => p.to === `ExponentPushToken[${helper.id}]` && p.body.includes('completed automatically')).length;
    for (let i = 0; i < 50 && jobs.some((j) => !told(j.helper)); i++) await new Promise((r) => setTimeout(r, 100));
    expect(jobs.map((j) => [a.transfersFor(j.order).length, told(j.helper)])).toEqual(jobs.map(() => [1, 1]));
  });

  it('a returned payout that Stripe reports twice is told to the helper once', async () => {
    const helper = await a.user('Cleo');
    const event = () =>
      a.http('POST', '/payments/webhook', {
        body: { id: `evt_${helper.id}`, type: 'payout.failed', account: helper.stripeAccountId, data: { object: { id: `po_${helper.id}`, amount: 3400 } } },
      });
    await event();
    await event();
    expect(a.mails.filter((m) => m.to === helper.email)).toHaveLength(1);
  });
});
