import { NotificationsService } from '../src/notifications/notifications.service';
import { CancelAnswer } from '../src/orders/orders.service';
import { LocationGateway } from '../src/location/location.gateway';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';

let h: Harness;
let requester: User;
let helper: User;
let pushes: Array<{ to: string; body: string }>;
let events: Array<{ to: string; status?: string; data: any }>;

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async (to, _title, body) => {
    pushes.push({ to, body });
  });
  const gateway = h.get(LocationGateway);
  const send = gateway.sendOrderAcceptedNotification.bind(gateway);
  jest.spyOn(gateway, 'sendOrderAcceptedNotification').mockImplementation((to, data) => {
    events.push({ to, status: data.status, data });
    send(to, data);
  });
});
afterAll(() => h.stop());
beforeEach(async () => {
  requester = await h.user('Ann', false);
  helper = await h.user('Ben');
  await clear();
});

/** Emails go out in the background. */
const settle = () => new Promise((r) => setTimeout(r, 150));
async function clear() {
  await settle();
  h.mails.length = 0;
  pushes = [];
  events = [];
}
const pushesTo = (user: User) => pushes.filter((p) => p.to === user.id).map((p) => p.body);
const eventsTo = (user: User) => events.filter((e) => e.to === user.id);
const mailsTo = (user: User) => h.mails.filter((m) => m.to === user.email);

describe('Each step reaches the person who did not take it', () => {
  it('the requester gets a push when a helper takes the gig', async () => {
    const order = await h.paidOrder(requester);
    await clear();
    await h.orders.acceptOrder(order.id, helper.id);
    await settle();
    expect(eventsTo(requester)).toHaveLength(1);
    expect(pushesTo(requester)).toHaveLength(1);
  });

  it('a requester whose phone gets no push hears by mail that someone took the gig, and only then', async () => {
    const users = h.db.getRepository(User);
    const reachable = { pushNotificationsEnabled: true, expoPushToken: `ExponentPushToken[${requester.id}]` };
    for (const [phone, mails] of [[reachable, 0], [{ expoPushToken: null }, 1], [{ ...reachable, pushNotificationsEnabled: false }, 1]] as const) {
      await users.update(requester.id, phone);
      const order = await h.paidOrder(requester);
      await clear();
      await h.orders.acceptOrder(order.id, helper.id);
      await settle();
      expect(mailsTo(requester).map((m) => m.text)).toEqual(Array(mails).fill(expect.stringContaining('Ben accepted "Carry boxes".')));
    }
  });

  it('the helper gets a push when the requester confirms and pays', async () => {
    const order = await h.acceptedOrder(requester, helper);
    await h.orders.markDone(order.id, helper.id);
    await clear();
    await h.orders.completeOrder(order.id, requester.id);
    await settle();
    expect(eventsTo(helper)).toHaveLength(1);
    expect(pushesTo(helper)).toHaveLength(1);
  });

  it('both are told when the team settles a dispute in the helper’s favor', async () => {
    const order = await h.disputedOrder(requester, helper);
    await clear();
    await h.orders.resolveDispute(order.id, 'payout');
    await settle();
    expect(pushesTo(helper)).toHaveLength(1);
    expect(pushesTo(requester)).toHaveLength(1);
  });

  it.each([
    ['agrees to cancel', async (id: string) => {
      await h.orders.cancelOrder(id, requester.id);
      await clear();
      await h.orders.answerCancelRequest(id, helper.id, CancelAnswer.APPROVE);
    }, 'reward refunded'],
    ['gives up in a dispute', async (id: string) => {
      await h.orders.markDone(id, helper.id);
      await h.orders.disputeOrder(id, requester.id);
      await clear();
      await h.orders.cancelOrder(id, helper.id);
    }, 'reward refunded'],
    ['withdraws while the bank looks at the payment', async (id: string) => {
      const { paymentIntentId } = await h.order(id);
      await h.webhook('charge.dispute.created', { id: `dp_${id}`, payment_intent: paymentIntentId, amount: 2000, status: 'needs_response' });
      await clear();
      await h.orders.cancelOrder(id, helper.id);
    }, 'decides about the refund'],
  ])('the requester gets a push and a mail when the helper %s', async (_, leave, words) => {
    const order = await h.acceptedOrder(requester, helper);
    await leave(order.id);
    await settle();
    expect(pushesTo(requester)).toEqual([expect.stringContaining(words)]);
    expect(mailsTo(requester)).toEqual([expect.objectContaining({ text: expect.stringContaining(words) })]);
    expect(mailsTo(helper)).toEqual([]);
  });

  it('a declined cancellation is emailed, as the requester has 24 hours to explain', async () => {
    const order = await h.acceptedOrder(requester, helper);
    await h.orders.cancelOrder(order.id, requester.id);
    await clear();
    await h.orders.answerCancelRequest(order.id, helper.id, CancelAnswer.DECLINE);
    await settle();
    expect(pushesTo(requester)[0]).toContain('within 24 hours');
    expect(mailsTo(requester)).toHaveLength(1);
  });

  it('a helper told to pause for a chargeback is told when to go on', async () => {
    const order = await h.acceptedOrder(requester, helper);
    const bank = (type: string, extra = {}) =>
      h.webhook(type, { id: 'dp_told', payment_intent: order.paymentIntentId, ...extra });
    await clear();
    await bank('charge.dispute.created');
    await settle();
    expect(pushesTo(helper)[0]).toContain('pause the work');
    await clear();
    await bank('charge.dispute.closed', { status: 'won' });
    await settle();
    expect(pushesTo(helper)).toHaveLength(1);
  });

  it('a dispute refunded automatically sends each person one push, not two', async () => {
    const order = await h.disputedOrder(requester, helper);
    await h.say(order, requester, '[fake:refund]');
    await clear();
    await h.orders.settleDisputes();
    await settle();
    expect(pushesTo(requester)).toHaveLength(1);
    expect(pushesTo(helper)).toHaveLength(1);
  });
});

