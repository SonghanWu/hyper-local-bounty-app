import { ChatService } from '../src/chat/chat.service';
import { MailService } from '../src/mail/mail.service';
import { OrderStatus } from '../src/orders/order.entity';
import { CancelAnswer } from '../src/orders/orders.service';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { Harness, HOUR } from './harness';

/** What the server tells people and the team, in the states that are easy to miss. */
jest.setTimeout(60000);

let h: Harness;
let ann: User; // posts gigs
let ben: User; // helps
/** What the mail server does with the next mails. */
let mailServer: () => Promise<void> = async () => undefined;

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(h.get(MailService), 'send').mockImplementation(async (to, subject, text) => {
    await mailServer();
    h.mails.push({ to, subject, text });
  });
});
afterAll(() => h.stop());
beforeEach(async () => {
  mailServer = async () => undefined;
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
});

const settle = () => new Promise((r) => setTimeout(r, 300));
const mailed = (user: User) => h.mails.filter((m) => m.to === user.email).map((m) => m.text);
const teamAbout = (order: { id: string }) =>
  h.mails.filter((m) => m.to === 'team@example.com' && m.text.includes(order.id));
const down = async () => {
  throw new Error('mail server is down');
};

describe('A dispute between two, one of whom blocked the other', () => {
  it('the automatic review does not decide against someone who was told to email their side', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(order.id, ben.id);
    await h.say(await h.order(order.id), ann, 'Nothing was carried [fake:refund]');
    // The helper blocks the requester, so the chat is closed to the helper too
    expect((await h.http('POST', `/users/${ann.id}/block`, { as: ben })).status).toBeLessThan(300);
    await settle();
    h.mails.length = 0;
    await h.orders.disputeOrder(order.id, ann.id);
    await settle();
    await expect(h.get(ChatService).saveMessage(order.id, ben.id, 'I did it')).rejects.toThrow('cannot message');
    expect(mailed(ben)[0]).toContain('Email team@pin-gig.com what happened');
    await h.set(order.id, { disputedAt: new Date(Date.now() - 25 * HOUR) });
    await h.db.query('UPDATE orders SET "aiReviewedAt" = now() WHERE "aiReviewedAt" IS NULL AND id <> $1', [order.id]);
    // The judge sees the chat only, never the email
    await h.orders.settleDisputes();
    expect((await h.order(order.id)).status).toBe(OrderStatus.ACCEPTED);
  });
});

describe('A dispute whose chat was shut for a while', () => {
  const block = (by: User, whom: User, method = 'POST') => h.http(method, `/users/${whom.id}/block`, { as: by });
  const day = async (order: { id: string }, column = 'disputedAt') => {
    await h.set(order.id, { [column]: new Date(Date.now() - 25 * HOUR) });
    await h.db.query('UPDATE orders SET "aiReviewedAt" = now() WHERE "aiReviewedAt" IS NULL AND id <> $1', [order.id]);
    await h.orders.settleDisputes();
    return (await h.order(order.id)).status;
  };
  const disputed = async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(order.id, ben.id);
    await h.say(await h.order(order.id), ann, 'Nothing was carried [fake:refund]');
    return order;
  };

  it.each(['before the dispute', 'after it began'])('blocked %s, unblocked before the day is over: a person decides', async (when) => {
    const order = await disputed();
    if (when === 'before the dispute') await block(ann, ben);
    await h.orders.disputeOrder(order.id, ann.id);
    if (when === 'after it began') await block(ann, ben);
    expect((await block(ann, ben, 'DELETE')).status).toBe(200);
    expect(await day(order)).toBe(OrderStatus.ACCEPTED);
    expect(teamAbout(order).at(-1)!.text).toContain('the chat was closed');
  });

  it('suspended by mistake and let back in: the same', async () => {
    const one = await disputed();
    await h.orders.disputeOrder(one.id, ann.id);
    await h.get(UsersService).suspend(ben.id);
    await h.get(UsersService).unsuspend(ben.id);
    expect(await day(one)).toBe(OrderStatus.ACCEPTED);
  });

  it('a helper who blocked and unblocked after declining to cancel: the same', async () => {
    const two = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(two.id, ann.id);
    await h.say(await h.order(two.id), ben, 'I have started [fake:payout]');
    await h.orders.answerCancelRequest(two.id, ben.id, CancelAnswer.DECLINE);
    expect((await block(ben, ann)).status).toBe(200);
    expect((await block(ben, ann, 'DELETE')).status).toBe(200);
    expect(await day(two, 'cancelDeclinedAt')).toBe(OrderStatus.ACCEPTED);
  });

  it('a block that was over before the dispute, or an unblock with no block, changes nothing', async () => {
    const order = await disputed();
    await block(ann, ben);
    await block(ann, ben, 'DELETE');
    await h.orders.disputeOrder(order.id, ann.id);
    await block(ann, ben, 'DELETE');
    await h.get(UsersService).unsuspend(ben.id);
    expect(await day(order)).toBe(OrderStatus.CANCELLED);
  });
});

