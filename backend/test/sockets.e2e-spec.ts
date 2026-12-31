import { randomUUID } from 'crypto';
import { io, Socket } from 'socket.io-client';
import { ChatMessage } from '../src/chat/chat-message.entity';
import { Order } from '../src/orders/order.entity';
import { SafetyService } from '../src/safety/safety.service';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/** The live connections: chat, location sharing and gig updates. */
let h: Harness;
let ann: User, ben: User, cat: User;
let order: Order;
const open: Socket[] = [];

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  [ann, ben, cat] = [await h.user('Ann'), await h.user('Ben'), await h.user('Cat')];
  order = await h.acceptedOrder(ann, ben);
});
afterEach(() => open.splice(0).forEach((s) => s.disconnect()));
afterAll(() => h.stop());

/** Resolves once the server let us in, or false if it hung up. */
async function connect(namespace: '' | '/chat', token?: string, options = {}) {
  const socket = io(h.url + namespace, { auth: { token }, reconnection: false, forceNew: true, ...options });
  open.push(socket);
  await new Promise((resolve) => {
    socket.once('connect', () => resolve(null));
    socket.once('connect_error', resolve);
  });
  return socket;
}
const ask = (socket: Socket, event: string, ...data: unknown[]) => socket.timeout(3000).emitWithAck(event, ...data);
const hungUp = (socket: Socket) =>
  new Promise((resolve) => (socket.connected ? socket.once('disconnect', () => resolve(true)) : resolve(true)));

const ODD: Array<[string, unknown]> = [
  ['null', null], ['a number', 5], ['a text', 'x'], ['a list', []], ['an empty object', {}], ['true', true],
];

describe.each(['', '/chat'] as const)('Connecting to "%s"', (namespace) => {
  it.each([['no token', undefined], ['nonsense', 'abc'], ['a number', 5], ['an object', {}]])('hangs up on %s', async (_, token) => {
    expect(await hungUp(await connect(namespace, token as any))).toBe(true);
  });
  it('hangs up on an expired, unknown or deleted account', async () => {
    const gone = await h.user('Gone', true, { deletedAt: new Date() });
    for (const token of [h.token(ann, { expiresIn: -1 }), h.token({ id: randomUUID() }), h.token(gone)]) {
      expect(await hungUp(await connect(namespace, token))).toBe(true);
    }
  });
  it.each(['a changed password', 'a reset password', 'a deleted account'])('ends open connections on %s, and only theirs', async (event) => {
    const email = `${randomUUID()}@test.com`;
    const password = 'Sunny123day';
    const { body } = await h.http('POST', '/auth/register', { body: { email, password, name: 'Eve' } });
    const [theirs, other] = [await connect(namespace, body.token), await connect(namespace, h.token(ann))];
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(theirs.connected).toBe(true);
    if (event === 'a deleted account') {
      await h.http('DELETE', '/users/me', { token: body.token });
    } else if (event === 'a changed password') {
      await h.http('PATCH', '/users/me', { token: body.token, body: { currentPassword: password, newPassword: 'Rainy456day' } });
    } else {
      const { body: mail } = await h.http('POST', '/auth/forgot-password', { body: { email } });
      await h.http('POST', '/auth/reset-password', { body: { email, code: mail.devResetCode, newPassword: 'Rainy456day' } });
    }
    expect(await hungUp(theirs)).toBe(true);
    expect(other.connected).toBe(true);
  });
  it.each(['websocket', 'polling'])('works over %s', async (transport) => {
    const socket = await connect(namespace, h.token(ann), { transports: [transport] });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(socket.connected).toBe(true);
  });
});

