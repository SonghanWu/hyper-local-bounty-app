import { randomUUID } from 'crypto';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';
import { LIMITS } from '../src/orders/fair-use';

// One person takes and cancels more here than anyone may (fair-use.e2e-spec.ts has the limits)
Object.assign(LIMITS, { gigsToDo: 1000, paidCancels: 1000 });

/**
 * Demo accounts move no money and each group sees only its own orders: App
 * Review accounts, shared tester accounts, and real users are kept apart.
 */
let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

const NYC = { latitude: 40.8075, longitude: -73.9626 };
const BERLIN = { latitude: 52.52, longitude: 13.405 };

async function account(email: string, name: string): Promise<User> {
  return h.db.getRepository(User).save({ name, email, password: 'not-a-hash', emailVerified: true });
}
const n = () => randomUUID().slice(0, 6);

let reviewA: User;
let reviewB: User;
let reviewC: User;
let testerA: User;
let testerB: User;
let real: User;

beforeAll(async () => {
  process.env.REVIEW_DEMO_EMAILS = `review_a_${n()}@test.com,review_b_${n()}@test.com,review_c_${n()}@test.com`;
  const [ra, rb, rc] = process.env.REVIEW_DEMO_EMAILS.split(',');
  reviewA = await account(ra, 'Review A');
  reviewB = await account(rb, 'Review B');
  reviewC = await account(rc, 'Review C');
  delete process.env.TESTER_DEMO_EMAILS; // the default pattern
  const t = Math.floor(Math.random() * 900) + 100;
  testerA = await account(`team+tester${t}@pin-gig.com`, 'Tester A');
  testerB = await account(`team+tester${t - 1}@pin-gig.com`, 'Tester B');
  real = await h.user('Real');
});
afterAll(() => {
  delete process.env.REVIEW_DEMO_EMAILS;
});

const post = (who: User, where = NYC, title = `Gig ${n()}`) =>
  h.http('POST', '/orders', { as: who, body: { title, rewardAmount: 15, ...where } });
const nearby = async (who: User, where = NYC) => {
  const r = await h.http('GET', `/orders/nearby?latitude=${where.latitude}&longitude=${where.longitude}&radius=2000`, { as: who });
  return (r.body.orders as Array<{ id: string }>).map((o) => o.id);
};

it('a tester posts a free order that only other testers see, from anywhere', async () => {
  const r = await post(testerA, NYC);
  expect(r.status).toBe(201);
  const order = r.body.order;
  expect(order).toMatchObject({ isDemo: true, demoGroup: 'tester', paymentStatus: 'NOT_REQUIRED' });

  expect(await nearby(testerB, BERLIN)).toContain(order.id);
  expect(await nearby(reviewB)).not.toContain(order.id);
  expect(await nearby(real)).not.toContain(order.id);
  expect((await h.http('GET', `/orders/${order.id}`, { as: reviewB })).status).toBe(404);
  expect((await h.http('GET', `/orders/${order.id}`, { as: real })).status).toBe(404);
  expect((await h.http('POST', `/orders/${order.id}/accept`, { as: reviewB })).status).toBe(400);
  expect((await h.http('POST', `/orders/${order.id}/accept`, { as: real })).status).toBe(400);
});

it('one that PinGig took down stays down', async () => {
  const { id } = (await post(testerA)).body.order;
  await h.orders.removeGig(id);
  const again = await h.http('PUT', `/orders/${id}`, { as: testerA, body: { title: 'Back again' } });
  expect(again).toMatchObject({ status: 400, body: { message: expect.stringContaining('PinGig took this gig down') } });
  expect(await nearby(testerB)).not.toContain(id);

  // Their own change of mind can still be undone
  const own = (await post(testerA)).body.order;
  await h.http('POST', `/orders/${own.id}/cancel`, { as: testerA });
  expect((await h.http('PUT', `/orders/${own.id}`, { as: testerA, body: { title: 'Back again' } })).status).toBe(200);
  expect(await nearby(testerB)).toContain(own.id);
});

