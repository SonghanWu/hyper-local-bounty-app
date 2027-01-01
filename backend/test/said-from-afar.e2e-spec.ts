import { randomUUID } from 'crypto';
import axios from 'axios';
import { ChatService } from '../src/chat/chat.service';
import { MailService } from '../src/mail/mail.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { CancelAnswer } from '../src/orders/orders.service';
import { Order } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';

/**
 * What PinGig says to someone who is not looking at the app: every push and
 * mail, read hours later on a lock screen, or as mail only with pushes off.
 */
interface Push {
  to: string;
  title: string;
  body: string;
  data: Record<string, unknown>;
}

let h: Harness;
let pushes: Push[] = [];
let ann: User; // posts gigs
let ben: User; // helps

jest.setTimeout(30000);

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async (to, title, body, data) => {
    pushes.push({ to, title, body, data });
  });
});
afterAll(() => h.stop());
beforeEach(async () => {
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
  await clear();
});

/** Pushes and mails leave in the background. */
const settle = () => new Promise((r) => setTimeout(r, 200));
async function clear() {
  await settle();
  pushes = [];
  h.mails.length = 0;
}
const pushed = (user: User) => pushes.filter((p) => p.to === user.id).map((p) => p.body);
const mailsTo = (user: User) => h.mails.filter((m) => m.to === user.email);
const mailed = (user: User) => mailsTo(user).map((m) => m.text);

let disputes = 0;
const bank = (order: Order, type: 'created' | 'won' | 'lost', id: string) =>
  h.webhook(type === 'created' ? 'charge.dispute.created' : 'charge.dispute.closed', {
    id,
    payment_intent: order.paymentIntentId,
    ...(type !== 'created' && { status: type }),
  });
const newDispute = () => `dp_afar_${Date.now()}_${++disputes}`;

async function doneOrder() {
  const order = await h.acceptedOrder(ann, ben);
  await h.orders.markDone(order.id, ben.id);
  return h.order(order.id);
}

describe('Who is told, and who is mailed because silence costs them', () => {
  it('a helper taking the gig is told to the requester only, and the tap leads to that gig', async () => {
    const order = await h.paidOrder(ann);
    await clear();
    await h.orders.acceptOrder(order.id, ben.id);
    await settle();
    expect(pushes).toEqual([
      { to: ann.id, title: 'Gig update', body: 'Ben accepted "Carry boxes".', data: { type: 'ORDER_UPDATE', orderId: order.id } },
    ]);
    // Ann's phone takes no pushes, and she should know that somebody is coming
    expect(h.mails.map((m) => m.to)).toEqual([ann.email]);
    expect(h.mails[0].text).toContain('Ben accepted "Carry boxes".');
  });

  it('a requester with pushes off is mailed that their helper dropped out, as nobody is coming and their money stays held', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await clear();
    await h.orders.cancelOrder(order.id, ben.id);
    await settle();
    expect(pushed(ben)).toEqual([]);
    expect(pushed(ann)).toEqual([expect.stringContaining('dropped out')]);
    expect(mailed(ann)).toEqual([expect.stringContaining('dropped out')]);
  });

  it('a request to cancel is pushed and mailed to the helper with the 48 hours, and nothing to the requester who asked', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await clear();
    await h.orders.cancelOrder(order.id, ann.id);
    await settle();
    expect(pushed(ben)).toEqual([expect.stringContaining('48 hours')]);
    expect(mailed(ben)).toEqual([expect.stringContaining('"Carry boxes"')]);
    expect([...pushed(ann), ...mailed(ann)]).toEqual([]);
  });

  it('a helper who agrees to cancel hears nothing about their own answer', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(order.id, ann.id);
    await clear();
    await h.orders.answerCancelRequest(order.id, ben.id, CancelAnswer.APPROVE);
    await settle();
    expect([...pushed(ben), ...mailed(ben)]).toEqual([]);
    expect(pushed(ann)).toEqual([expect.stringContaining('refunded')]);
  });

  it('when the 48 hours run out, each of the two is told once however often the sweep runs', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(order.id, ann.id);
    await h.set(order.id, { cancelRequestedAt: new Date(Date.now() - 49 * HOUR) });
    await clear();
    await Promise.all([h.orders.expireCancelRequests(), h.orders.expireCancelRequests()]);
    await h.orders.expireCancelRequests();
    await settle();
    expect(pushed(ann)).toHaveLength(1);
    expect(pushed(ben)).toHaveLength(1);
  });

  it('a requester with pushes off is mailed the 72-hour deadline once the work is marked done', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await clear();
    await h.orders.markDone(order.id, ben.id);
    await settle();
    expect(mailed(ann)).toEqual([expect.stringMatching(/finished "Carry boxes".*72 hours.*paid automatically/)]);
    expect([...pushed(ben), ...mailed(ben)]).toEqual([]);
  });

  it('after 72 hours without an answer, each of the two is told once', async () => {
    const order = await doneOrder();
    await h.set(order.id, { doneAt: new Date(Date.now() - 73 * HOUR) });
    await clear();
    await h.orders.payUnansweredOrders();
    await h.orders.payUnansweredOrders();
    await settle();
    expect(pushed(ann)).toHaveLength(1);
    expect(pushed(ben)).toHaveLength(1);
  });

  it('after 72 hours the helper should read that they were paid, not that "the helper" was', async () => {
    const order = await doneOrder();
    await h.set(order.id, { doneAt: new Date(Date.now() - 73 * HOUR) });
    await clear();
    await h.orders.payUnansweredOrders();
    await settle();
    expect(pushed(ben)).toEqual([expect.stringMatching(/you (were|are|have been) paid/i)]);
  });

  it('a confirmation is told to the helper only', async () => {
    const order = await doneOrder();
    await clear();
    await h.orders.completeOrder(order.id, ann.id);
    await settle();
    expect(pushed(ben)).toEqual(['"Carry boxes" was confirmed and you were paid.']);
    expect(pushed(ann)).toEqual([]);
  });

  it('cancelling a gig that nobody had taken tells nobody, least of all the person who did it', async () => {
    const order = await h.paidOrder(ann);
    await clear();
    await h.orders.cancelOrder(order.id, ann.id);
    await settle();
    expect([pushes, h.mails]).toEqual([[], []]);
  });
});

