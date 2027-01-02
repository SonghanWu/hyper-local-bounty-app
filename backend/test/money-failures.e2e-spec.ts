import { OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { FakeStripeGateway } from '../src/payments/stripe-gateway';
import { User } from '../src/users/user.entity';
import { Harness, HOUR, stripeError } from './harness';

const realStripe = FakeStripeGateway.prototype;

let h: Harness;
let requester: User;
let helper: User;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());
beforeEach(async () => {
  requester = await h.user('Ann', false);
  helper = await h.user('Ben');
  h.mails.length = 0;
});

const bank = (order: { paymentIntentId: string }, type: string, extra = {}) =>
  h.webhook(type, { id: `dp_${order.paymentIntentId}`, payment_intent: order.paymentIntentId, ...extra });

/** A gig whose card payment Stripe took, but we haven't heard about it. */
const unheard = async () => {
  const { id } = await h.orders.createOrder(requester.id, {
    title: 'Carry boxes',
    rewardAmount: 20,
    latitude: 40.8,
    longitude: -73.9,
  });
  await h.payments.preparePayment(await h.order(id), requester);
  const order = await h.order(id);
  h.stripe.paymentIntents.get(order.paymentIntentId).status = 'succeeded';
  return order;
};

const paidEvent = (order: { id: string; paymentIntentId: string }) =>
  h.webhook('payment_intent.succeeded', {
    id: order.paymentIntentId,
    latest_charge: `ch_${order.id}`,
    metadata: { orderId: order.id },
  });

