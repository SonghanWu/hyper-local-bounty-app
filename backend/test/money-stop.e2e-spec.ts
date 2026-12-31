/** A server that is stopping, news about money, and answers from Stripe that come back late. */
import { NotificationsService } from '../src/notifications/notifications.service';
import { LocationGateway } from '../src/location/location.gateway';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';
import { secondServer } from './two-servers';

let h: Harness;
let orders: any;
beforeAll(async () => {
  h = await Harness.start();
  orders = h.orders;
});
afterAll(() => h.stop());
afterEach(() => {
  jest.restoreAllMocks();
  orders.isStopping = false;
});

const row = (u: User) => h.db.getRepository(User).findOneByOrFail({ id: u.id });
const later = () => new Promise((resolve) => setTimeout(resolve, 300));
/** A call that waits until the test lets it go on. */
function held<T>() {
  let release: (value: T) => void;
  let reached: () => void;
  const started = new Promise<void>((resolve) => (reached = resolve));
  const answer = new Promise<T>((resolve) => (release = resolve));
  return { started, release: (value: T) => release(value), call: () => (reached(), answer) };
}

describe('A deploy during the deadline sweeps', () => {
  const sweeps = [
    { name: 'unanswered work', run: 'payUnansweredOrders', column: 'doneAt', hours: 73, done: 'transfersFor' },
    { name: 'unanswered cancellations', run: 'expireCancelRequests', column: 'cancelRequestedAt', hours: 49, done: 'refundsFor' },
  ] as const;

  it.each(sweeps)('$name: the gig in hand is finished, the next one is left for the next server', async (sweep) => {
    const due = [];
    for (let i = 0; i < 2; i++) {
      const order = await h.acceptedOrder(await h.user('Rita', false), await h.user('Hal'));
      // The first one is the oldest
      await h.set(order.id, { [sweep.column]: new Date(Date.now() - (sweep.hours + 2 - i) * HOUR) });
      due.push(order);
    }
    const [first, second] = due;
    const method = sweep.done === 'transfersFor' ? 'createTransfer' : 'refundPaymentIntent';
    const real = (h.stripe as any)[method].bind(h.stripe);
    let stopped: Promise<void>;
    jest.spyOn(h.stripe, method).mockImplementation(async (...args: any[]) => {
      stopped ??= orders.onModuleDestroy();
      return real(...args);
    });
    await orders[sweep.run]();
    await stopped;
    expect(h[sweep.done](first)).toHaveLength(1);
    expect(h[sweep.done](second)).toHaveLength(0);
    expect((await h.order(second.id)).status).toBe('ACCEPTED');

    const next = await secondServer(h);
    try {
      const told = jest.spyOn(next.get(LocationGateway), 'sendOrderAcceptedNotification');
      await (next.orders as any)[sweep.run]();
      await (next.orders as any)[sweep.run]();
      expect(h[sweep.done](second)).toHaveLength(1);
      expect(h[sweep.done](first)).toHaveLength(1);
      expect(told.mock.calls.filter(([, p]) => p.orderId === second.id)).toHaveLength(2);
      expect(told.mock.calls.filter(([, p]) => p.orderId === first.id)).toHaveLength(0);
    } finally {
      await next.stop();
    }
  });

  it('does not leave before the pushes of the sweep are out', async () => {
    const order = await h.acceptedOrder(await h.user('Rita', false), await h.user('Hal'));
    await h.set(order.id, { doneAt: new Date(Date.now() - 73 * HOUR) });
    const push = held<void>();
    jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(push.call);
    await orders.payUnansweredOrders();
    let left = false;
    const leaving = orders.onModuleDestroy().then(() => (left = true));
    await later();
    expect(left).toBe(false);
    push.release();
    await leaving;
  });
});

describe('A chargeback lost after the helper was paid', () => {
  it.each(['the helper keeps the money', 'the share was taken back'])('%s: the requester’s open Wallet hears of it, once', async (how) => {
    const [requester, helper] = [await h.user('Rita', false), await h.user('Hal')];
    const order = await h.completedOrder(requester, helper, 40);
    // Paid out to their bank already, so nothing can be taken back
    if (how === 'the helper keeps the money') h.stripe.balances.set(helper.stripeAccountId, 0);
    const dispute = { id: `dp_${order.id}`, payment_intent: order.paymentIntentId, amount: 4000 };
    expect(await h.webhook('charge.dispute.created', { ...dispute, status: 'needs_response' })).toBeLessThan(300);
    const told = jest.spyOn(h.get(LocationGateway), 'sendOrderAcceptedNotification');
    await h.webhook('charge.dispute.closed', { ...dispute, status: 'lost' });
    await h.webhook('charge.dispute.closed', { ...dispute, status: 'lost' });
    const news = told.mock.calls.filter(([to]) => to === requester.id);
    expect(news).toHaveLength(1);
    expect(news[0][1]).toMatchObject({ orderId: order.id, status: 'REFUNDED' });
    expect(news[0][1].message).toContain('returned your payment');
  });
});

describe('An answer from Stripe that comes back late', () => {
  it.each(['status', 'accept'])('%s: says nothing about the account the helper has by now', async (how) => {
    const helper = await h.user('Hal');
    await h.db.query(`UPDATE users SET "stripePayoutsEnabled" = false WHERE id = $1`, [helper.id]);
    const stripe = held<{ payoutsEnabled: boolean; detailsSubmitted: boolean }>();
    jest.spyOn(h.stripe, 'getAccountStatus').mockImplementation(stripe.call);
    const asking =
      how === 'status' ? h.payments.refreshPayoutStatus(await row(helper)) : h.payments.refreshPayoutsEnabled(helper.id);
    await stripe.started;
    await h.db.query(`UPDATE users SET "stripeAccountId" = $2 WHERE id = $1`, [helper.id, `acct_new_${helper.id}`]);
    stripe.release({ payoutsEnabled: true, detailsSubmitted: true });
    await asking;
    expect((await row(helper)).stripePayoutsEnabled).toBe(false);
  });

  it('a gig cancelled while its payment was being made is not offered for payment', async () => {
    const requester = await h.user('Rita', false);
    const { id } = await h.orders.createOrder(requester.id, { title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
    const real = h.stripe.createPaymentIntent.bind(h.stripe);
    let made: string;
    jest.spyOn(h.stripe, 'createPaymentIntent').mockImplementation(async (args: any) => {
      const intent = await real(args);
      made = intent.id;
      // Also by the time both of two taps are answered
      if ((await h.order(id)).status !== 'CANCELLED') await h.orders.cancelOrder(id, requester.id).catch(() => undefined);
      return intent;
    });
    const unpaid = await h.order(id);
    for (const answer of await Promise.allSettled([1, 2].map(() => h.payments.preparePayment(unpaid, requester)))) {
      expect((answer as PromiseRejectedResult).reason?.message).toMatch(/or was cancelled/);
    }
    expect(h.stripe.paymentIntents.get(made).status).toBe('canceled');
  });
});
