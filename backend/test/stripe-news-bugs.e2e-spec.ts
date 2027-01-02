import { OrderPaymentStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';
import { LIMITS } from '../src/orders/fair-use';

// One person takes and cancels more here than anyone may (fair-use.e2e-spec.ts has the limits)
Object.assign(LIMITS, { gigsToDo: 1000, paidCancels: 1000 });

/** Stripe's news arriving late, twice or out of order: what stripe-news.e2e-spec.ts found. */
let h: Harness;
let ann: User;
let ben: User;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());
beforeEach(async () => {
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
  h.mails.length = 0;
});

type Paid = { id: string; paymentIntentId: string };
const seconds = () => Date.now() / 1000;
/** `at`: when it happened at Stripe, for news that comes late. */
const refunded = (order: Paid, at = seconds()) =>
  h.webhook('charge.refunded', { payment_intent: order.paymentIntentId, refunded: true }, at);
const refundFailed = (order: Paid, at = seconds()) =>
  h.webhook('refund.failed', { id: `re_first_${order.id}`, payment_intent: order.paymentIntentId, status: 'failed' }, at);
const dispute = (order: Paid, type: 'created' | 'closed', n: number, status: string) =>
  h.webhook(`charge.dispute.${type}`, { id: `dp_${n}_${order.id}`, payment_intent: order.paymentIntentId, status });
/** What the helper has of this gig's money, in cents. */
const holds = (order: { id: string }) =>
  h.stripe.transfers.filter((t) => t.orderId === order.id).reduce((sum, t) => sum + t.amount, 0) -
  h.stripe.reversals.filter((r) => r.orderId === order.id).length * 1700;

it('an old "refunded" arriving after "the refund failed" does not show the money as back', async () => {
  const order = await h.paidOrder(ann);
  await h.orders.cancelOrder(order.id, ann.id);
  // Stripe sent "refunded" first, but it gets through last
  const before = seconds() - 60;
  expect(await refundFailed(order)).toBe(200);
  expect(await refunded(order, before)).toBe(200);

  expect((await h.order(order.id)).refundFailedAt).not.toBeNull();
});

it('an old "refund failed" delivered again after the team’s second refund arrived changes nothing', async () => {
  const order = await h.paidOrder(ann);
  await h.orders.cancelOrder(order.id, ann.id);
  await refunded(order);
  const failedAt = seconds() - 60;
  await refundFailed(order, failedAt);
  // The team refunds another way in the dashboard, and that one arrives
  await refunded(order);
  expect((await h.order(order.id)).refundFailedAt).toBeNull();

  expect(await refundFailed(order, failedAt)).toBe(200);

  expect((await h.order(order.id)).refundFailedAt).toBeNull();
});

it('a second refund that fails is taken off once, also if Stripe had left it out by then', async () => {
  const order = await h.paidOrder(ann);
  const back = jest.spyOn(h.stripe, 'getRefundedCents');
  const part = (refundId: string, soFar: number) =>
    h.webhook('charge.refunded', { payment_intent: order.paymentIntentId, refunded: false, amount_refunded: soFar, id: `ch_${refundId}` });
  const fails = (id: string, amount: number) =>
    h.webhook('refund.failed', { id, payment_intent: order.paymentIntentId, status: 'failed', amount });
  const shown = async () => (await h.order(order.id)).refundedCents;
  try {
    back.mockResolvedValue(900);
    await part('a', 900);
    back.mockResolvedValue(700);
    await fails('re_a', 200);
    expect(await shown()).toBe(700);
    // $3 more are sent back and fail, but the news that they were sent comes late
    await part('b', 1000);
    expect(await shown()).toBe(700);
    await fails('re_b', 300);

    expect(await shown()).toBe(700);
  } finally {
    back.mockRestore();
  }
});

it('an old "payouts off" arriving after "payouts on" does not leave a helper out of payday', async () => {
  const before = seconds() - 60;
  h.stripe.balances.set(ben.stripeAccountId!, 5000);
  await h.webhook('account.updated', { id: ben.stripeAccountId, payouts_enabled: true });
  await h.webhook('account.updated', { id: ben.stripeAccountId, payouts_enabled: false }, before);

  await h.payments.payOutHelpers(new Date('2027-03-01T00:00:00Z'));

  expect(h.stripe.payouts.filter((p) => p.accountId === ben.stripeAccountId)).toHaveLength(1);
});

it('an inquiry the team answered with a refund does not pay the helper again when it closes', async () => {
  const order = await h.completedOrder(ann, ben);
  await dispute(order, 'created', 1, 'warning_needs_response');
  expect(holds(order)).toBe(0);
  await refunded(order);

  await dispute(order, 'closed', 1, 'warning_closed');

  // The requester has the $20 back, so another $17 would be PinGig's own
  expect(holds(order)).toBe(0);
});

it('the loss of a second dispute on one payment is accepted and reaches the team', async () => {
  const order = await h.acceptedOrder(ann, ben);
  await dispute(order, 'created', 1, 'needs_response');
  await dispute(order, 'created', 2, 'needs_response');
  await dispute(order, 'closed', 1, 'won');

  expect(await dispute(order, 'closed', 2, 'lost')).toBe(200);
  expect(h.teamMails('chargeback lost')).toHaveLength(1);
});

it('winning one of two disputes leaves the money on hold while the other is open', async () => {
  const order = await h.acceptedOrder(ann, ben);
  await dispute(order, 'created', 1, 'needs_response');
  await dispute(order, 'created', 2, 'needs_response');
  await dispute(order, 'closed', 1, 'won');

  await expect(h.orders.completeOrder(order.id, ann.id)).rejects.toThrow('on hold');
});

it('a dispute lost before we heard of the payment does not leave the money showing as held', async () => {
  const { id } = await h.orders.createOrder(ann.id, {
    title: 'Carry boxes',
    rewardAmount: 20,
    latitude: 40.8,
    longitude: -73.9,
  });
  await h.payments.preparePayment(await h.order(id), ann);
  const order = await h.order(id);
  // "Paid" is still waiting to be sent again; the dispute gets through first
  await dispute(order, 'created', 1, 'needs_response');
  await dispute(order, 'closed', 1, 'lost');

  await h.webhook('payment_intent.succeeded', { id: order.paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } });

  expect((await h.order(id)).paymentStatus).not.toBe(OrderPaymentStatus.PAID);
});

it('losing one of two disputes, then winning the other, pays nobody twice', async () => {
  const order = await h.completedOrder(ann, ben);
  await dispute(order, 'created', 1, 'needs_response');
  await dispute(order, 'created', 2, 'needs_response');
  await dispute(order, 'closed', 1, 'lost');
  await dispute(order, 'closed', 2, 'won');

  expect(holds(order)).toBe(0);
  expect(h.teamMails('chargeback won')).toHaveLength(1);
});

it('a dispute heard of before the payment does not send people nearby to a gig that was taken down', async () => {
  const { id } = await h.orders.createOrder(ann.id, { title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
  await h.payments.preparePayment(await h.order(id), ann);
  const order = await h.order(id);
  await dispute(order, 'created', 1, 'needs_response');
  const announce = jest.spyOn(h.payments, 'onOrderPaid' as any);

  await h.webhook('payment_intent.succeeded', { id: order.paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } });

  expect(announce).not.toHaveBeenCalled();
  announce.mockRestore();
});
