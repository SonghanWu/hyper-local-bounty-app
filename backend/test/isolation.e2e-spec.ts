import { randomUUID } from 'crypto';
import { io, Socket } from 'socket.io-client';
import { NotificationsService } from '../src/notifications/notifications.service';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/**
 * Who must not meet whom: demo accounts and real people, people who blocked
 * each other, and deleted accounts. Search, detail and accept across demo
 * groups are in demo-accounts; this covers the other ways two people can meet.
 */
let h: Harness;
let pushedTo: string[];
const open: Socket[] = [];

beforeAll(async () => {
  h = await Harness.start();
  const { expo } = h.get(NotificationsService) as any;
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(expo, 'sendPushNotificationsAsync').mockImplementation(async (messages: any[]) => {
    pushedTo.push(...messages.map((m) => m.to));
    return [];
  });
});
afterAll(() => {
  delete process.env.TESTER_DEMO_EMAILS;
  return h.stop();
});
beforeEach(async () => {
  await h.db.getRepository(User).update({ pushNotificationsEnabled: true }, { pushNotificationsEnabled: false });
  pushedTo = [];
});
afterEach(async () => {
  open.splice(0).forEach((s) => s.disconnect());
  await pause();
});

const pause = () => new Promise((resolve) => setTimeout(resolve, 150));
const WHERE = { latitude: 40.8, longitude: -73.9 };

async function connect(namespace: '' | '/chat', user: User) {
  const socket = io(h.url + namespace, { auth: { token: h.token(user) }, reconnection: false, forceNew: true });
  open.push(socket);
  await new Promise((resolve) => {
    socket.once('connect', () => resolve(null));
    socket.once('connect_error', resolve);
  });
  return socket;
}
const ask = (socket: Socket, event: string, data: unknown) => socket.timeout(3000).emitWithAck(event, data);

async function tester(name: string) {
  const email = `tester_${randomUUID().slice(0, 8)}@test.com`;
  process.env.TESTER_DEMO_EMAILS = [process.env.TESTER_DEMO_EMAILS, email].filter(Boolean).join(',');
  return h.user(name, false, { email });
}

/** On the map right now, with push turned on. */
async function phone(user: User) {
  await h.db.getRepository(User).update(user.id, {
    expoPushToken: `ExponentPushToken[${user.id}]`,
    pushNotificationsEnabled: true,
    lastLatitude: WHERE.latitude,
    lastLongitude: WHERE.longitude,
    lastLocationUpdatedAt: new Date(),
  });
  const socket = await connect('', user);
  expect(await ask(socket, 'update_location', WHERE)).toMatchObject({ success: true });
  return socket;
}

const block = (who: User, whom: User) => h.http('POST', `/users/${whom.id}/block`, { as: who });

it('nobody can look up who is nearby', async () => {
  const socket = await phone(await h.user('Ann'));
  await expect(socket.timeout(500).emitWithAck('get_nearby_users', { ...WHERE, radius: 1000 })).rejects.toThrow();
});

describe('Demo and real accounts', () => {
  it('a new real gig is not pushed to demo accounts nearby', async () => {
    const [poster, neighbour, demo] = [await h.user('Ann'), await h.user('Ned'), await tester('Tess')];
    await phone(neighbour);
    await phone(demo);
    await h.paidOrder(poster);
    await pause();
    expect(pushedTo).toContain(`ExponentPushToken[${neighbour.id}]`);
    expect(pushedTo).not.toContain(`ExponentPushToken[${demo.id}]`);
  });

  it('a new demo gig is pushed to demo accounts nearby, and to nobody else', async () => {
    const [poster, near, real] = [await tester('Ta'), await tester('Tb'), await h.user('Real')];
    await phone(near);
    await phone(real);
    await h.http('POST', '/orders', { as: poster, body: { title: 'Demo', rewardAmount: 15, ...WHERE } });
    await pause();
    expect(pushedTo).toEqual([`ExponentPushToken[${near.id}]`]);
  });

  it('a real person can’t get into a demo gig’s chat', async () => {
    const [a, b, real] = [await tester('Ta'), await tester('Tb'), await h.user('Real')];
    const posted = await h.http('POST', '/orders', { as: a, body: { title: 'Demo', rewardAmount: 15, ...WHERE } });
    const orderId = posted.body.order.id;
    await h.orders.acceptOrder(orderId, b.id);
    const socket = await connect('/chat', real);
    for (const event of ['join_chat', 'send_message', 'typing']) {
      expect(await ask(socket, event, { orderId, message: 'Hi' })).toHaveProperty('error');
    }
    expect((await h.http('GET', `/chat/${orderId}/messages`, { as: real })).status).toBe(403);
    expect((await h.http('GET', `/orders/${orderId}`, { as: real })).status).toBe(404);
  });
});