it('App Review orders stay out of testers’ reach, and keep the distance limit', async () => {
  const order = (await post(reviewA, NYC)).body.order;
  expect(order).toMatchObject({ isDemo: true, demoGroup: 'review' });
  expect(await nearby(reviewB)).toContain(order.id);
  expect(await nearby(reviewB, BERLIN)).not.toContain(order.id);
  expect(await nearby(testerB)).not.toContain(order.id);
  expect((await h.http('GET', `/orders/${order.id}`, { as: testerB })).status).toBe(404);
  expect((await h.http('POST', `/orders/${order.id}/accept`, { as: testerB })).status).toBe(400);
});

it('review orders from before groups existed still belong to App Review', async () => {
  const order = (await post(reviewA)).body.order;
  await h.set(order.id, { demoGroup: null });
  expect(await nearby(reviewB)).toContain(order.id);
  expect(await nearby(testerB)).not.toContain(order.id);
  expect((await h.http('POST', `/orders/${order.id}/accept`, { as: testerB })).status).toBe(400);
});

it('testers never see or take real orders', async () => {
  const order = await h.paidOrder(real);
  expect(await nearby(testerB, { latitude: 40.8, longitude: -73.9 })).not.toContain(order.id);
  expect((await h.http('POST', `/orders/${order.id}/accept`, { as: testerB })).status).toBe(400);
});

it('two testers go through a whole gig, chat included, and no money moves', async () => {
  const order = (await post(testerA, BERLIN)).body.order;
  expect((await h.http('POST', `/orders/${order.id}/accept`, { as: testerB })).status).toBe(201);
  await h.say(await h.order(order.id), testerB, 'On my way');
  const chat = await h.http('GET', `/chat/${order.id}/messages`, { as: testerA });
  expect(chat.status).toBe(200);
  expect((await h.http('POST', `/orders/${order.id}/mark-done`, { as: testerB })).status).toBe(201);
  expect((await h.http('POST', `/orders/${order.id}/complete`, { as: testerA })).status).toBe(201);
  const done = await h.order(order.id);
  // Shown as paid out in the demo wallets, but nothing was charged or sent
  expect(done).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID_OUT', stripeTransferId: null, paymentIntentId: null });
  expect(h.transfersFor(done)).toHaveLength(0);
});

it('what is said about the money of a practice gig says that none moves, in the app, by push and by mail', async () => {
  const said: string[] = [];
  const spies = [jest.spyOn((h.orders as any).locationGateway, 'sendOrderAcceptedNotification').mockImplementation((_: any, { message }: any) => void said.push(message)), jest.spyOn((h.orders as any).notificationsService, 'sendToUser').mockImplementation(async (...args: any[]) => void said.push(args[2]))];
  const before = h.mails.length;
  const taken = async () => {
    const { order } = (await post(testerA, NYC, 'Paid dog walk')).body;
    expect((await h.http('POST', `/orders/${order.id}/accept`, { as: testerB })).status).toBe(201);
    return order.id;
  };
  const done = await taken();
  await h.http('POST', `/orders/${done}/mark-done`, { as: testerB });
  await h.http('POST', `/orders/${done}/complete`, { as: testerA });
  const off = await taken();
  await h.http('POST', `/orders/${off}/cancel`, { as: testerA });
  await h.http('POST', `/orders/${off}/cancel-request/approve`, { as: testerB });
  expect((await h.order(off)).status).toBe('CANCELLED');
  // Ruled on by PinGig: the push leaves out the reason, and is written apart from the mail
  const argued = await taken();
  await h.http('POST', `/orders/${argued}/mark-done`, { as: testerB });
  await h.http('POST', `/orders/${argued}/dispute`, { as: testerA });
  await h.orders.resolveDispute(argued, 'refund', 'It was not done.');
  await new Promise((r) => setTimeout(r, 500));
  spies.forEach((spy) => spy.mockRestore());
  const mailed = h.mails.slice(before).filter((m) => m.subject.startsWith('News')).map((m) => m.text);
  const aboutMoney = (text: string) => /paid|payment|refund|reward/i.test(text.replace(/".*"/g, ''));
  expect(said.filter(aboutMoney).length).toBeGreaterThanOrEqual(4);
  expect([...said, ...mailed].filter((text) => aboutMoney(text) !== text.includes('practice gig'))).toEqual([]);
});