it('while the bank reviews the payment, a problem can be reported after 72 hours too', async () => {
  const order = await h.acceptedOrder(ann, ben);
  await h.orders.markDone(order.id, ben.id);
  await h.webhook('charge.dispute.created', { id: `dp_${order.id}`, payment_intent: order.paymentIntentId });
  await h.set(order.id, { doneAt: new Date(Date.now() - 80 * HOUR) });
  await h.orders.disputeOrder(order.id, ann.id);
  expect((await h.order(order.id)).disputedAt).toBeTruthy();
});

it('while the bank reviews the payment, no message counts hours that do not run', async () => {
  const [one, two] = [await h.acceptedOrder(ann, ben), await h.acceptedOrder(ann, ben)];
  for (const { id, paymentIntentId } of [one, two]) {
    await h.webhook('charge.dispute.created', { id: `dp_${id}`, payment_intent: paymentIntentId });
  }
  await settle();
  h.mails.length = 0;
  await h.orders.markDone(one.id, ben.id);
  await h.orders.cancelOrder(two.id, ann.id);
  await settle();
  expect([mailed(ann), mailed(ben)]).toEqual([
    [expect.stringContaining('until your bank has decided')],
    [expect.stringContaining('once their bank has decided')],
  ]);
  expect([...mailed(ann), ...mailed(ben)].join()).not.toMatch(/\d+ hours/);
});

it('a helper whose owner is suspended during a bank review is not told to finish and be paid', async () => {
  const order = await h.acceptedOrder(ann, ben);
  await h.webhook('charge.dispute.created', { id: `dp_${order.id}`, payment_intent: order.paymentIntentId });
  await settle();
  h.mails.length = 0;
  await h.get(UsersService).suspend(ann.id);
  await h.orders.closeGigsOfSuspended(ann.id);
  await settle();
  expect(mailed(ben)).toEqual([expect.stringContaining('please wait with the work')]);
  expect(mailed(ben)[0]).not.toContain('mark it done');
});

describe('A dispute with someone who is suspended, so their chat is shut', () => {
  const judged = async (order: { id: string }, column: 'disputedAt' | 'cancelDeclinedAt') => {
    await h.set(order.id, { [column]: new Date(Date.now() - 25 * HOUR) });
    await h.db.query('UPDATE orders SET "aiReviewedAt" = now() WHERE "aiReviewedAt" IS NULL AND id <> $1', [order.id]);
    await h.orders.settleDisputes();
    await settle();
  };

  it('a helper whose work is done: told to email, and no refund by the judge on what the owner alone could write', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(order.id, ben.id);
    await h.get(UsersService).suspend(ben.id);
    await settle();
    h.mails.length = 0;
    await h.say(await h.order(order.id), ann, 'Nothing was carried [fake:refund]');
    await h.orders.disputeOrder(order.id, ann.id);
    await settle();
    expect(mailed(ben)[0]).toContain('Email team@pin-gig.com what happened');
    await judged(order, 'disputedAt');
    expect((await h.order(order.id)).status).toBe(OrderStatus.ACCEPTED);
    expect(teamAbout(order).at(-1)!.text).toMatch(/is or was suspended.*resolve-dispute/s);
  });

  it('an owner suspended after they asked to cancel: the helper is told to email, and the team decides', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(order.id, ann.id);
    await h.say(await h.order(order.id), ben, 'I bought the paint already [fake:payout]');
    await h.orders.answerCancelRequest(order.id, ben.id, CancelAnswer.DECLINE);
    await h.get(UsersService).suspend(ann.id);
    await judged(order, 'cancelDeclinedAt');
    expect((await h.order(order.id)).status).toBe(OrderStatus.ACCEPTED);
    expect(h.transfersFor(order)).toEqual([]);
    expect(await h.get(ChatService).whyClosed(order.id, ben.id)).toContain("can't use PinGig right now");
  });
});

