import { randomUUID } from 'crypto';
import { io, Socket } from 'socket.io-client';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/**
 * Phones keep older builds for a while. These send exactly what the first store
 * build (commit 8b2fab3) and the build of PR 22 send, and look for every field
 * those builds read.
 */
let h: Harness;
const open: Socket[] = [];
const PLACE = { latitude: 52.1, longitude: 5.1 };
const nearbyPath = `/orders/nearby?latitude=${PLACE.latitude}&longitude=${PLACE.longitude}&radius=1000`;

beforeAll(async () => {
  process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_fake'; // the old builds give up without one
  h = await Harness.start();
});
afterEach(() => open.splice(0).forEach((s) => s.disconnect()));
afterAll(() => h.stop());

/** The old builds: websocket only, the token given once. */
async function connect(namespace: '' | '/chat', token: string) {
  const socket = io(h.url + namespace, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
  open.push(socket);
  await new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(null));
    socket.once('connect_error', reject);
  });
  return socket;
}
const ask = (socket: Socket, event: string, data: object) => socket.timeout(3000).emitWithAck(event, data);
const next = (socket: Socket, event: string) => new Promise<any>((resolve) => socket.once(event, resolve));

/** Sign up and confirm the email, as the old screens do. */
async function signUp(name: string) {
  const email = `${name.toLowerCase()}_${randomUUID().slice(0, 8)}@test.com`;
  const password = 'Sunny123day';
  const r = await h.http('POST', '/auth/register', { body: { name, email, password } });
  expect(r.status).toBe(201);
  const { token, user } = r.body;
  const sent = await h.http('POST', '/auth/resend-verification', { token });
  const code = sent.body.devVerificationCode ?? r.body.devVerificationCode;
  if (!user.emailVerified && code) await h.http('POST', '/auth/verify-email', { token, body: { code } });
  return { token, user, email, password };
}

const oldPost = (title = 'Walk the dog') => ({ title, description: '', rewardAmount: 20, ...PLACE });

it('sign-up, profile, wallet, payout status, report and deletion answer as the old builds expect', async () => {
  const ann = await signUp('Ann');
  const profile = { id: expect.any(String), name: 'Ann', email: ann.email };
  expect(ann.user).toMatchObject(profile);
  const login = await h.http('POST', '/auth/login', { body: { identifier: ann.email, password: ann.password } });
  expect(login.body).toMatchObject({ token: expect.any(String), user: { ...profile, rating: expect.anything() } });
  const me = await h.http('GET', '/users/me', { token: ann.token });
  expect(me.body).toMatchObject({ success: true, user: { ...profile, notificationRadius: 2000 } });
  const saved = await h.http('PATCH', '/users/me', { token: ann.token, body: { name: 'Anna', notificationRadius: 500 } });
  expect(saved.body).toMatchObject({ success: true, user: { name: 'Anna', notificationRadius: 500 } });

  const dan = await h.user('Dan', false);
  const balance = await h.http('GET', '/wallet/balance', { as: dan });
  expect(balance.body).toMatchObject({ success: true, balance: 100 });
  const history = await h.http('GET', '/wallet/transactions?limit=50', { as: dan });
  expect(history.body).toMatchObject({ success: true, transactions: [] });

  const before = await h.http('GET', '/payments/connect/status', { as: dan });
  expect(before.body).toMatchObject({ connected: false, payoutsEnabled: false, detailsSubmitted: false });
  const link = await h.http('POST', '/payments/connect/onboard', { as: dan });
  expect(link.body.url).toEqual(expect.any(String));

  const report = await h.http('POST', '/reports', { as: dan, body: { reportedUserId: randomUUID(), reason: 'SPAM' } });
  expect(report.body.success).toBe(true);
  expect((await h.http('DELETE', '/users/me', { as: dan })).body.success).toBe(true);
});

it('posting without an id and paying by the payment sheet works, then the gig shows up nearby', async () => {
  const ann = await signUp('Ann');
  const ben = await h.user('Ben');
  const config = await h.http('GET', '/payments/config');
  expect(config.body).toMatchObject({ enabled: true, platformFeePercentage: 15, minRewardUsd: expect.any(Number) });
  const posted = await h.http('POST', '/orders', { token: ann.token, body: oldPost() });
  expect(posted.body).toMatchObject({ success: true, order: { id: expect.any(String), paymentStatus: 'REQUIRES_PAYMENT' } });
  const { id } = posted.body.order;

  const sheet = await h.http('POST', `/payments/orders/${id}/payment-sheet`, { token: ann.token });
  expect(sheet.status).toBe(200);
  for (const key of ['paymentIntentClientSecret', 'customerId', 'customerEphemeralKeySecret']) {
    expect(sheet.body[key]).toEqual(expect.any(String));
  }
  expect(sheet.body.publishableKey).toBe('pk_test_fake');
  const { paymentIntentId } = await h.order(id);
  await h.webhook('payment_intent.succeeded', { id: paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } });

  const near = await h.http('GET', nearbyPath, { as: ben });
  expect(near.body.success).toBe(true);
  const listed = near.body.orders.find((o) => o.id === id);
  expect(listed).toMatchObject({ title: 'Walk the dog', status: 'PENDING', distance: expect.any(Number) });
  for (const key of ['rewardAmount', 'latitude', 'longitude', 'createdAt', 'description']) {
    expect(listed).toHaveProperty(key);
  }
});

