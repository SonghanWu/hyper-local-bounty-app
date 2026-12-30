import { DisputeCase, DisputeRuling } from '../src/orders/dispute-judge';
import { OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';

let h: Harness;
let requester: User;
let helper: User;
let judge: jest.SpyInstance<Promise<DisputeRuling>, [DisputeCase]>;

const ruling = (decision: DisputeRuling['decision'], confidence: number): DisputeRuling => ({
  decision,
  confidence,
  reason: 'Because of the photo.',
});

beforeAll(async () => {
  h = await Harness.start();
  judge = jest.spyOn(h.orders.disputeJudge, 'judge');
});
afterAll(() => h.stop());
beforeEach(async () => {
  requester = await h.user('Ann', false);
  helper = await h.user('Ben');
  h.mails.length = 0;
  judge.mockReset();
});

describe('Automatic dispute review', () => {
  it('pays the helper on a confident payout and tells both sides why', async () => {
    const order = await h.disputedOrder(requester, helper);
    judge.mockResolvedValue(ruling('payout', 0.8));
    await h.orders.settleDisputes();
    expect(await h.order(order.id)).toMatchObject({
      status: OrderStatus.COMPLETED,
      paymentStatus: OrderPaymentStatus.PAID_OUT,
    });
    expect(h.transfersFor(order)).toHaveLength(1);
    expect(h.refundsFor(order)).toHaveLength(0);
    await new Promise((r) => setTimeout(r, 100)); // user mails are sent in the background
    for (const { email } of [requester, helper]) {
      expect(h.mails.some((m) => m.to === email && m.text.includes('Because of the photo.'))).toBe(true);
    }
  });

  it('refunds the requester on a confident refund', async () => {
    const order = await h.disputedOrder(requester, helper);
    judge.mockResolvedValue(ruling('refund', 0.95));
    await h.orders.settleDisputes();
    expect(await h.order(order.id)).toMatchObject({
      status: OrderStatus.CANCELLED,
      paymentStatus: OrderPaymentStatus.REFUNDED,
    });
    expect(h.refundsFor(order)).toHaveLength(1);
    expect(h.transfersFor(order)).toHaveLength(0);
  });

  it.each([
    ['an unsure payout', ruling('payout', 0.79)],
    ['an unsure refund', ruling('refund', 0.5)],
    ['a confident "needs a person"', ruling('needs_human', 1)],
  ])('moves no money on %s, and asks the team once', async (_, answer) => {
    const order = await h.disputedOrder(requester, helper);
    judge.mockResolvedValue(answer);
    await h.orders.settleDisputes();
    await h.orders.settleDisputes();
    expect(await h.order(order.id)).toMatchObject({
      status: OrderStatus.ACCEPTED,
      paymentStatus: OrderPaymentStatus.PAID,
    });
    expect([...h.transfersFor(order), ...h.refundsFor(order)]).toEqual([]);
    expect(judge).toHaveBeenCalledTimes(1);
    expect(h.teamMails('Dispute needs a person')).toHaveLength(1);

    // The team can still settle it by hand
    await h.orders.resolveDispute(order.id, 'refund');
    expect(h.refundsFor(order)).toHaveLength(1);
    await expect(h.orders.resolveDispute(order.id, 'payout')).rejects.toThrow('no open dispute');
  });

  it('waits 24 hours', async () => {
    const order = await h.disputedOrder(requester, helper, 23.9);
    judge.mockResolvedValue(ruling('payout', 1));
    await h.orders.settleDisputes();
    expect(judge).not.toHaveBeenCalled();
    await h.orders.settleDisputes(new Date(Date.now() + 0.2 * HOUR));
    expect((await h.order(order.id)).status).toBe(OrderStatus.COMPLETED);
  });

  it('tries again after the model was unreachable, but mails the team once', async () => {
    const order = await h.disputedOrder(requester, helper);
    judge.mockRejectedValueOnce(new Error('ThrottlingException'));
    judge.mockRejectedValueOnce(new Error('ThrottlingException'));
    judge.mockResolvedValue(ruling('refund', 0.9));
    await h.orders.settleDisputes();
    await h.orders.settleDisputes();
    expect((await h.order(order.id)).status).toBe(OrderStatus.ACCEPTED);
    expect(h.teamMails('Automatic dispute review failed')).toHaveLength(1);
    await h.orders.settleDisputes();
    expect((await h.order(order.id)).status).toBe(OrderStatus.CANCELLED);
  });

  it('is judged once when two servers sweep at the same time', async () => {
    const order = await h.disputedOrder(requester, helper);
    judge.mockResolvedValue(ruling('payout', 0.9));
    await Promise.all([h.orders.settleDisputes(), h.orders.settleDisputes()]);
    expect(judge).toHaveBeenCalledTimes(1);
    expect(h.transfersFor(order)).toHaveLength(1);
  });

  it('leaves the money alone during a chargeback', async () => {
    const order = await h.disputedOrder(requester, helper);
    await h.webhook('charge.dispute.created', { id: `dp_${order.id}`, payment_intent: order.paymentIntentId });
    judge.mockResolvedValue(ruling('payout', 1));
    await h.orders.settleDisputes();
    expect(judge).not.toHaveBeenCalled();
    expect(h.transfersFor(order)).toEqual([]);
  });

  it("doesn't overrule people who settled it while the model was thinking", async () => {
    const order = await h.disputedOrder(requester, helper);
    judge.mockImplementation(async () => {
      await h.orders.completeOrder(order.id, requester.id);
      return ruling('refund', 1);
    });
    await h.orders.settleDisputes();
    expect((await h.order(order.id)).paymentStatus).toBe(OrderPaymentStatus.PAID_OUT);
    expect(h.refundsFor(order)).toEqual([]);
  });
});

describe('What the judge sees', () => {
  it('gets the messages of this requester and helper, labelled and in order', async () => {
    const earlier = await h.user('Eve');
    const { id } = await h.paidOrder(requester);
    await h.orders.acceptOrder(id, earlier.id);
    const order = await h.order(id);
    await h.say(order, earlier, 'from a helper who withdrew');
    await h.say(order, requester, 'written to the earlier helper');
    await h.orders.cancelOrder(id, earlier.id);
    await h.orders.acceptOrder(id, helper.id);
    await h.say(order, helper, 'done');
    await h.say(order, requester, 'no');
    await h.orders.markDone(id, helper.id);
    await h.orders.disputeOrder(id, requester.id);
    await h.set(id, { disputedAt: new Date(Date.now() - 25 * HOUR) });

    judge.mockResolvedValue(ruling('needs_human', 0));
    await h.orders.settleDisputes();
    const [seen] = judge.mock.calls[0];
    expect(seen).toMatchObject({ kind: 'problem_reported', rewardUsd: 20 });
    expect(seen.messages.map((m) => [m.from, m.text])).toEqual([
      ['helper', 'done'],
      ['requester', 'no'],
    ]);
  });

  it('is told when the dispute is about a declined cancellation', async () => {
    const { id } = await h.acceptedOrder(requester, helper);
    await h.orders.cancelOrder(id, requester.id);
    await h.orders.answerCancelRequest(id, helper.id, 'decline' as any);
    await h.set(id, { cancelDeclinedAt: new Date(Date.now() - 25 * HOUR) });
    judge.mockResolvedValue(ruling('refund', 0.9));
    await h.orders.settleDisputes();
    expect(judge.mock.calls[0][0].kind).toBe('cancel_declined');
    expect((await h.order(id)).status).toBe(OrderStatus.CANCELLED);
  });
});