describe('A sweep and a person at the same moment', () => {
  it('72 hours run out as the requester confirms: the helper hears of one payment', async () => {
    const order = await h.acceptedOrder(requester, helper);
    await h.orders.markDone(order.id, helper.id);
    await h.set(order.id, { doneAt: new Date(Date.now() - 73 * HOUR) });
    await clear();
    await Promise.allSettled([h.orders.payUnansweredOrders(), h.orders.completeOrder(order.id, requester.id)]);
    await settle();
    expect(eventsTo(helper).filter((e) => e.status === 'COMPLETED')).toHaveLength(1);
    expect(h.transfersFor(order)).toHaveLength(1);
  });

  it('48 hours run out as the helper agrees: the requester hears of one refund', async () => {
    const order = await h.acceptedOrder(requester, helper);
    await h.orders.cancelOrder(order.id, requester.id);
    await h.set(order.id, { cancelRequestedAt: new Date(Date.now() - 49 * HOUR) });
    await clear();
    await Promise.allSettled([
      h.orders.expireCancelRequests(),
      h.orders.answerCancelRequest(order.id, helper.id, CancelAnswer.APPROVE),
    ]);
    await settle();
    expect(pushesTo(requester)).toHaveLength(1);
    expect(h.refundsFor(order)).toHaveLength(1);
  });
});

describe('What the messages give away', () => {
  it('a whole dispute reaches only the two people, without the other’s contact details', async () => {
    const stranger = await h.user('Eve');
    const order = await h.disputedOrder(requester, helper);
    await h.say(order, helper, '[fake:payout]');
    await h.orders.settleDisputes();
    await settle();

    expect([...pushesTo(stranger), ...eventsTo(stranger), ...mailsTo(stranger)]).toEqual([]);
    for (const [me, other] of [
      [requester, helper],
      [helper, requester],
    ]) {
      const told = JSON.stringify([pushesTo(me), eventsTo(me), mailsTo(me)]);
      expect(told).not.toContain(other.email);
      expect(told).not.toContain(other.stripeAccountId ?? order.paymentIntentId);
    }
  });
});