it('accepting twice, completing and both people’s lists keep the old shape', async () => {
  const ann = await h.user('Ann');
  const ben = await h.user('Ben');
  const { id } = await h.paidOrder(ann);
  const first = await h.http('POST', `/orders/${id}/accept`, { as: ben });
  const again = await h.http('POST', `/orders/${id}/accept`, { as: ben });
  expect([first.body.success, again.body.success]).toEqual([true, true]);

  const detail = await h.http('GET', `/orders/${id}`, { as: ben });
  expect(detail.body.order).toMatchObject({
    status: 'ACCEPTED',
    paymentStatus: 'PAID',
    requester: { id: ann.id, name: 'Ann' },
    helper: { id: ben.id, name: 'Ben' },
  });
  for (const key of ['title', 'description', 'rewardAmount', 'latitude', 'longitude', 'createdAt', 'acceptedAt']) {
    expect(detail.body.order).toHaveProperty(key);
  }
  const done = await h.http('POST', `/orders/${id}/complete`, { as: ann });
  expect(done.body).toMatchObject({ success: true, order: { status: 'COMPLETED', completedAt: expect.any(String) } });
  for (const who of [ann, ben]) {
    const mine = await h.http('GET', '/orders/my-orders', { as: who });
    expect(mine.body.success).toBe(true);
    expect(mine.body.orders[0]).toMatchObject({
      id,
      status: 'COMPLETED',
      paymentStatus: 'PAID_OUT',
      requester: { id: ann.id, name: 'Ann' },
      helper: { id: ben.id, name: 'Ben' },
    });
  }
});

it('chat without message ids: live, history, and the next person’s view', async () => {
  const ann = await h.user('Ann');
  const ben = await h.user('Ben');
  const order = await h.acceptedOrder(ann, ben);
  const [a, b] = [await connect('/chat', h.token(ann)), await connect('/chat', h.token(ben))];
  expect(await ask(a, 'join_chat', { orderId: order.id })).toMatchObject({ success: true });
  expect(await ask(b, 'join_chat', { orderId: order.id })).toMatchObject({ success: true });
  const heard = next(b, 'new_message');
  const sent = await ask(a, 'send_message', { orderId: order.id, message: 'On my way' });
  expect(sent.error).toBeUndefined();
  const shape = { id: expect.any(String), senderId: ann.id, senderName: 'Ann', message: 'On my way', createdAt: expect.any(String) };
  expect(await heard).toMatchObject(shape);
  // The same words twice are two messages
  await ask(a, 'send_message', { orderId: order.id, message: 'On my way' });
  const history = await h.http('GET', `/chat/${order.id}/messages`, { as: ben });
  expect(history.body.messages).toHaveLength(2);
  expect(history.body.messages[0]).toMatchObject(shape);
  a.emit('leave_chat', { orderId: order.id });
});

it('location, order updates, push token, log out and log in again', async () => {
  const ann = await h.user('Ann');
  const ben = await h.user('Ben');
  const pushToken = `ExponentPushToken[${randomUUID()}]`;
  const saveToken = () => h.http('POST', '/users/push-token', { as: ann, body: { expoPushToken: pushToken } });
  expect((await saveToken()).body.success).toBe(true);

  const live = await connect('', h.token(ann));
  expect(await ask(live, 'update_location', PLACE)).toMatchObject({ success: true });
  const { id } = await h.paidOrder(ann);
  const update = next(live, 'order_accepted');
  await h.orders.acceptOrder(id, ben.id);
  expect(await update).toMatchObject({ orderId: id, message: expect.stringContaining('Ben') });

  expect(await ask(live, 'logout', {})).toMatchObject({ success: true });
  const stored = () => h.db.getRepository(User).findOneByOrFail({ id: ann.id });
  expect((await stored()).pushNotificationsEnabled).toBe(false);
  await saveToken();
  expect(await stored()).toMatchObject({ pushNotificationsEnabled: true, expoPushToken: pushToken });
});

it('confirming never pays a helper who took over after the gig page was last read', async () => {
  const ann = await h.user('Ann');
  const ben = await h.user('Ben');
  const cleo = await h.user('Cleo');
  const { id } = await h.acceptedOrder(ann, ben);
  const page = () => h.http('GET', `/orders/${id}`, { as: ann });
  const confirm = () => h.http('POST', `/orders/${id}/complete`, { as: ann }); // no body
  expect((await page()).body.order.helper.name).toBe('Ben');

  // Ann's phone misses this and still shows Ben
  expect((await h.http('POST', `/orders/${id}/cancel`, { as: ben })).body.success).toBe(true);
  await h.orders.acceptOrder(id, cleo.id);

  const early = await confirm();
  expect(early.status).toBe(400);
  expect(early.body.message).toBe('Someone else is helping with this gig now. See who it is before you confirm.');
  expect(await h.order(id)).toMatchObject({ status: 'ACCEPTED', paymentStatus: 'PAID', helperId: cleo.id });

  // The old app shows those words and reads the gig again
  expect((await page()).body.order.helper.name).toBe('Cleo');
  expect((await confirm()).body).toMatchObject({ success: true, order: { status: 'COMPLETED', helper: { id: cleo.id } } });
});