describe('Paying and refunding when things arrive late or get lost', () => {
  it('a payment refunded in the dashboard before we heard of it does not put the gig live', async () => {
    const order = await unheard();
    // Support refunds the "charged but no gig" payment; Stripe then redelivers the success
    expect(await bank(order, 'charge.refunded', { refunded: true })).toBe(200);
    expect(await paidEvent(order)).toBe(200);

    expect((await h.order(order.id)).paymentStatus).not.toBe(OrderPaymentStatus.PAID);
    await expect(h.orders.acceptOrder(order.id, helper.id)).rejects.toThrow();
  });

  it('two taps on "Pay" at once make one payment', async () => {
    const { id } = await h.orders.createOrder(requester.id, {
      title: 'Carry boxes',
      rewardAmount: 20,
      latitude: 40.8,
      longitude: -73.9,
    });
    const order = await h.order(id);
    const [one, two] = await Promise.all([
      h.payments.preparePayment(order, requester),
      h.payments.preparePayment(order, requester),
    ]);
    expect(one.paymentIntentClientSecret).toBe(two.paymentIntentClientSecret);
    expect([...h.stripe.paymentIntents.values()].filter((p) => p.orderId === id)).toHaveLength(1);
  });

  it('cancelling a paid gig we never heard about refunds once, also after Stripe fails', async () => {
    const order = await unheard();
    const refuse = jest
      .spyOn(h.stripe, 'cancelPaymentIntent')
      .mockRejectedValue(stripeError('StripeInvalidRequestError'));
    jest.spyOn(h.stripe, 'refundPaymentIntent').mockRejectedValueOnce(stripeError('StripeAPIError'));

    await expect(h.orders.cancelOrder(order.id, requester.id)).rejects.toThrow();
    expect((await h.order(order.id)).status).toBe(OrderStatus.PENDING);
    await h.orders.cancelOrder(order.id, requester.id);
    await paidEvent(order);

    expect(await h.order(order.id)).toMatchObject({
      status: OrderStatus.CANCELLED,
      paymentStatus: OrderPaymentStatus.REFUNDED,
    });
    expect(h.refundsFor(order)).toHaveLength(1);
    refuse.mockRestore();
  });

  it('a refund whose answer was lost is healed by Stripe’s own notice', async () => {
    const order = await h.paidOrder(requester);
    jest.spyOn(h.stripe, 'refundPaymentIntent').mockImplementationOnce(async (pi, id) => {
      await realStripe.refundPaymentIntent.call(h.stripe, pi, id);
      throw stripeError('StripeConnectionError');
    });
    await expect(h.orders.cancelOrder(order.id, requester.id)).rejects.toThrow();
    expect(await bank(order, 'charge.refunded', { refunded: true })).toBe(200);

    expect(await h.order(order.id)).toMatchObject({
      status: OrderStatus.CANCELLED,
      paymentStatus: OrderPaymentStatus.REFUNDED,
    });
    expect(h.refundsFor(order)).toHaveLength(1);
  });

  it('Stripe refuses to pay a helper again after a won chargeback: the team is told not to do it by hand, and the next try does', async () => {
    const order = await h.acceptedOrder(requester, helper);
    await h.orders.markDone(order.id, helper.id);
    await h.orders.completeOrder(order.id, requester.id);
    const about = () => h.mails.filter(({ subject, text }) => subject.includes(order.id) && /could not act on it/.test(text));

    await bank(order, 'charge.dispute.created');
    const refuse = jest.spyOn(h.stripe, 'createTransfer').mockRejectedValue(stripeError('StripeInvalidRequestError', 'Not now'));
    await bank(order, 'charge.dispute.closed', { status: 'won' });
    refuse.mockRestore();
    const [told, ...more] = about();
    expect(more).toHaveLength(0);
    expect(told.text).toMatch(/heard "chargeback won" for "Carry boxes".*: Not now/);
    expect(told.text).toMatch(/has not been paid again yet.*Do not send them the money by hand meanwhile.*would pay again/);

    // Stripe's next try pays them, and once
    await bank(order, 'charge.dispute.closed', { status: 'won' });
    await bank(order, 'charge.dispute.closed', { status: 'won' });
    expect(h.transfersFor(order)).toHaveLength(2);
    expect(about()).toHaveLength(1);
  });

  it('a confirmation whose answer was lost never ends with the helper paid and the requester refunded', async () => {
    const order = await h.acceptedOrder(requester, helper);
    await h.orders.markDone(order.id, helper.id);
    jest.spyOn(h.stripe, 'createTransfer').mockImplementationOnce(async (args) => {
      await realStripe.createTransfer.call(h.stripe, args);
      throw stripeError('StripeConnectionError', 'socket hang up');
    });
    await expect(h.orders.completeOrder(order.id, requester.id)).rejects.toThrow();

    // The app still shows the gig as waiting for an answer
    await h.orders.disputeOrder(order.id, requester.id);
    await h.orders.resolveDispute(order.id, 'refund').catch(() => undefined);

    expect(h.transfersFor(order)).toHaveLength(1);
    expect(h.refundsFor(order)).toHaveLength(0);
  });

  it('a repayment after a won chargeback whose answer was lost is made once', async () => {
    const order = await h.completedOrder(requester, helper);
    await bank(order, 'charge.dispute.created', { id: 'dp_1' });
    jest.spyOn(h.stripe, 'createTransfer').mockImplementationOnce(async (args) => {
      await realStripe.createTransfer.call(h.stripe, args);
      throw stripeError('StripeConnectionError');
    });
    expect(await bank(order, 'charge.dispute.closed', { id: 'dp_1', status: 'won' })).toBe(500);
    expect(await bank(order, 'charge.dispute.closed', { id: 'dp_1', status: 'won' })).toBe(200);
    expect(h.transfersFor(order)).toHaveLength(2);
  });
});

describe('Disputes running into other things', () => {
  it('a chargeback during a cancel request: no refund from us, neither by the sweep nor the helper', async () => {
    const order = await h.acceptedOrder(requester, helper);
    await h.orders.cancelOrder(order.id, requester.id);
    await bank(order, 'charge.dispute.created', { id: 'dp_2' });
    await h.set(order.id, { cancelRequestedAt: new Date(Date.now() - 49 * HOUR) });
    await h.orders.expireCancelRequests();
    await expect(h.orders.answerCancelRequest(order.id, helper.id, 'approve' as any)).rejects.toThrow('on hold');
    expect((await h.order(order.id)).status).toBe(OrderStatus.ACCEPTED);

    await bank(order, 'charge.dispute.closed', { id: 'dp_2', status: 'lost' });
    expect((await h.order(order.id)).status).toBe(OrderStatus.CANCELLED);
    expect(h.refundsFor(order)).toHaveLength(0);
  });

  it('the team running "refund" and "payout" at once moves the money one way only', async () => {
    const order = await h.disputedOrder(requester, helper);
    const results = await Promise.allSettled([
      h.orders.resolveDispute(order.id, 'refund'),
      h.orders.resolveDispute(order.id, 'payout'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(h.transfersFor(order).length + h.refundsFor(order).length).toBe(1);
  });
});