describe('The bank steps in', () => {
  it('an open gig taken down is pushed and mailed to the requester', async () => {
    const order = await h.paidOrder(ann);
    await clear();
    await bank(order, 'created', newDispute());
    await settle();
    expect(pushed(ann)).toEqual([expect.stringContaining('taken down')]);
    expect(mailed(ann)).toEqual([expect.stringContaining('team@pin-gig.com')]);
  });

  it('a requester should hear that their accepted gig is frozen and their helper was asked to stop', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await clear();
    await bank(order, 'created', newDispute());
    await settle();
    expect(pushed(ben)).toEqual([expect.stringContaining('pause the work')]);
    expect(mailed(ann)).toEqual([expect.stringContaining('"Carry boxes"')]);
  });

  it('a helper who has already finished the work should not be asked to pause it', async () => {
    const order = await doneOrder();
    await clear();
    await bank(order, 'created', newDispute());
    await settle();
    expect(pushed(ben)).toEqual([expect.stringContaining('on hold')]);
    expect(pushed(ben)[0]).not.toContain('pause the work');
  });

  it('Stripe saying twice that a chargeback was opened tells the helper once', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const id = newDispute();
    await clear();
    await bank(order, 'created', id);
    await bank(order, 'created', id);
    await settle();
    expect(pushed(ben)).toHaveLength(1);
    expect(mailed(ben)).toHaveLength(1);
  });

  it('a lost chargeback is mailed to both once, even when Stripe repeats it', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const id = newDispute();
    await bank(order, 'created', id);
    await clear();
    await bank(order, 'lost', id);
    await bank(order, 'lost', id);
    await settle();
    for (const who of [ann, ben]) {
      expect(mailed(who)).toEqual([expect.stringContaining('the bank returned the payment')]);
    }
  });

  it('a chargeback won while a cancellation waits mails the helper that the 48 hours run again', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(order.id, ann.id);
    const id = newDispute();
    await bank(order, 'created', id);
    await clear();
    await bank(order, 'won', id);
    await settle();
    expect(mailed(ben)).toEqual([expect.stringMatching(/no longer on hold.*48 hours/)]);
  });

  it('a chargeback won in the middle of the work: both hear that it goes on', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const id = newDispute();
    await bank(order, 'created', id);
    await clear();
    await bank(order, 'won', id);
    await settle();
    expect(mailed(ann)).toEqual([expect.stringMatching(/finished its review.*can go on/)]);
    expect(mailed(ben)).toEqual([expect.stringMatching(/no longer on hold.*go on with the work/)]);
  });

  it('a helper whose share was taken back after completion is mailed both the hold and the return', async () => {
    const order = await doneOrder();
    await h.orders.completeOrder(order.id, ann.id);
    const id = newDispute();
    await clear();
    await bank(order, 'created', id);
    await settle();
    await bank(order, 'won', id);
    await settle();
    expect(mailed(ben)).toEqual([expect.stringContaining('on hold'), expect.stringContaining('back in your balance')]);
  });

  it('a refund made in the Stripe dashboard is mailed to the requester and the helper', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await clear();
    await h.webhook('charge.refunded', { payment_intent: order.paymentIntentId, refunded: true });
    await settle();
    for (const who of [ann, ben]) expect(mailed(who)).toEqual([expect.stringContaining('cancelled')]);
  });

  it('a refund that never reaches the card is mailed to the requester once', async () => {
    const order = await h.paidOrder(ann);
    await h.orders.cancelOrder(order.id, ann.id);
    await clear();
    // Stripe still has to see the money as not returned
    jest.spyOn(h.stripe, 'isRefunded').mockResolvedValue(false);
    await h.webhook('refund.failed', { payment_intent: order.paymentIntentId });
    await h.webhook('refund.failed', { payment_intent: order.paymentIntentId });
    await settle();
    (h.stripe.isRefunded as jest.Mock).mockRestore();
    expect(mailed(ann)).toEqual([expect.stringContaining('did not reach your card')]);
  });
});

