import { OrderPaymentStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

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
const refunded = (order: Paid) => h.webhook('charge.refunded', { payment_intent: order.paymentIntentId, refunded: true });
const refundFailed = (order: Paid) =>
  h.webhook('refund.failed', { id: `re_first_${order.id}`, payment_intent: order.paymentIntentId, status: 'failed' });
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
  expect(await refundFailed(order)).toBe(200);
  expect(await refunded(order)).toBe(200);

  expect((await h.order(order.id)).refundFailedAt).not.toBeNull();
});

it('an old "refund failed" delivered again after the team’s second refund arrived changes nothing', async () => {
  const order = await h.paidOrder(ann);
  await h.orders.cancelOrder(order.id, ann.id);
  await refunded(order);
  await refundFailed(order);
  // The team refunds another way in the dashboard, and that one arrives
  await refunded(order);
  expect((await h.order(order.id)).refundFailedAt).toBeNull();

  expect(await refundFailed(order)).toBe(200);

  expect((await h.order(order.id)).refundFailedAt).toBeNull();
});

it('an old "payouts off" arriving after "payouts on" does not leave a helper out of payday', async () => {
  h.stripe.accounts.set(ben.stripeAccountId!, { payoutsEnabled: true });
  h.stripe.balances.set(ben.stripeAccountId!, 5000);
  await h.webhook('account.updated', { id: ben.stripeAccountId, payouts_enabled: true });
  await h.webhook('account.updated', { id: ben.stripeAccountId, payouts_enabled: false });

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
