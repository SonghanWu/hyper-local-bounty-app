import { CancelAnswer } from '../src/orders/orders.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';
import { secondServer } from './two-servers';

/** New Year, month ends, late starts, and deadlines on the dot. */
let h: Harness;
// Stopped at the end: stopping one midway would take the database from the others
const extra: Harness[] = [];
let ann: User;
let ben: User;
jest.setTimeout(60000);

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(async () => {
  for (const s of extra) await s.stop();
  await h.stop();
});
beforeEach(async () => {
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
});
afterEach(() => jest.useRealTimers());

/** Only the date is made up; timers keep running. */
const today = (at: number | string) =>
  jest.useFakeTimers({
    now: new Date(at),
    doNotFake: [
      'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame',
      'requestIdleCallback', 'cancelIdleCallback', 'setImmediate', 'clearImmediate', 'setInterval',
      'clearInterval', 'setTimeout', 'clearTimeout',
    ],
  });
const passes = (hours: number) => jest.setSystemTime(Date.now() + hours * HOUR);
const sweep = (at: string) => (h.orders as any).monthlyHelperPayouts(new Date(at));
const paidTo = (user: User) =>
  h.stripe.payouts.filter((p) => p.accountId === user.stripeAccountId).map((p) => p.amount);
const bank = (order: { paymentIntentId: string }, type: string, status?: string) =>
  h.webhook(type, { id: `dp_${order.paymentIntentId}`, payment_intent: order.paymentIntentId, status });
const moved = (order: any) => h.transfersFor(order).length + h.refundsFor(order).length;
const deadlines = async () => {
  await h.orders.expireCancelRequests();
  await h.orders.payUnansweredOrders();
};

describe('The 1st', () => {
  it('New Year: work finished a second before midnight is paid on 1 January, once', async () => {
    today('2026-12-31T23:59:59Z');
    await sweep('2026-12-01T00:00:00Z');
    await h.completedOrder(ann, ben, 40);
    await sweep('2026-12-31T23:59:59Z');
    expect(paidTo(ben)).toEqual([]);
    await sweep('2027-01-01T00:00:00Z');
    await sweep('2027-01-01T00:10:00Z');
    expect(paidTo(ben)).toEqual([3400]);
  });

  it('after months of 28, 29, 30 and 31 days nothing goes out before the 1st', async () => {
    for (const [last, first] of [
      ['2027-02-28', '2027-03-01'], ['2028-02-29', '2028-03-01'], ['2027-04-30', '2027-05-01'], ['2027-07-31', '2027-08-01'],
    ]) {
      const helper = await h.user('Mo');
      await sweep(`${last.slice(0, 7)}-01T00:00:00Z`); // last month's payday, before they earned anything
      h.stripe.balances.set(helper.stripeAccountId, 3000);
      await sweep(`${last}T23:59:59Z`);
      expect(paidTo(helper)).toEqual([]);
      await sweep(`${first}T00:00:00Z`);
      expect(paidTo(helper)).toEqual([3000]);
    }
  });

  it('a server that was down on the whole 1st still pays on the 2nd', async () => {
    h.stripe.balances.set(ben.stripeAccountId, 4000);
    (h.orders as any).payoutsDoneFor = null;
    await sweep('2027-06-02T00:00:00Z');
    expect(paidTo(ben)).toEqual([4000]);
    // Once, whatever comes in later that month
    h.stripe.balances.set(ben.stripeAccountId, 5000);
    (h.orders as any).payoutsDoneFor = null;
    await sweep('2027-06-03T00:00:00Z');
    expect(paidTo(ben)).toEqual([4000]);
  });

  it('a helper whose payout keeps failing is tried once more on the 2nd, then next month', async () => {
    h.stripe.balances.set(ben.stripeAccountId, 4000);
    const refuse = jest.spyOn(h.stripe, 'createPayout').mockRejectedValue(new Error('account closed'));
    try {
      for (const at of ['2027-10-01T00:00:00Z', '2027-10-01T12:00:00Z', '2027-10-02T00:00:00Z']) await sweep(at);
      const tries = refuse.mock.calls.length;
      await sweep('2027-10-02T00:10:00Z');
      expect(refuse.mock.calls.length).toBe(tries);
    } finally {
      refuse.mockRestore();
    }
    await sweep('2027-11-01T00:00:00Z');
    expect(paidTo(ben)).toEqual([4000]);
  });
});

