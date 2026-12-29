import { OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { FakeStripeGateway } from '../src/payments/stripe-gateway';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';
import { secondServer } from './two-servers';

/**
 * The server dies after Stripe did its part but before we saved it. A fresh
 * server, with nothing in memory, then finishes the job exactly once.
 */
let h: Harness;
let restarted: Harness;
let requester: User;
let helper: User;

beforeAll(async () => {
  h = await Harness.start();
  restarted = await secondServer(h);
});
afterAll(async () => {
  await restarted.stop();
  await h.stop();
});
beforeEach(async () => {
  [requester, helper] = [await h.user('Ann', false), await h.user('Ben')];
});

const fake: any = FakeStripeGateway.prototype;
const dieAfter = (call: 'refundPaymentIntent' | 'createTransfer' | 'createPayout' | 'createPaymentIntent') =>
  jest.spyOn(h.stripe, call as any).mockImplementationOnce(async (...args: any[]) => {
    await fake[call].apply(h.stripe, args);
    throw new Error('the server died');
  });
/** Stripe forgets idempotency keys after about a day. */
const aDayPasses = () => (h.stripe as any).usedKeys.clear();
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const moved = (order: { id: string }) => ({
  transfers: h.transfersFor(order as any).length - h.stripe.reversals.filter((r) => r.orderId === order.id).length,
  refunds: h.refundsFor(order as any).length,
});
const REFUNDED = { status: OrderStatus.CANCELLED, paymentStatus: OrderPaymentStatus.REFUNDED };
const PAID_OUT = { status: OrderStatus.COMPLETED, paymentStatus: OrderPaymentStatus.PAID_OUT };

describe('A crash between Stripe and the database', () => {
  it('during a cancel: trying again refunds once', async () => {
    const order = await h.paidOrder(requester);
    dieAfter('refundPaymentIntent');
    await expect(h.orders.cancelOrder(order.id, requester.id)).rejects.toThrow('died');
    await restarted.orders.cancelOrder(order.id, requester.id);
    expect(await h.order(order.id)).toMatchObject(REFUNDED);
    expect(moved(order)).toEqual({ transfers: 0, refunds: 1 });
  });

  it('during a cancel: Stripe’s own refund news also finishes it, without a second refund', async () => {
    const order = await h.acceptedOrder(requester, helper);
    await h.set(order.id, { cancelRequestedAt: ago(49) });
    dieAfter('refundPaymentIntent');
    await h.orders.expireCancelRequests();
    aDayPasses();
    await restarted.webhook('charge.refunded', { payment_intent: order.paymentIntentId, refunded: true });
    await restarted.orders.expireCancelRequests();
    expect(await h.order(order.id)).toMatchObject(REFUNDED);
    expect(moved(order)).toEqual({ transfers: 0, refunds: 1 });
  });

  it('during the cancel deadline sweep: the next sweep refunds once', async () => {
    const order = await h.acceptedOrder(requester, helper);
    await h.set(order.id, { cancelRequestedAt: ago(49) });
    dieAfter('refundPaymentIntent');
    await h.orders.expireCancelRequests();
    expect((await h.order(order.id)).paymentStatus).toBe(OrderPaymentStatus.PAID);
    await restarted.orders.expireCancelRequests();
    expect(await h.order(order.id)).toMatchObject(REFUNDED);
    expect(moved(order)).toEqual({ transfers: 0, refunds: 1 });
  });

  it('during the payment deadline sweep: the next sweep pays once, even a day later', async () => {
    const order = await h.acceptedOrder(requester, helper);
    await h.set(order.id, { doneAt: ago(73) });
    dieAfter('createTransfer');
    await h.orders.payUnansweredOrders();
    aDayPasses();
    await restarted.orders.payUnansweredOrders();
    expect(await h.order(order.id)).toMatchObject(PAID_OUT);
    expect(moved(order)).toEqual({ transfers: 1, refunds: 0 });
  });

  it('while refunding a late payment: Stripe sends it again and it is refunded once', async () => {
    const { id } = await h.orders.createOrder(requester.id, {
      title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9,
    });
    await h.payments.preparePayment(await h.order(id), requester);
    const { paymentIntentId } = await h.order(id);
    await h.set(id, { status: OrderStatus.CANCELLED, paymentStatus: OrderPaymentStatus.CANCELLED });
    const paid = { id: paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } };
    dieAfter('refundPaymentIntent');
    expect(await h.webhook('payment_intent.succeeded', paid)).toBe(500);
    expect(await restarted.webhook('payment_intent.succeeded', paid)).toBe(200);
    expect(await h.order(id)).toMatchObject(REFUNDED);
    expect(moved({ id })).toEqual({ transfers: 0, refunds: 1 });
  });

  it('during the monthly payout: the next sweep sends the money once', async () => {
    await h.completedOrder(requester, helper, 40);
    dieAfter('createPayout');
    const sweep = (s: Harness) => (s.orders as any).monthlyHelperPayouts(new Date('2028-01-01T00:00:00Z'));
    await sweep(h);
    aDayPasses();
    await sweep(restarted);
    expect(h.stripe.payouts.filter((p) => p.accountId === helper.stripeAccountId)).toHaveLength(1);
  });

  it('while opening the payment sheet: trying again uses the same payment', async () => {
    const { id } = await h.orders.createOrder(requester.id, {
      title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9,
    });
    dieAfter('createPaymentIntent');
    await expect(h.payments.preparePayment(await h.order(id), requester)).rejects.toThrow('died');
    await restarted.payments.preparePayment(await h.order(id), requester);
    const intents = [...h.stripe.paymentIntents].filter(([, pi]) => pi.orderId === id);
    expect(intents.map(([intent]) => intent)).toEqual([(await h.order(id)).paymentIntentId]);
  });

  it('while paying the helper again after a won chargeback: a late retry pays once', async () => {
    const order = await h.completedOrder(requester, helper);
    const dispute = { id: `dp_${order.id}`, payment_intent: order.paymentIntentId };
    await h.webhook('charge.dispute.created', dispute);
    const won = { ...dispute, status: 'won' };
    dieAfter('createTransfer');
    expect(await h.webhook('charge.dispute.closed', won)).toBe(500);
    aDayPasses(); // Stripe keeps sending an event for up to three days
    expect(await restarted.webhook('charge.dispute.closed', won)).toBe(200);
    expect(moved(order)).toEqual({ transfers: 1, refunds: 0 });
  });

  it('while a dispute is being judged: the restarted server still reviews it', async () => {
    // A sweep takes ten at a time, and other files leave disputes behind
    await h.db.query('UPDATE orders SET "aiReviewedAt" = now() WHERE "aiReviewedAt" IS NULL');
    const order = await h.disputedOrder(requester, helper);
    await h.say(order, requester, '[fake:refund]');
    // Never answers: the process is gone
    const judge = jest
      .spyOn(h.orders.disputeJudge, 'judge')
      .mockImplementationOnce(() => new Promise(() => undefined));
    void h.orders.settleDisputes();
    await new Promise((r) => setTimeout(r, 200));
    expect(judge).toHaveBeenCalled();
    await restarted.orders.settleDisputes(new Date(Date.now() + 24 * HOUR));
    expect(moved(order)).toEqual({ transfers: 0, refunds: 1 });
  });
});