describe('Blocked in the middle of a gig', () => {
  let ann: User, ben: User, orderId: string;
  beforeEach(async () => {
    [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    ({ id: orderId } = await h.acceptedOrder(ann, ben));
  });

  it('messages and the typing sign stop reaching the blocker', async () => {
    const [a, b] = [await connect('/chat', ann), await connect('/chat', ben)];
    await ask(a, 'join_chat', { orderId });
    await ask(b, 'join_chat', { orderId });
    const heard: string[] = [];
    a.on('new_message', () => heard.push('message'));
    a.on('user_typing', () => heard.push('typing'));
    await block(ann, ben);

    await ask(b, 'send_message', { orderId, message: 'Why?' });
    await ask(b, 'typing', { orderId, isTyping: true });
    await pause();
    expect(heard).toEqual([]);
  });

  it('the gig can still be finished, paid and looked up by both', async () => {
    await h.say(await h.order(orderId), ben, 'At the door');
    await block(ann, ben);
    for (const who of [ann, ben]) {
      expect((await h.http('GET', `/orders/${orderId}`, { as: who })).status).toBe(200);
      expect((await h.http('GET', `/chat/${orderId}/messages`, { as: who })).body.messages).toHaveLength(1);
    }
    expect((await h.http('POST', `/orders/${orderId}/mark-done`, { as: ben })).status).toBe(201);
    expect((await h.http('POST', `/orders/${orderId}/complete`, { as: ann })).status).toBe(201);
    expect(h.transfersFor(await h.order(orderId))).toHaveLength(1);
  });

  it('after the helper drops out, the gig is gone for them on every way in', async () => {
    await block(ben, ann); // the helper is the one who blocks
    expect((await h.http('POST', `/orders/${orderId}/cancel`, { as: ben })).status).toBe(201);

    const near = await h.http('GET', `/orders/nearby?latitude=40.8&longitude=-73.9&radius=2000`, { as: ben });
    expect(near.body.orders.map((o: any) => o.id)).not.toContain(orderId);
    expect((await h.http('GET', `/orders/${orderId}`, { as: ben })).status).toBe(404);
    expect((await h.http('POST', `/orders/${orderId}/accept`, { as: ben })).status).toBe(400);
    expect((await h.http('GET', `/chat/${orderId}/messages`, { as: ben })).status).toBe(403);
    expect((await h.http('GET', '/orders/my-orders', { as: ben })).body.orders).toEqual([]);
  });
});

describe('Deleting an account', () => {
  it('waits until the gig is over, then leaves the other side a clean record', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const { id } = await h.acceptedOrder(ann, ben);
    await h.say(await h.order(id), ben, 'On my way');
    for (const who of [ann, ben]) {
      expect((await h.http('DELETE', '/users/me', { as: who })).status).toBe(400);
    }
    await h.orders.completeOrder(id, ann.id);
    const benPhone = await phone(ben);
    expect((await h.http('DELETE', '/users/me', { as: ben })).status).toBe(200);
    await pause();
    expect(benPhone.connected).toBe(false);

    expect((await h.http('GET', '/wallet/balance', { as: ben })).status).toBe(401);
    expect((await h.http('GET', `/chat/${id}/messages`, { as: ben })).status).toBe(401);
    const record = await h.http('GET', `/orders/${id}`, { as: ann });
    expect(record.body.order.helper).toMatchObject({ name: 'Deleted user' });
    const chat = await h.http('GET', `/chat/${id}/messages`, { as: ann });
    expect(chat.body.messages.map((m: any) => m.senderName)).toEqual(['Deleted user']);
    // Reporting and blocking them still works afterwards
    expect((await h.http('POST', '/reports', { as: ann, body: { reportedUserId: ben.id, reason: 'OTHER' } })).status).toBe(201);
    expect((await block(ann, ben)).status).toBe(200);
  });

  it('an accept and a delete at the same moment never leave a gig with a deleted helper', async () => {
    for (let i = 0; i < 5; i++) {
      const [ann, ben] = [await h.user(`Ann${randomUUID().slice(0, 4)}`), await h.user('Ben')];
      const { id } = await h.paidOrder(ann);
      const [accept, gone] = await Promise.all([
        h.http('POST', `/orders/${id}/accept`, { as: ben }),
        h.http('DELETE', '/users/me', { as: ben }),
      ]);
      expect([accept.status === 201, gone.status === 200].filter(Boolean)).toHaveLength(1);
    }
  });
});
