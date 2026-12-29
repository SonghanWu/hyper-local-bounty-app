import { NotificationsService } from '../src/notifications/notifications.service';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';

/** People who try to get something out of the rules. */
let h: Harness;
let ann: User;
let ben: User;
let pushes: string[];
jest.setTimeout(30000);

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async (to) => {
    pushes.push(to);
  });
});
afterAll(() => h.stop());
beforeEach(async () => {
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
  h.mails.length = 0;
  pushes = [];
});

const act = (as: User, method: string, path: string, body: unknown = {}) =>
  h.http(method, path, { as, body }).then((r) => r.status);
const until = async (what: () => boolean) => {
  for (let i = 0; i < 100 && !what(); i++) await new Promise((r) => setTimeout(r, 50));
  return what();
};
const heard = (user: User) =>
  until(() => pushes.includes(user.id) && h.mails.some((m) => m.to === user.email));

describe('Shutting the other person out', () => {
  it('a blocked helper still hears of the cancellation and of the report of a problem, and can answer', async () => {
    const asked = await h.acceptedOrder(ann, ben);
    const done = await h.acceptedOrder(ann, ben);
    expect(await act(ben, 'POST', `/orders/${done.id}/mark-done`)).toBe(201);
    expect(await act(ann, 'POST', `/users/${ben.id}/block`)).toBe(200);
    h.mails.length = 0;
    pushes = [];
    expect(await act(ann, 'POST', `/orders/${asked.id}/cancel`)).toBe(201);
    expect(await heard(ben)).toBe(true);
    expect(await act(ben, 'GET', `/orders/${asked.id}`)).toBe(200);
    expect(await act(ben, 'POST', `/orders/${asked.id}/cancel-request/decline`)).toBe(201);
    h.mails.length = 0;
    expect(await act(ann, 'POST', `/orders/${done.id}/dispute`)).toBe(201);
    expect(await heard(ben)).toBe(true);
    expect(h.refundsFor(asked).length + h.refundsFor(done).length).toBe(0);
  });

  it('a helper who marks done at once and blocks the requester: they hear of it and can still object', async () => {
    const gig = await h.acceptedOrder(ann, ben);
    expect(await act(ben, 'POST', `/users/${ann.id}/block`)).toBe(200);
    expect(await act(ben, 'POST', `/orders/${gig.id}/mark-done`)).toBe(201);
    expect(await heard(ann)).toBe(true);
    await h.set(gig.id, { doneAt: new Date(Date.now() - 71 * HOUR) });
    await h.orders.payUnansweredOrders();
    expect(h.transfersFor(gig)).toEqual([]);
    expect(await act(ann, 'POST', `/orders/${gig.id}/dispute`)).toBe(201);
  });
});

describe('Deleting an account to get away', () => {
  it('neither side can leave while a problem or a cancellation is open', async () => {
    const disputed = await h.disputedOrder(ann, ben);
    for (const who of [ann, ben]) expect(await act(who, 'DELETE', '/users/me')).toBe(400);
    expect((await h.order(disputed.id)).disputedAt).not.toBeNull();
  });

  it('a helper who is paid and leaves at once still loses the money to a chargeback, not to their bank', async () => {
    const gig = await h.completedOrder(ann, ben, 40);
    expect(await act(ben, 'DELETE', '/users/me')).toBe(200);
    const bank = { id: `dp_${gig.id}`, payment_intent: gig.paymentIntentId };
    expect(await h.webhook('charge.dispute.created', bank)).toBe(200);
    expect(h.stripe.reversals.filter((r) => r.orderId === gig.id)).toHaveLength(1);
  });

  it('a requester who confirms, leaves and then asks the bank: the helper is told the money is on hold', async () => {
    const gig = await h.completedOrder(ann, ben, 40);
    expect(await act(ann, 'DELETE', '/users/me')).toBe(200);
    h.mails.length = 0;
    await h.webhook('charge.dispute.created', { id: `dp_${gig.id}`, payment_intent: gig.paymentIntentId });
    expect(await until(() => h.mails.some((m) => m.to === ben.email && m.text.includes('on hold')))).toBe(true);
    expect(h.teamMails('chargeback opened')).toHaveLength(1);
  });
});