describe('Chat', () => {
  const chat = async (user: User) => connect('/chat', h.token(user));

  describe.each(['join_chat', 'send_message', 'typing'])('%s', (event) => {
    it.each(ODD)('refuses %s', async (_, data) => {
      expect(await ask(await chat(ann), event, data)).toHaveProperty('error');
    });
    it.each(['', '1', "'", null, 5, {}, ['x'], '\u0000'])('refuses the gig %j', async (orderId) => {
      expect(await ask(await chat(ann), event, { orderId, message: 'Hi' })).toHaveProperty('error');
    });
    it('refuses strangers and unknown gigs', async () => {
      expect(await ask(await chat(cat), event, { orderId: order.id, message: 'Hi' })).toHaveProperty('error');
      expect(await ask(await chat(ann), event, { orderId: randomUUID(), message: 'Hi' })).toHaveProperty('error');
    });
  });

  it.each<[string, unknown, string | null]>([
    ['nothing', undefined, null],
    ['null', null, null],
    ['a number', 5, null],
    ['an object', { a: 1 }, null],
    ['a list', ['Hi'], null],
    ['empty', '', null],
    ['only spaces', '   ', null],
    ['only a new line', '\n', null],
    ['only a NUL byte', '\u0000', null],
    ['one letter', 'k', 'k'],
    ['2000 characters', 'x'.repeat(2000), 'x'.repeat(2000)],
    ['2001 characters', 'x'.repeat(2001), null],
    ['100,000 characters', 'x'.repeat(100_000), null],
    ['HTML', '<b>Hi</b><script>alert(1)</script>', '<b>Hi</b><script>alert(1)</script>'],
    ['SQL', "'; DROP TABLE chat_messages; --", "'; DROP TABLE chat_messages; --"],
    ['emoji', '👍🏽👨‍👩‍👧‍👦', '👍🏽👨‍👩‍👧‍👦'],
    ['Chinese', '我到楼下了', '我到楼下了'],
    ['several lines', 'one\ntwo', 'one\ntwo'],
    ['a NUL byte inside', 'be\u0000fore', 'before'],
    ['a banned word', 'bring cocaine', null],
    ['a banned word in Chinese', '帮我代考', null],
  ])('a message that is %s', async (_, message, delivered) => {
    const [a, b] = [await chat(ann), await chat(ben)];
    await ask(a, 'join_chat', { orderId: order.id });
    await ask(b, 'join_chat', { orderId: order.id });
    const heard: any[] = [];
    b.on('new_message', (m) => heard.push(m));
    const count = () => h.db.getRepository(ChatMessage).countBy({ orderId: order.id });
    const before = await count();

    const answer = await ask(a, 'send_message', { orderId: order.id, message });
    await ask(b, 'join_chat', { orderId: order.id }); // anything sent has arrived by now
    if (delivered === null) {
      expect(answer).toEqual({ error: expect.any(String) });
      expect(heard).toEqual([]);
      expect(await count()).toBe(before);
    } else {
      expect(answer.success).toBe(true);
      expect(heard).toEqual([expect.objectContaining({ message: delivered, senderId: ann.id, senderName: 'Ann' })]);
      expect(await count()).toBe(before + 1);
    }
  });

  it('blocking ends the conversation in both directions', async () => {
    const [dan, eve] = [await h.user('Dan'), await h.user('Eve')];
    const { id: orderId } = await h.acceptedOrder(dan, eve);
    await h.get(SafetyService).blockUser(dan.id, eve.id);
    for (const user of [dan, eve]) {
      expect(await ask(await chat(user), 'send_message', { orderId, message: 'Hi' })).toHaveProperty('error');
    }
  });

  it('keeps a message that is sent again once, and never changes one through its id', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const [a, b] = [await chat(ann), await chat(ben)];
    const id = randomUUID();
    const orderId = order.id;
    expect(await ask(a, 'send_message', { id, orderId, message: 'On my way' })).toHaveProperty('success', true);
    expect(await ask(a, 'send_message', { id, orderId, message: 'On my way' })).toHaveProperty('success', true);
    expect(await ask(b, 'send_message', { id, orderId, message: 'Pay me double' })).toHaveProperty('error');
    expect(await ask(a, 'send_message', { id: 'x', orderId, message: 'Hi' })).toHaveProperty('error');
    const { body } = await h.http('GET', `/chat/${orderId}/messages`, { as: ann });
    expect(body.messages.map((m: any) => m.message)).toEqual(['On my way']);
  });

  it('a helper who dropped out hears nothing more, and the next one cannot read old messages', async () => {
    const { id: orderId } = await h.acceptedOrder(ann, ben);
    const [a, b] = [await chat(ann), await chat(ben)];
    await ask(a, 'join_chat', { orderId });
    await ask(b, 'join_chat', { orderId });
    const heard: string[] = [];
    b.on('new_message', (m) => heard.push(m.message));
    await ask(a, 'send_message', { orderId, message: 'The code is 1234' });
    await h.orders.cancelOrder(orderId, ben.id);
    await h.orders.acceptOrder(orderId, cat.id);
    await ask(a, 'send_message', { orderId, message: 'Hello Cat' });
    await ask(b, 'leave_chat', { orderId });
    expect(heard).toEqual(['The code is 1234']);
    const { body } = await h.http('GET', `/chat/${orderId}/messages`, { as: cat });
    expect(body.messages.map((m: any) => m.message)).toEqual(['Hello Cat']);
  });

  it('stops a flood of messages', async () => {
    const socket = await chat(ann);
    const answers = await Promise.all(
      // About how many get through, not how fast this machine saves them
      Array.from({ length: 320 }, (_, i) =>
        socket.timeout(20_000).emitWithAck('send_message', { orderId: order.id, message: `${i}` }),
      ),
    );
    expect(answers.filter((a) => a.success).length).toBeLessThanOrEqual(300);
    expect(answers.filter((a) => a.error).length).toBeGreaterThanOrEqual(20);
  }, 30_000);
});

describe('Location sharing', () => {
  const VALID: Array<[number, number]> = [[0, 0], [40.8, -73.9], [-33.9, 151.2], [85, 180], [-85, -180]];
  const INVALID: Array<[unknown, unknown]> = [
    [91, 0], [-91, 0], [0, 181], [0, -181], ['40', '-73'], [null, null], [undefined, 0], [0, undefined], [{}, 0], [[1], 0], [true, false], [1e9, 0],
  ];
  it.each(VALID)('stores %d, %d', async (latitude, longitude) => {
    const socket = await connect('', h.token(cat));
    expect(await ask(socket, 'update_location', { latitude, longitude })).toMatchObject({ success: true });
    const user = await h.db.getRepository(User).findOneByOrFail({ id: cat.id });
    expect([Number(user.lastLatitude), Number(user.lastLongitude)]).toEqual([latitude, longitude]);
  });
  it.each(INVALID)('refuses %j, %j', async (latitude, longitude) => {
    expect(await ask(await connect('', h.token(cat)), 'update_location', { latitude, longitude })).toHaveProperty('error');
  });
  it.each(ODD)('refuses %s', async (_, data) => {
    expect(await ask(await connect('', h.token(cat)), 'update_location', data)).toHaveProperty('error');
  });
});

describe('Gig updates', () => {
  it('reach only the person they are for', async () => {
    const { id } = await h.paidOrder(ann);
    const heard: Record<string, any[]> = { ann: [], ben: [], cat: [] };
    for (const [name, user] of Object.entries({ ann, ben, cat })) {
      (await connect('', h.token(user))).on('order_accepted', (m) => heard[name].push(m));
    }
    await h.orders.acceptOrder(id, ben.id);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(heard).toEqual({ ann: [expect.objectContaining({ orderId: id, status: 'ACCEPTED' })], ben: [], cat: [] });
  });
});
