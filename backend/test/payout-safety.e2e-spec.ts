import { NotificationsService } from '../src/notifications/notifications.service';
import { OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { FakeStripeGateway } from '../src/payments/stripe-gateway';
import { User } from '../src/users/user.entity';
import { Harness, stripeError } from './harness';

const realStripe = FakeStripeGateway.prototype;

let h: Harness;
let requester: User;
let helper: User;
let pushes: string[];

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async (to) => {
    pushes.push(to);
  });
  // Like Stripe, unlike the stand-in: a reversal leaves the helper's balance
  jest.spyOn(h.stripe, 'reverseTransfer').mockImplementation(async (transferId, orderId) => {
    const before = h.stripe.reversals.length;
    const id = await realStripe.reverseTransfer.call(h.stripe, transferId, orderId);
    if (h.stripe.reversals.length > before) {
      const t = h.stripe.transfers.find((x) => x.id === transferId);
      h.stripe.balances.set(t.destination, h.stripe.balances.get(t.destination) - t.amount);
    }
    return id;
  });
});
afterAll(() => h.stop());
beforeEach(async () => {
  requester = await h.user('Ann', false);
  helper = await h.user('Ben');
  h.mails.length = 0;
  pushes = [];
});

const bank = (order: { paymentIntentId: string }, type: string, extra = {}) =>
  h.webhook(type, { id: `dp_${order.paymentIntentId}`, payment_intent: order.paymentIntentId, ...extra });
const sweep = (date: string) => (h.orders as any).monthlyHelperPayouts(new Date(date));
const payoutsTo = (user: User) =>
  h.stripe.payouts.filter((p) => p.accountId === user.stripeAccountId).map((p) => p.amount);
const reversalsFor = (order: { id: string }) => h.stripe.reversals.filter((r) => r.orderId === order.id);

/** Stripe paid the helper, but its answer never reached us, so the gig still looks unpaid. */
const answerLost = async () => {
  const order = await h.acceptedOrder(requester, helper);
  jest.spyOn(h.stripe, 'createTransfer').mockImplementationOnce(async (args) => {
    await realStripe.createTransfer.call(h.stripe, args);
    throw stripeError('StripeConnectionError', 'socket hang up');
  });
  await expect(h.orders.completeOrder(order.id, requester.id)).rejects.toThrow('socket hang up');
  return order;
};

describe('A confirmation whose answer was lost', () => {
  it('a chargeback afterwards takes the helper’s share back before it is paid out', async () => {
    const order = await answerLost();
    expect(await bank(order, 'charge.dispute.created')).toBe(200);
    expect(reversalsFor(order)).toHaveLength(1);
  });

  it('the helper then withdraws and the requester cancels: the money goes one way only', async () => {
    const order = await answerLost();
    await h.orders.cancelOrder(order.id, helper.id).catch(() => undefined);
    await h.orders.cancelOrder(order.id, requester.id).catch(() => undefined);
    expect(h.transfersFor(order).length + h.refundsFor(order).length).toBe(1);
  });

  it('the helper then withdraws: the next helper is not told they were paid with nothing', async () => {
    const order = await answerLost();
    const next = await h.user('Cat');
    const finished = await h.orders
      .cancelOrder(order.id, helper.id)
      .then(() => h.orders.acceptOrder(order.id, next.id))
      .then(() => h.orders.completeOrder(order.id, requester.id))
      .then(() => true, () => false);
    const paidNext = h.transfersFor(order).some((t) => t.destination === next.stripeAccountId);
    expect({ finished, paidNext }).not.toEqual({ finished: true, paidNext: false });
  });
});

describe('Between earning and the 1st', () => {
  it('a chargeback keeps the money back, and a win pays it the month after', async () => {
    const order = await h.completedOrder(requester, helper, 40);
    await bank(order, 'charge.dispute.created');
    await sweep('2028-01-01T00:00:00Z');
    expect(payoutsTo(helper)).toEqual([]);

    await bank(order, 'charge.dispute.closed', { status: 'won' });
    await sweep('2028-02-01T00:00:00Z');
    expect(payoutsTo(helper)).toEqual([3400]);
  });

  it('a restricted account is left alone, and paid once Stripe lifts it', async () => {
    await h.completedOrder(requester, helper, 40);
    const update = (on: boolean) => h.webhook('account.updated', { id: helper.stripeAccountId, payouts_enabled: on });
    await update(false);
    await sweep('2028-03-01T00:00:00Z');
    expect(payoutsTo(helper)).toEqual([]);
    await update(true);
    await sweep('2028-04-01T00:00:00Z');
    expect(payoutsTo(helper)).toEqual([3400]);
  });

  it('a helper who deleted their account is still paid after a chargeback we won', async () => {
    const order = await h.completedOrder(requester, helper);
    await bank(order, 'charge.dispute.created');
    expect((await h.http('DELETE', '/users/me', { as: helper })).status).toBe(200);
    await bank(order, 'charge.dispute.closed', { status: 'won' });
    await sweep('2028-05-01T00:00:00Z');
    expect(payoutsTo(helper)).toEqual([1700]);
  });

  it('more earnings on the 1st and a restarted server do not raise a false alarm', async () => {
    // Like Stripe: a reused idempotency key with another amount is an error
    const sent = new Map<string, number>();
    const payout = jest.spyOn(h.stripe, 'createPayout').mockImplementation(async (account, cents, key) => {
      if (sent.has(key) && sent.get(key) !== cents) throw stripeError('StripeIdempotencyError');
      sent.set(key, cents);
      return realStripe.createPayout.call(h.stripe, account, cents, key);
    });
    await h.completedOrder(requester, helper, 40);
    await sweep('2028-06-01T00:00:00Z');
    await h.completedOrder(requester, helper, 50);
    (h.orders as any).payoutsDoneFor = null; // a deploy, or the second server
    await sweep('2028-06-01T00:10:00Z');
    payout.mockRestore();

    expect(payoutsTo(helper)[0]).toBe(3400);
    expect(h.teamMails('Monthly payouts had errors')).toEqual([]);
  });
});

describe('What the bank does to a gig', () => {
  it('the requester hears that their open gig was taken down', async () => {
    const order = await h.paidOrder(requester);
    await bank(order, 'charge.dispute.created');
    await new Promise((r) => setTimeout(r, 150));
    expect((await h.order(order.id)).status).toBe(OrderStatus.CANCELLED);
    const told = pushes.filter((to) => to === requester.id).length + h.mails.filter((m) => m.to === requester.email).length;
    expect(told).toBeGreaterThan(0);
  });

  it('a chargeback on an already refunded gig does not tell the team a helper was paid', async () => {
    const order = await h.paidOrder(requester);
    await h.orders.cancelOrder(order.id, requester.id);
    await bank(order, 'charge.dispute.created');
    expect((await h.order(order.id)).paymentStatus).toBe(OrderPaymentStatus.REFUNDED);
    const [mail] = h.teamMails('chargeback opened');
    expect(mail.text).not.toContain("helper's money");
  });
});
