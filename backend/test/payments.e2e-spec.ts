import { OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { FakeStripeGateway } from '../src/payments/stripe-gateway';
import { User } from '../src/users/user.entity';
import { Harness, HOUR, stripeError } from './harness';

/** The unmocked methods, for mocks that fail only some calls. */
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

describe('Paying the helper', () => {
  it.each([
    [10, 850],
    [19.99, 1699],
    [33.33, 2833],
    [200, 17000],
  ])('a $%d reward sends the helper %d cents, once', async (reward, net) => {
    const order = await h.completedOrder(requester, helper, reward);
    expect(h.transfersFor(order)).toEqual([
      { id: expect.any(String), amount: net, destination: helper.stripeAccountId, orderId: order.id },
    ]);
    expect(h.refundsFor(order)).toEqual([]);
  });

  it('leaves the order open when Stripe refuses the transfer', async () => {
    const order = await h.acceptedOrder(requester, helper);
    jest.spyOn(h.stripe, 'createTransfer').mockRejectedValueOnce(stripeError('StripeAPIError'));

    await expect(h.orders.completeOrder(order.id, requester.id)).rejects.toThrow();
    expect(await h.order(order.id)).toMatchObject({
      status: OrderStatus.ACCEPTED,
      paymentStatus: OrderPaymentStatus.PAID,
      stripeTransferId: null,
    });
  });

  it("doesn't pay twice when Stripe's answer got lost and the requester tries again", async () => {
    const order = await h.acceptedOrder(requester, helper);
    jest.spyOn(h.stripe, 'createTransfer').mockImplementationOnce(async (args) => {
      await realStripe.createTransfer.call(h.stripe, args);
      throw stripeError('StripeConnectionError', 'socket hang up');
    });

    await expect(h.orders.completeOrder(order.id, requester.id)).rejects.toThrow('socket hang up');
    await h.orders.completeOrder(order.id, requester.id);
    expect(h.transfersFor(order)).toHaveLength(1);
    expect((await h.order(order.id)).paymentStatus).toBe(OrderPaymentStatus.PAID_OUT);
  });

  it('keeps the order open when Stripe refuses a refund', async () => {
    const order = await h.paidOrder(requester);
    jest.spyOn(h.stripe, 'refundPaymentIntent').mockRejectedValueOnce(stripeError('StripeAPIError'));

    await expect(h.orders.cancelOrder(order.id, requester.id)).rejects.toThrow();
    expect(await h.order(order.id)).toMatchObject({
      status: OrderStatus.PENDING,
      paymentStatus: OrderPaymentStatus.PAID,
    });
  });
});

describe('Busy hours', () => {
  it('30 helpers accept 30 different tasks at once', async () => {
    const orders = await Promise.all(Array.from({ length: 30 }, () => h.paidOrder(requester)));
    const helpers = await Promise.all(orders.map(() => h.user('Ben')));
    await Promise.all(orders.map((o, i) => h.orders.acceptOrder(o.id, helpers[i].id)));
    for (const [i, { id }] of orders.entries()) {
      expect(await h.order(id)).toMatchObject({ status: OrderStatus.ACCEPTED, helperId: helpers[i].id });
    }
  });
});

describe('Automatic payment after 72 hours', () => {
  const finished = async (hours: number) => {
    const order = await h.acceptedOrder(requester, helper);
    await h.orders.markDone(order.id, helper.id);
    await h.set(order.id, { doneAt: new Date(Date.now() - hours * HOUR) });
    return order;
  };

  it('pays at 72 hours and not before', async () => {
    const early = await finished(71.9);
    const due = await finished(72);
    await h.orders.payUnansweredOrders();
    expect((await h.order(early.id)).status).toBe(OrderStatus.ACCEPTED);
    expect(h.transfersFor(early)).toEqual([]);
    expect((await h.order(due.id)).paymentStatus).toBe(OrderPaymentStatus.PAID_OUT);
    expect(h.transfersFor(due)).toHaveLength(1);
  });

  it('a failure on one order does not hold up the others, is retried, and is reported once', async () => {
    const stuck = await finished(100);
    const fine = await finished(80);
    const transfer = jest.spyOn(h.stripe, 'createTransfer').mockImplementation(async (args) => {
      if (args.orderId === stuck.id) throw stripeError('StripeInvalidRequestError', 'account closed');
      return realStripe.createTransfer.call(h.stripe, args);
    });

    await h.orders.payUnansweredOrders();
    await h.orders.payUnansweredOrders();
    expect((await h.order(stuck.id)).status).toBe(OrderStatus.ACCEPTED);
    expect((await h.order(fine.id)).status).toBe(OrderStatus.COMPLETED);
    expect(h.teamMails(`Helper not paid for order ${stuck.id}`)).toHaveLength(1);

    transfer.mockRestore();
    await h.orders.payUnansweredOrders();
    expect((await h.order(stuck.id)).status).toBe(OrderStatus.COMPLETED);
    expect(h.transfersFor(stuck)).toHaveLength(1);
  });

  it('pays once when two servers sweep at the same time', async () => {
    const order = await finished(80);
    await Promise.all([h.orders.payUnansweredOrders(), h.orders.payUnansweredOrders()]);
    expect(h.transfersFor(order)).toHaveLength(1);
    expect((await h.order(order.id)).status).toBe(OrderStatus.COMPLETED);
  });
});

describe('Chargeback after the helper was paid', () => {
  const bank = (order: { paymentIntentId: string }, type: string, extra = {}) =>
    h.webhook(type, { id: `dp_${order.paymentIntentId}`, payment_intent: order.paymentIntentId, ...extra });
  const reversalsFor = (order: { id: string }) =>
    h.stripe.reversals.filter((r) => r.orderId === order.id);

  it("takes the helper's share back, and pays it again after a win", async () => {
    const order = await h.completedOrder(requester, helper);
    expect(await bank(order, 'charge.dispute.created')).toBe(200);
    expect(reversalsFor(order)).toMatchObject([{ transferId: order.stripeTransferId, orderId: order.id }]);
    expect((await h.order(order.id)).chargebackAt).not.toBeNull();

    expect(await bank(order, 'charge.dispute.closed', { status: 'won' })).toBe(200);
    const after = await h.order(order.id);
    expect(h.transfersFor(order).map((t) => t.amount)).toEqual([1700, 1700]);
    expect(after).toMatchObject({ chargebackAt: null, stripeTransferReversalId: null });
    expect(after.stripeTransferId).not.toBe(order.stripeTransferId);
  });

  it('repays the helper each time, if the bank opens a second chargeback', async () => {
    const order = await h.completedOrder(requester, helper);
    for (const round of [1, 2]) {
      const id = `dp_${round}_${order.id}`;
      await bank(order, 'charge.dispute.created', { id });
      await bank(order, 'charge.dispute.closed', { id, status: 'won' });
      expect(reversalsFor(order)).toHaveLength(round);
      expect(h.transfersFor(order)).toHaveLength(1 + round);
    }
  });

  it('does not pay the helper again after a loss', async () => {
    const order = await h.completedOrder(requester, helper);
    await bank(order, 'charge.dispute.created');
    await bank(order, 'charge.dispute.closed', { status: 'lost' });
    expect(h.transfersFor(order)).toHaveLength(1);
    expect(h.refundsFor(order)).toEqual([]);
    expect(h.teamMails('chargeback lost')).toHaveLength(1);
  });

  it('ignores repeated events', async () => {
    const order = await h.completedOrder(requester, helper);
    await bank(order, 'charge.dispute.created');
    await bank(order, 'charge.dispute.created');
    await bank(order, 'charge.dispute.closed', { status: 'won' });
    await bank(order, 'charge.dispute.closed', { status: 'won' });
    expect(reversalsFor(order)).toHaveLength(1);
    expect(h.transfersFor(order)).toHaveLength(2);
    expect(h.teamMails('chargeback opened')).toHaveLength(1);
    expect(h.teamMails('chargeback won')).toHaveLength(1);
  });

  it('fails the webhook on a temporary Stripe error, so the retry finishes the job', async () => {
    const order = await h.completedOrder(requester, helper);
    jest.spyOn(h.stripe, 'reverseTransfer').mockRejectedValueOnce(stripeError('StripeConnectionError'));
    expect(await bank(order, 'charge.dispute.created')).toBe(500);
    expect((await h.order(order.id)).chargebackAt).toBeNull();

    expect(await bank(order, 'charge.dispute.created')).toBe(200);
    expect(reversalsFor(order)).toHaveLength(1);
    expect((await h.order(order.id)).stripeTransferReversalId).not.toBeNull();
  });

  it('tells the team when the money has already left Stripe', async () => {
    const order = await h.completedOrder(requester, helper);
    jest
      .spyOn(h.stripe, 'reverseTransfer')
      .mockRejectedValueOnce(stripeError('StripeInvalidRequestError', 'insufficient funds'));
    expect(await bank(order, 'charge.dispute.created')).toBe(200);
    expect(h.teamMails('chargeback opened')[0].text).toContain('already left Stripe');

    // Nothing was taken back, so a win must not pay the helper a second time.
    await bank(order, 'charge.dispute.closed', { status: 'won' });
    expect(h.transfersFor(order)).toHaveLength(1);
  });

  it('reports a refund that never reached the card', async () => {
    const order = await h.paidOrder(requester);
    await h.orders.cancelOrder(order.id, requester.id);
    expect(await bank(order, 'refund.failed')).toBe(200);
    expect(h.teamMails('refund failed')).toHaveLength(1);
  });
});

describe('Monthly payouts to helpers', () => {
  const sweep = (date: string) => (h.orders as any).monthlyHelperPayouts(new Date(date));
  const payoutsTo = (user: User) =>
    h.stripe.payouts.filter((p) => p.accountId === user.stripeAccountId).map((p) => p.amount);

  it('runs on the 1st only, once, and leaves balances under $25 to grow', async () => {
    const small = await h.user('Sam');
    h.stripe.balances.set(helper.stripeAccountId, 2500);
    h.stripe.balances.set(small.stripeAccountId, 2499);

    await h.db.query(`INSERT INTO monthly_payouts (month) VALUES ('2027-02') ON CONFLICT DO NOTHING`);
    await sweep('2027-02-28T23:59:59Z');
    expect(payoutsTo(helper)).toEqual([]);

    await sweep('2027-03-01T00:00:00Z');
    await sweep('2027-03-01T12:00:00Z');
    await sweep('2027-03-02T00:00:00Z');
    expect(payoutsTo(helper)).toEqual([2500]);
    expect(payoutsTo(small)).toEqual([]);
    expect(h.stripe.balances.get(small.stripeAccountId)).toBe(2499);
  });

  it('retries a failed helper without paying the others twice', async () => {
    const other = await h.user('Sam');
    h.stripe.balances.set(helper.stripeAccountId, 4000);
    h.stripe.balances.set(other.stripeAccountId, 5000);
    const payout = jest.spyOn(h.stripe, 'createPayout').mockImplementation(async (account, cents, key) => {
      if (account === helper.stripeAccountId) throw stripeError('StripeAPIError');
      return realStripe.createPayout.call(h.stripe, account, cents, key);
    });

    await sweep('2027-04-01T00:00:00Z');
    expect(payoutsTo(helper)).toEqual([]);
    expect(payoutsTo(other)).toEqual([5000]);
    await sweep('2027-04-01T00:05:00Z');
    expect(h.teamMails('Monthly payouts had errors')).toHaveLength(1);

    payout.mockRestore();
    await sweep('2027-04-01T00:10:00Z');
    expect(payoutsTo(helper)).toEqual([4000]);
    expect(payoutsTo(other)).toEqual([5000]);
  });

  it('skips helpers whose Stripe payouts are switched off', async () => {
    h.stripe.balances.set(helper.stripeAccountId, 9000);
    await h.webhook('account.updated', { id: helper.stripeAccountId, payouts_enabled: false });
    await sweep('2027-05-01T00:00:00Z');
    expect(payoutsTo(helper)).toEqual([]);
  });
});

describe('What Stripe no longer has', () => {
  const gone = (fields: object) => Object.assign(stripeError('StripeInvalidRequestError', 'No such object'), fields);
  afterEach(() => jest.restoreAllMocks());

  it('an unpaid gig whose payment is unknown to Stripe can still be cancelled', async () => {
    const { id } = await h.orders.createOrder(requester.id, { title: 'Old one', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
    await h.payments.preparePayment(await h.order(id), requester);
    const missing = gone({ code: 'resource_missing', param: 'intent', statusCode: 404 });
    jest.spyOn(h.stripe, 'cancelPaymentIntent').mockRejectedValue(missing);
    jest.spyOn(h.stripe, 'getPaymentIntent').mockRejectedValue(missing);
    await h.orders.cancelOrder(id, requester.id);
    expect(await h.order(id)).toMatchObject({ status: OrderStatus.CANCELLED, paymentStatus: OrderPaymentStatus.CANCELLED });
  });

  it('but not when Stripe only failed to answer: it may have been paid', async () => {
    const { id } = await h.orders.createOrder(requester.id, { title: 'Not sure', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
    await h.payments.preparePayment(await h.order(id), requester);
    jest.spyOn(h.stripe, 'cancelPaymentIntent').mockRejectedValue(stripeError('StripeConnectionError'));
    jest.spyOn(h.stripe, 'getPaymentIntent').mockRejectedValue(stripeError('StripeConnectionError'));
    await expect(h.orders.cancelOrder(id, requester.id)).rejects.toThrow();
    expect((await h.order(id)).status).toBe(OrderStatus.PENDING);
  });

  it('news of a payout account we can no longer see turns payouts off, and is not asked for again', async () => {
    jest.spyOn(h.stripe, 'getAccountStatus').mockRejectedValue(gone({ code: 'account_invalid', statusCode: 403 }));
    expect(await h.webhook('account.updated', { id: helper.stripeAccountId })).toBeLessThan(300);
    expect((await h.db.getRepository(User).findOneByOrFail({ id: helper.id })).stripePayoutsEnabled).toBe(false);
  });
});