it('nobody can lock the others out of a shared tester account', async () => {
  const pw = await h.http('PATCH', '/users/me', {
    as: testerA,
    body: { currentPassword: 'x', newPassword: 'NewPassword123' },
  });
  expect(pw.status).toBe(403);
  expect((await h.http('DELETE', '/users/me', { as: testerA })).status).toBe(403);
  expect((await h.http('POST', '/payments/connect/onboard', { as: testerA })).status).toBe(403);
  expect(await h.db.getRepository(User).findOneBy({ id: testerA.id })).toBeTruthy();

  // Changing the display name is still fine
  expect((await h.http('PATCH', '/users/me', { as: testerA, body: { name: 'Tester Ann' } })).status).toBe(200);
});

it('demo wallets show payouts as ready, and setting up real payouts is refused', async () => {
  for (const who of [reviewA, reviewB, testerA]) {
    const st = await h.http('GET', '/payments/connect/status', { as: who });
    expect(st.status).toBe(200);
    expect(st.body).toMatchObject({ connected: true, payoutsEnabled: true, detailsSubmitted: true, demo: true });
    const ob = await h.http('POST', '/payments/connect/onboard', { as: who });
    expect(ob.status).toBe(403);
    expect(ob.body.message).toMatch(/demo account/);
  }
  const st = await h.http('GET', '/payments/connect/status', { as: real });
  expect(st.status).toBe(200);
  expect(st.body.demo).toBeUndefined();
});

it('one App Review account can’t lock the next reviewer out: no new password, and a deleted one starts afresh', async () => {
  const r = await h.http('PATCH', '/users/me', { as: reviewA, body: { currentPassword: 'x', newPassword: 'NewPassword123' } });
  expect(r.status).toBe(403);
  const users = h.db.getRepository(User);
  const before = await users.findOneBy({ email: reviewC.email });
  expect((await h.http('DELETE', '/users/me', { as: reviewC })).status).toBe(200);
  expect((await users.findOneBy({ id: reviewC.id })).email).toBeNull();
  const fresh = await users.findOneBy({ email: before.email });
  expect(fresh.id).not.toBe(before.id);
  expect([fresh.password, fresh.name, fresh.emailVerified]).toEqual([before.password, before.name, true]);
});

it('a shared tester account can’t be taken over through a password reset', async () => {
  const before = h.mails.length;
  const asked = await h.http('POST', '/auth/forgot-password', { body: { email: testerB.email } });
  expect(asked.status).toBe(200);
  expect(asked.body.devResetCode).toBeUndefined();
  expect(h.mails.slice(before).filter((m) => m.to === testerB.email)).toHaveLength(0);

  // Even with a code planted in the database, the reset is refused
  await h.db.getRepository(User).update(testerB.id, { passwordResetCodeHash: 'x', passwordResetSentAt: new Date() });
  const reset = await h.http('POST', '/auth/reset-password', {
    body: { email: testerB.email, code: '12345678', newPassword: 'NewPassword123' },
  });
  expect(reset.status).toBe(400);
  const after = await h.db.getRepository(User).findOneByOrFail({ id: testerB.id });
  expect(after.password).toBe('not-a-hash');
});

it('whoever tries the app can take as many practice gigs as they like, and cancel as many', async () => {
  LIMITS.gigsToDo = 5;
  LIMITS.paidCancels = 3;
  const ids: string[] = [];
  for (let i = 0; i < 7; i++) ids.push((await post(testerA, NYC)).body.order.id);
  for (const id of ids) expect((await h.http('POST', `/orders/${id}/accept`, { as: testerB })).status).toBe(201);
  for (let i = 0; i < 4; i++) {
    const { id } = (await post(testerA, NYC)).body.order;
    expect((await h.http('POST', `/orders/${id}/cancel`, { as: testerA })).status).toBe(201);
  }
  expect((await post(testerA, NYC)).status).toBe(201);
});