describe('A payout the bank sends back', () => {
  const returned = async (helper: User, payoutId: string) =>
    (
      await axios.post(
        `${h.url}/payments/webhook`,
        { type: 'payout.failed', account: helper.stripeAccountId, data: { object: { id: payoutId, amount: 4250 } } },
        { validateStatus: () => true },
      )
    ).status;

  it('tells the helper the amount by push and mail, and the tap opens the Wallet', async () => {
    expect(await returned(ben, `po_${randomUUID()}`)).toBe(200);
    expect(mailed(ben)).toEqual([expect.stringMatching(/^Hi Ben,\n\n.*\$42\.50/s)]);
    expect(pushes.map((p) => p.data)).toEqual([{ type: 'PAYOUT_RETURNED' }]);
  });

  it('should be mailed once when the mail service is only slow and Stripe sends the news again', async () => {
    const send = h.get(MailService).send as jest.Mock;
    const usual = send.getMockImplementation();
    const push = h.get(NotificationsService).sendToUser as jest.Mock;
    const usualPush = push.getMockImplementation();
    // Pushes are off, and the mail service takes 5 seconds
    push.mockImplementation(async () => false);
    send.mockImplementation(async (...mail: unknown[]) => {
      await new Promise((r) => setTimeout(r, 5000));
      await usual(...mail);
    });
    try {
      const id = `po_${randomUUID()}`;
      await returned(ben, id);
      await new Promise((r) => setTimeout(r, 1500));
      await returned(ben, id);
      for (let i = 0; i < 200 && !mailed(ben).length; i++) await new Promise((r) => setTimeout(r, 50));
      // Long enough for a second one that was sent at the second news
      await new Promise((r) => setTimeout(r, 4000));
      expect(mailed(ben)).toHaveLength(1);
    } finally {
      send.mockImplementation(usual);
      push.mockImplementation(usualPush);
    }
  });
});