it('a helper suspended after they said no to a cancellation: it is not refunded over their head', async () => {
  const order = await h.acceptedOrder(ann, ben);
  await h.orders.cancelOrder(order.id, ann.id);
  await h.orders.answerCancelRequest(order.id, ben.id, CancelAnswer.DECLINE);
  await h.get(UsersService).suspend(ben.id);
  const { taken, removed } = await h.orders.closeGigsOfSuspended(ben.id);
  expect({ taken: taken.map(({ id }) => id), removed }).toEqual({ taken: [order.id], removed: [] });
  expect((await h.order(order.id)).status).toBe(OrderStatus.ACCEPTED);
  expect(h.refundsFor(order)).toEqual([]);
});

describe('A mail that an outage kept back', () => {
  beforeEach(async () => {
    // Nothing left over from the test before
    await h.db.query('DELETE FROM unsent_mails');
  });

  it('is not sent if the gig moved on while the mail server was still failing to answer', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await settle();
    // SES gives up after 20 seconds; the requester confirms in the app meanwhile
    let fail!: () => void;
    const hanging = new Promise<void>((_, reject) => (fail = () => reject(new Error('timeout'))));
    mailServer = () => hanging;
    await h.orders.markDone(order.id, ben.id);
    await settle();
    await h.orders.completeOrder(order.id, ann.id);
    await settle();
    fail();
    await settle();
    mailServer = async () => undefined;
    h.mails.length = 0;
    await (h.orders as any).retryMails();
    expect(mailed(ann).join()).not.toContain('within 72 hours');
  });

  it('does not ask to approve an AI agent\'s gig that was paid meanwhile', async () => {
    const keyId = '3f1a4a52-6c55-4a3e-9a37-0d0a6c1b2f11';
    const dto = { title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9 };
    mailServer = down;
    const { id } = await h.orders.createOrder(ann.id, dto, { keyId, name: 'Helper bot', assertAllowed: async () => undefined } as any);
    await settle();
    expect(await h.db.query('SELECT id FROM unsent_mails')).toHaveLength(1);
    await h.payments.preparePayment(await h.order(id), ann);
    const { paymentIntentId } = await h.order(id);
    await h.webhook('payment_intent.succeeded', { id: paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } });
    mailServer = async () => undefined;
    h.mails.length = 0;
    await (h.orders as any).retryMails();
    expect(mailed(ann).join()).not.toContain('pay to approve');
  });

  it('says that it is late, and that less than the 48 hours are left, when it goes out 23 hours later', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await settle();
    h.mails.length = 0;
    mailServer = down;
    await h.orders.cancelOrder(order.id, ann.id);
    await settle();
    mailServer = async () => undefined;
    const now = Date.now();
    const later = jest.spyOn(Date, 'now').mockReturnValue(now + 23 * HOUR);
    try {
      await (h.orders as any).retryMails();
    } finally {
      later.mockRestore();
    }
    expect(mailed(ben)).toEqual([expect.stringMatching(/within 48 hours.*This mail is 23 hours late, so you have less time/s)]);
  });

  it('does not speak of time running out in news that has no deadline', async () => {
    const order = await h.acceptedOrder(ann, ben);
    // The hours in a title are no deadline
    await h.set(order.id, { title: 'Sit "Rex" for 3 hours' });
    await settle();
    h.mails.length = 0;
    mailServer = down;
    await h.orders.cancelOrder(order.id, ben.id);
    await settle();
    mailServer = async () => undefined;
    const now = Date.now();
    const later = jest.spyOn(Date, 'now').mockReturnValue(now + 23 * HOUR);
    try {
      await (h.orders as any).retryMails();
    } finally {
      later.mockRestore();
    }
    expect(mailed(ann)).toHaveLength(1);
    expect(mailed(ann)[0]).not.toContain('less time');
  });
});

