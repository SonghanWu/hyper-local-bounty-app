import { Order } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/** Stamps on the real server: whose gigs count, when, and who gets to see them. */
jest.setTimeout(60000);

let h: Harness;
let ann: User;
let ben: User;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());
beforeEach(async () => {
  [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
});

const stampsOf = async (as: User) => {
  const { status, body } = await h.http('GET', '/users/me/stamps', { as });
  expect(status).toBe(200);
  return body.stamps as Array<{ id: string; have: number; earnedAt: string | null; orderId: string | null }>;
};
const earned = async (as: User) => (await stampsOf(as)).filter((s) => s.earnedAt).map((s) => s.id);

it('needs a login', async () => {
  expect((await h.http('GET', '/users/me/stamps')).status).toBe(401);
});

it('comes with a finished gig and not before', async () => {
  const order = await h.acceptedOrder(ann, ben);
  expect(await earned(ben)).toEqual([]);
  await h.orders.completeOrder(order.id, ann.id);
  expect(await earned(ben)).toEqual(['first-favor', 'quick-start']);
  expect(await earned(ann)).toEqual(['first-ask']);
  expect((await stampsOf(ben))[0].orderId).toBe(order.id);
});

it('a gig paid an hour after it was written counts as posted when helpers could see it', async () => {
  const quick = await h.paidOrder(ann);
  const orders = h.db.getRepository(Order);
  await orders.update(quick.id, { createdAt: new Date(Date.now() - 3600_000) });
  await h.orders.acceptOrder(quick.id, ben.id);
  await h.orders.completeOrder(quick.id, ann.id);
  expect(await earned(ben)).toContain('quick-start');
  expect((await h.http('GET', `/orders/${quick.id}`, { as: ann })).body.order).not.toHaveProperty('paidAt');
});

it('gives nothing for a cancelled gig', async () => {
  const { id } = await h.paidOrder(ann);
  await h.orders.cancelOrder(id, ann.id);
  expect(await earned(ann)).toEqual([]);
});

it('counts gigs from before stamps, also without a completion time', async () => {
  const { id } = await h.completedOrder(ann, ben);
  await h.set(id, { completedAt: null as any });
  expect(await earned(ben)).toContain('first-favor');
});

it("says nothing about anyone else: no names, no ids but one's own gigs", async () => {
  await h.completedOrder(ann, ben);
  const text = JSON.stringify(await stampsOf(ben));
  expect(text).not.toContain(ann.id);
  expect(text).not.toContain('Ann');
  // and nobody meets Ben's stamps through a gig
  const { body } = await h.http('GET', `/orders/${(await stampsOf(ben))[0].orderId}`, { as: ann });
  expect(JSON.stringify(body)).not.toContain('stamp');
});