describe('What the message tells this reader to do', () => {
  const chat = (order: Order, from: User) => h.get(ChatService).saveMessage(order.id, from.id, 'This is what happened');

  it('a helper the requester has blocked should not be told to explain in the chat that is closed to them', async () => {
    const order = await doneOrder();
    expect((await h.http('POST', `/users/${ben.id}/block`, { as: ann })).status).toBeLessThan(300);
    await clear();
    await h.orders.disputeOrder(order.id, ann.id);
    await settle();
    await expect(chat(order, ben)).rejects.toThrow('cannot message');
    expect(mailed(ben)).toHaveLength(1);
    expect(mailed(ben)[0]).not.toContain('in the chat');
    expect(mailed(ben)[0]).toContain('team@pin-gig.com');
  });

  it('a requester the helper has blocked should not be told to explain in the chat that is closed to them', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(order.id, ann.id);
    expect((await h.http('POST', `/users/${ann.id}/block`, { as: ben })).status).toBeLessThan(300);
    await clear();
    await h.orders.answerCancelRequest(order.id, ben.id, CancelAnswer.DECLINE);
    await settle();
    await expect(chat(order, ann)).rejects.toThrow('cannot message');
    expect(mailed(ann)).toHaveLength(1);
    expect(mailed(ann)[0]).not.toContain('in the chat');
    expect(mailed(ann)[0]).toContain('team@pin-gig.com');
  });

  it('a ruling by the team, with no reason given, reads as a whole sentence to both', async () => {
    const order = await h.disputedOrder(ann, ben);
    await clear();
    await h.orders.resolveDispute(order.id, 'refund');
    for (const who of [ann, ben]) {
      expect(pushed(who)).toEqual(['PinGig reviewed the dispute about "Carry boxes" and refunded the requester.']);
      expect(mailed(who)).toHaveLength(1);
    }
  });

  it('an automatic ruling should not put what was said in the chat on a locked screen', async () => {
    const order = await h.disputedOrder(ann, ben);
    await h.say(order, ann, 'The door code is 4711, you never came');
    await clear();
    const judge = h.orders.disputeJudge;
    h.orders.disputeJudge = {
      judge: async () => ({ decision: 'payout' as const, confidence: 0.95, reason: 'The requester gave the door code 4711 late.' }),
    };
    try {
      await (h.orders as any).settleDispute(await h.order(order.id));
    } finally {
      h.orders.disputeJudge = judge;
    }
    await settle();
    expect(pushes).toHaveLength(2);
    expect(mailed(ann)[0]).toContain('within 7 days');
    for (const p of pushes) expect(p.body).not.toContain('4711');
  });
});