describe('A chargeback won on a disputed gig', () => {
  it('does not say that the automatic review looks next when there is none', async () => {
    const judge = h.orders.disputeJudge;
    h.orders.disputeJudge = null; // AI_DISPUTES unset: disputes are settled by hand
    try {
      const order = await h.disputedOrder(ann, ben);
      const event = { id: `dp_second_${order.id}`, payment_intent: order.paymentIntentId };
      await h.webhook('charge.dispute.created', event);
      await h.webhook('charge.dispute.closed', { ...event, status: 'won' });
      await settle();
      const won = teamAbout(order).find((m) => m.subject.includes('chargeback won'))!;
      expect(won.text).not.toContain('the automatic review looks at next');
    } finally {
      h.orders.disputeJudge = judge;
    }
  });
});

describe('Guards', () => {
  it('the reminder stays quiet while the bank holds the money, and comes once it is decided for us', async () => {
    const order = await h.disputedOrder(ann, ben, 100);
    const event = { id: `dp_guard_${order.id}`, payment_intent: order.paymentIntentId };
    await h.webhook('charge.dispute.created', event);
    await (h.orders as any).remindOfDisputes();
    await settle();
    expect(teamAbout(order).filter((m) => m.subject.includes('still waits'))).toHaveLength(0);
    await h.webhook('charge.dispute.closed', { ...event, status: 'won' });
    // The days count from there
    await h.set(order.id, { disputedAt: new Date(Date.now() - 73 * HOUR) });
    await (h.orders as any).remindOfDisputes();
    await settle();
    expect(teamAbout(order).filter((m) => m.subject.includes('still waits'))).toHaveLength(1);
  });

  it('a second, larger partial refund is mailed again, a repeat of either is not', async () => {
    const order = await h.acceptedOrder(ann, ben);
    for (const amount_refunded of [500, 500, 900, 900, 500]) {
      expect(
        await h.webhook('charge.refunded', { payment_intent: order.paymentIntentId, refunded: false, amount_refunded }),
      ).toBe(200);
    }
    await settle();
    expect(teamAbout(order).filter((m) => m.subject.includes('partly refunded'))).toHaveLength(2);
  });

  it('the same part refunded once more, after the first one did not reach the card, is mailed again', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const refunded = () => h.webhook('charge.refunded', { payment_intent: order.paymentIntentId, refunded: false, amount_refunded: 500 });
    expect(await refunded()).toBe(200);
    expect(
      await h.webhook('refund.failed', { id: `re_part_${order.id}`, payment_intent: order.paymentIntentId, status: 'failed', amount: 500 }),
    ).toBe(200);
    expect((await h.order(order.id)).refundedCents).toBe(0);
    // Stripe may send the second one twice
    expect([await refunded(), await refunded()]).toEqual([200, 200]);
    await settle();
    expect(teamAbout(order).filter((m) => m.subject.includes('partly refunded'))).toHaveLength(2);
    expect((await h.order(order.id)).refundedCents).toBe(500);
  });

  it('a second refund that fails too: the team hears that it was another one, the requester is not told twice', async () => {
    const order = await h.paidOrder(ann);
    await h.orders.cancelOrder(order.id, ann.id);
    await settle();
    h.mails.length = 0;
    for (const n of [1, 1, 2, 2]) {
      await h.webhook('refund.failed', { id: `re_${n}_${order.id}`, payment_intent: order.paymentIntentId, status: 'failed', amount: 2000 });
    }
    await settle();
    const [first, second, ...more] = teamAbout(order).map((m) => m.text);
    expect(first).toContain("The refund did not reach the requester's card. Arrange another way to return the money.");
    expect(second).toContain("Another refund did not reach the requester's card. Arrange another way to return the money.");
    expect(more).toEqual([]);
    expect(h.mails.filter((m) => m.to === ann.email)).toHaveLength(1);
  });
});

describe('The money moves because somebody was silent', () => {
  it.each([
    ['72 hours after "done"', { doneAt: new Date(Date.now() - 73 * HOUR) }, 'completed automatically'],
    ['48 hours after asking to cancel', { cancelRequestedAt: new Date(Date.now() - 49 * HOUR) }, 'refunded'],
  ])('%s: both are mailed once, as their push may be off', async (_, state, says) => {
    const order = await h.acceptedOrder(ann, ben);
    await settle();
    await h.set(order.id, state);
    h.mails.length = 0;
    await h.orders.payUnansweredOrders();
    await h.orders.expireCancelRequests();
    await settle();
    for (const user of [ann, ben]) expect(mailed(user)).toEqual([expect.stringContaining(says)]);
  });
});