describe('Deadlines', () => {
  it('72 h to report a problem and 48 h to answer a cancellation: open one second before, over on the dot', async () => {
    const start = Date.parse('2026-12-30T12:00:00Z'); // runs over New Year
    today(start);
    const gigs = [];
    for (let i = 0; i < 4; i++) gigs.push(await h.acceptedOrder(ann, ben));
    const [early, late, decline, silent] = gigs;
    for (const gig of [early, late]) await h.orders.markDone(gig.id, ben.id);
    for (const gig of [decline, silent]) await h.orders.cancelOrder(gig.id, ann.id);

    jest.setSystemTime(start + 48 * HOUR - 1000);
    await deadlines();
    await h.orders.answerCancelRequest(decline.id, ben.id, CancelAnswer.DECLINE);
    expect(moved(silent)).toBe(0);
    jest.setSystemTime(start + 48 * HOUR);
    await deadlines();
    expect(h.refundsFor(silent)).toHaveLength(1);
    expect(moved(decline)).toBe(0);

    jest.setSystemTime(start + 72 * HOUR - 1000);
    await deadlines();
    await h.orders.disputeOrder(early.id, ann.id);
    expect(moved(late)).toBe(0);
    jest.setSystemTime(start + 72 * HOUR);
    await expect(h.orders.disputeOrder(late.id, ann.id)).rejects.toThrow('72 hours');
    await deadlines();
    expect([h.transfersFor(late).length, moved(early)]).toEqual([1, 0]);
  });

  it('the judge waits the full 24 h', async () => {
    await h.db.query('UPDATE orders SET "aiReviewedAt" = now() WHERE "aiReviewedAt" IS NULL');
    const start = Date.parse('2026-12-31T12:00:00Z');
    today(start);
    const order = await h.disputedOrder(ann, ben, 0);
    await h.say(order, ann, '[fake:refund]');
    await h.orders.settleDisputes(new Date(start + 24 * HOUR - 1000));
    expect(moved(order)).toBe(0);
    await h.orders.settleDisputes(new Date(start + 24 * HOUR));
    expect(h.refundsFor(order)).toHaveLength(1);
  });

  it('while the bank has the money, passed deadlines move nothing, won or lost later', async () => {
    today('2027-01-10T12:00:00Z');
    const done = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(done.id, ben.id);
    const asked = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(asked.id, ann.id);
    for (const gig of [done, asked]) await bank(gig, 'charge.dispute.created');
    passes(100);
    await deadlines();
    await h.orders.cancelOrder(asked.id, ann.id).catch(() => undefined);
    await expect(h.orders.completeOrder(done.id, ann.id)).rejects.toThrow('on hold');
    expect([moved(done), moved(asked)]).toEqual([0, 0]);
    for (const gig of [done, asked]) await bank(gig, 'charge.dispute.closed', 'lost');
    await deadlines();
    expect([moved(done), moved(asked)]).toEqual([0, 0]);
  });

  it('the requester can still report a problem after a hold that outlasted the 72 h', async () => {
    today('2027-01-10T12:00:00Z');
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(order.id, ben.id);
    passes(1);
    await bank(order, 'charge.dispute.created');
    passes(30 * 24);
    await bank(order, 'charge.dispute.closed', 'won');
    await deadlines();
    const answer = await h.http('POST', `/orders/${order.id}/dispute`, { as: ann });
    expect({ paid: h.transfersFor(order).length, dispute: answer.status }).toEqual({ paid: 0, dispute: 201 });
  });

  it.each(['problem', 'refusal'] as const)('both get 24 h to explain their side after a hold, and are told so (%s)', async (kind) => {
    today('2027-01-10T12:00:00Z');
    const order = await h.acceptedOrder(ann, ben);
    if (kind === 'problem') {
      await h.orders.markDone(order.id, ben.id);
      await bank(order, 'charge.dispute.created');
      passes(1);
      // Told without an end to explain by, as the bank decides first
      expect((await h.http('POST', `/orders/${order.id}/dispute`, { as: ann })).status).toBe(201);
    } else {
      await h.orders.cancelOrder(order.id, ann.id);
      await h.http('POST', `/orders/${order.id}/cancel-request/decline`, { as: ben });
      await bank(order, 'charge.dispute.created');
    }
    passes(30 * 24);
    const before = await h.order(order.id);
    const push = jest.spyOn(h.get(NotificationsService), 'sendToUser');
    await bank(order, 'charge.dispute.closed', 'won');
    const told = push.mock.calls.map(([, , body]) => body);
    push.mockRestore();
    expect(told).toHaveLength(2);
    for (const words of told) expect(words).toContain('Explain what happened in the chat within 24 hours.');

    const judge = jest.spyOn(h.orders.disputeJudge!, 'judge').mockResolvedValue({ decision: 'refund', confidence: 0.95, reason: 'r' } as any);
    passes(23);
    await h.orders.settleDisputes();
    expect({ asked: judge.mock.calls.length, moved: moved(order) }).toEqual({ asked: 0, moved: 0 });
    passes(2);
    await h.orders.settleDisputes();
    // Who settles it reads when it really happened, not when the time to explain started again
    const { doneAt, disputedAt, cancelRequestedAt, cancelDeclinedAt } = before;
    expect(judge).toHaveBeenCalledWith(
      expect.objectContaining({ doneAt, disputedAt, cancelRequestedAt, cancelDeclinedAt }),
    );
    judge.mockRestore();
    expect((await h.order(order.id)).status).toBe(OrderStatus.CANCELLED);
  });

  it('the helper can still say no to a cancellation after a hold that outlasted the 48 h', async () => {
    today('2027-01-10T12:00:00Z');
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(order.id, ann.id);
    passes(1);
    await bank(order, 'charge.dispute.created'); // Ben is told to stop working
    passes(30 * 24);
    await bank(order, 'charge.dispute.closed', 'won'); // and then to go on
    await deadlines();
    const answer = await h.http('POST', `/orders/${order.id}/cancel-request/decline`, { as: ben });
    expect({ status: (await h.order(order.id)).status, decline: answer.status }).toEqual({
      status: OrderStatus.ACCEPTED,
      decline: 201,
    });
  });
});