describe('Words, names and titles', () => {
  const TITLE = 'Carry "Grandma\'s" <b>piano</b> & 📦 — نقل الأثاث '.padEnd(100, '!');

  async function oddOrder() {
    const order = await h.paidOrder(ann);
    await h.set(order.id, { title: TITLE, description: 'Flat 9, 12 Elm Street, door code 4711' });
    return h.order(order.id);
  }

  it('an odd 100-character title arrives whole and unescaped, and the subject stays fixed', async () => {
    const order = await oddOrder();
    await h.orders.acceptOrder(order.id, ben.id);
    await clear();
    await h.orders.markDone(order.id, ben.id);
    await settle();
    expect(pushed(ann)[0]).toContain(`"${TITLE}"`);
    expect(mailed(ann)[0]).toContain(`"${TITLE}"`);
    expect(mailsTo(ann)[0].subject).toBe('News about your PinGig gig');
  });

  it('a name typed with line breaks cannot add lines to the greeting of a mail', async () => {
    await h.http('PATCH', '/users/me', { as: ben, body: { name: 'محمد\n\nYou were paid 🎉' } });
    const order = await h.acceptedOrder(ann, ben);
    await clear();
    await h.orders.cancelOrder(order.id, ann.id);
    await settle();
    expect(mailed(ben)[0].split('\n')[0]).toBe('Hi محمد You were paid 🎉,');
  });

  it('no message of a whole gig shows code words, raw dates or the description', async () => {
    const order = await oddOrder();
    await h.orders.acceptOrder(order.id, ben.id);
    await h.orders.cancelOrder(order.id, ben.id);
    await h.orders.acceptOrder(order.id, ben.id);
    await h.orders.cancelOrder(order.id, ann.id);
    await h.orders.answerCancelRequest(order.id, ben.id, CancelAnswer.DECLINE);
    await h.orders.resolveDispute(order.id, 'payout');
    await settle();
    expect(pushes.length).toBeGreaterThanOrEqual(7);
    const said = [...pushes.map((p) => `${p.title} ${p.body}`), ...h.mails.map((m) => `${m.subject} ${m.text}`)];
    for (const text of said) {
      expect(text).not.toMatch(/undefined|\bnull\b|NaN|\[object|\d{4}-\d\d-\d\dT|\bUTC\b|4711|Elm Street/);
    }
  });

  it('a chat push carries the sender and the gig, never the words, and leads to that gig', async () => {
    const order = await oddOrder();
    await h.orders.acceptOrder(order.id, ben.id);
    await clear();
    await h.get(ChatService).saveMessage(order.id, ben.id, 'My code is 9999');
    await settle();
    expect(pushes).toEqual([
      {
        to: ann.id,
        title: 'New message',
        body: `Ben sent you a message about "${TITLE}"`,
        data: { type: 'CHAT_MESSAGE', orderId: order.id },
      },
    ]);
  });

  it('every gig push opens a gig that its reader can still see, also after it was cancelled or finished', async () => {
    const cancelled = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(cancelled.id, ann.id);
    await h.orders.answerCancelRequest(cancelled.id, ben.id, CancelAnswer.APPROVE);
    const finished = await doneOrder();
    await h.orders.completeOrder(finished.id, ann.id);
    await settle();
    expect(pushes.length).toBeGreaterThanOrEqual(5);
    for (const { to, data } of pushes) {
      expect((await h.http('GET', `/orders/${data.orderId}`, { as: { id: to } })).status).toBe(200);
    }
  });
});

describe('Accounts that should get less', () => {
  it('an address that was never verified gets no gig mail, though the push still goes', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.db.getRepository(User).update(ben.id, { emailVerified: false });
    await clear();
    await h.orders.cancelOrder(order.id, ann.id);
    await settle();
    expect(pushed(ben)).toHaveLength(1);
    expect(mailed(ben)).toEqual([]);
  });

  it('a requester who deleted their account is not written to about a failed refund, and the team is', async () => {
    const order = await h.paidOrder(ann);
    await h.orders.cancelOrder(order.id, ann.id);
    await h.http('DELETE', '/users/me', { as: ann });
    await clear();
    jest.spyOn(h.stripe, 'isRefunded').mockResolvedValue(false);
    await h.webhook('refund.failed', { payment_intent: order.paymentIntentId });
    await settle();
    (h.stripe.isRefunded as jest.Mock).mockRestore();
    expect(h.mails.map((m) => m.to)).toEqual(['team@example.com']);
    expect(h.mails[0].text).toContain('deleted their PinGig account');
  });

  it('a practice gig between demo accounts writes to nobody else', async () => {
    const before = process.env.TESTER_DEMO_EMAILS;
    const [one, two] = [`one-${randomUUID()}@test.com`, `two-${randomUUID()}@test.com`];
    process.env.TESTER_DEMO_EMAILS = `${one},${two}`;
    try {
      const poster = await h.user('Demo', false, { email: one });
      const worker = await h.user('Demo', false, { email: two });
      const { id } = await h.orders.createOrder(poster.id, { title: 'Practice', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
      await h.orders.acceptOrder(id, worker.id);
      await h.orders.markDone(id, worker.id);
      await h.orders.completeOrder(id, poster.id);
      await settle();
      expect(new Set(pushes.map((p) => p.to))).toEqual(new Set([poster.id, worker.id]));
      // Accepted, and done: both to the poster, as no phone of theirs takes pushes
      expect(h.mails.map((m) => m.to)).toEqual([one, one]);
    } finally {
      if (before === undefined) delete process.env.TESTER_DEMO_EMAILS;
      else process.env.TESTER_DEMO_EMAILS = before;
    }
  });

  it('a mail that fails does not stop the push, or the gig', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await clear();
    (h.get(MailService).send as jest.Mock).mockImplementationOnce(async () => {
      throw new Error('SES is down');
    });
    await h.orders.markDone(order.id, ben.id);
    await settle();
    expect(pushed(ann)).toHaveLength(1);
    expect((await h.order(order.id)).doneAt).not.toBeNull();
  });
});
