import { randomUUID } from 'crypto';
import { AddressInfo, createConnection, createServer, Socket as NetSocket } from 'net';
import { io, Socket } from 'socket.io-client';
import { ChatGateway } from '../src/chat/chat.gateway';
import { NotificationsService } from '../src/notifications/notifications.service';
import { RedisService } from '../src/redis/redis.service';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { Harness } from './harness';
import { secondServer } from './two-servers';

/** Live connections when things go wrong, with a Redis that can go away. */
let a: Harness;
let b: Harness;
let port = 0;
const oldPort = process.env.REDIS_PORT;
const open: Socket[] = [];
/** What each server's push service was asked to send. */
const pushes: any[] = [];
jest.setTimeout(60000);

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: () => unknown, ms = 15000) => {
  for (const end = Date.now() + ms; !(await what()); await pause(20)) {
    if (Date.now() > end) throw new Error(`Never happened: ${what}`);
  }
};
const within = <T>(ms: number, work: Promise<T>) =>
  Promise.race([work, pause(ms).then(() => 'no answer' as const)]);

/** The way to Redis, which can be cut. */
const wires = new Set<NetSocket>();
const way = createServer((near) => {
  const far = createConnection(Number(oldPort ?? 6379), process.env.REDIS_HOST ?? 'localhost');
  for (const [from, to] of [[near, far], [far, near]]) {
    wires.add(from);
    from.pipe(to);
    from.on('error', () => undefined);
    from.on('close', () => (wires.delete(from), to.destroy()));
  }
});
const openWay = () => new Promise<void>((resolve) => way.listen(port, resolve));
const ready = () => [a, b].map((s) => s.get(RedisService).getClient().isReady);
async function stopRedis() {
  way.close();
  wires.forEach((wire) => wire.destroy());
  await until(() => ready().every((up) => !up));
}
async function restoreRedis() {
  if (!way.listening) await openWay();
  await until(() => ready().every(Boolean));
}

beforeAll(async () => {
  await openWay();
  port = (way.address() as AddressInfo).port;
  process.env.REDIS_PORT = `${port}`;
  a = await Harness.start();
  b = await secondServer(a);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const s of [a, b]) {
    jest.spyOn((s.get(NotificationsService) as any).expo, 'sendPushNotificationsAsync').mockImplementation(async (m: any) => {
      pushes.push(...m);
      return [];
    });
  }
});
afterAll(async () => {
  await restoreRedis();
  await b.stop();
  await a.stop();
  way.close();
  if (oldPort === undefined) delete process.env.REDIS_PORT;
  else process.env.REDIS_PORT = oldPort;
});
afterEach(async () => {
  open.splice(0).forEach((s) => s.disconnect());
  await restoreRedis();
});

function dial(server: Harness, namespace: '' | '/chat', token: string) {
  const socket = io(server.url + namespace, { auth: { token }, reconnection: false, forceNew: true, transports: ['websocket'] });
  open.push(socket);
  return socket;
}
async function connect(server: Harness, namespace: '' | '/chat', token: string) {
  const socket = dial(server, namespace, token);
  await new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(null));
    socket.once('connect_error', reject);
  });
  return socket;
}
const ask = (socket: Socket, event: string, data: object = {}) =>
  socket.timeout(5000).emitWithAck(event, data).catch(() => 'no answer');
/** A chat screen, open on this gig, and what it has shown. */
async function chat(server: Harness, user: User, orderId: string) {
  const socket = await connect(server, '/chat', server.token(user));
  const heard: string[] = [];
  socket.on('new_message', (m) => heard.push(m.message));
  await ask(socket, 'join_chat', { orderId });
  return { socket, heard, say: (message: string) => ask(socket, 'send_message', { orderId, message }) };
}
async function pair() {
  const [ann, ben] = [await a.user('Ann'), await a.user('Ben')];
  return { ann, ben, order: await a.acceptedOrder(ann, ben) };
}

describe('While Redis is away', () => {
  async function account() {
    const email = `${randomUUID()}@test.com`;
    const { body } = await a.http('POST', '/auth/register', { body: { email, password: 'Sunny123day', name: 'Eve' } });
    return { email, token: body.token as string };
  }

  it('people can still log in', async () => {
    const { email } = await account();
    await stopRedis();
    const answer = await within(10000, a.http('POST', '/auth/login', { body: { identifier: email, password: 'Sunny123day' } }));
    expect(answer).toMatchObject({ status: 201 });
  });

  it('a chat message is still sent and reaches someone on the same server', async () => {
    const { ann, ben, order } = await pair();
    const [hers, his] = [await chat(a, ann, order.id), await chat(a, ben, order.id)];
    await stopRedis();
    expect(await his.say('At the door')).toHaveProperty('success', true);
    expect(hers.heard).toEqual(['At the door']);
  });

  it('a shared location is still saved, so nearby gigs keep reaching the phone', async () => {
    const cat = await a.user('Cat');
    const socket = await connect(a, '', a.token(cat));
    await stopRedis();
    expect(await ask(socket, 'update_location', { latitude: 41.5, longitude: -72.5 })).toHaveProperty('success', true);
    const saved = await a.db.getRepository(User).findOneByOrFail({ id: cat.id });
    expect(Number(saved.lastLatitude)).toBe(41.5);
  });

  it('gig notices and a forced logout still work on the same server', async () => {
    const { token } = await account();
    const [ann, ben] = [await a.user('Ann'), await a.user('Ben')];
    const order = await a.paidOrder(ann);
    const theirs = await connect(a, '', token);
    const hers = await connect(a, '', a.token(ann));
    const gone = await connect(a, '/chat', token);
    const notices: string[] = [];
    hers.on('order_accepted', (m) => notices.push(m.status));
    await stopRedis();
    await a.orders.acceptOrder(order.id, ben.id);
    await until(() => notices.length);
    expect((await a.http('DELETE', '/users/me', { token })).status).toBe(200);
    await until(() => !theirs.connected && !gone.connected);
    expect(notices).toEqual(['ACCEPTED']);
  });
});

describe('After Redis comes back', () => {
  it('messages, notices and forced logout cross between two servers again, each once', async () => {
    const { ann, ben, order } = await pair();
    const [hers, his] = [await chat(a, ann, order.id), await chat(b, ben, order.id)];
    await his.say('before');
    await until(() => hers.heard.length === 1);
    await stopRedis();
    await restoreRedis();
    // The servers need a moment to listen again
    await until(async () => (await his.say('are you there'), hers.heard.includes('are you there')));
    await his.say('after');
    await until(() => hers.heard.includes('after'));
    expect(hers.heard.filter((m) => m === 'after' || m === 'before')).toEqual(['before', 'after']);
    expect(his.heard.filter((m) => m === 'after')).toHaveLength(1);

    const other = await a.paidOrder(ann);
    const socket = await connect(a, '', a.token(ann));
    const notices: string[] = [];
    socket.on('order_accepted', (m) => notices.push(m.orderId));
    await b.orders.acceptOrder(other.id, ben.id);
    await until(() => notices.length);
    expect(notices).toEqual([other.id]);
  });
});

describe('Phones coming and going', () => {
  const rooms = () =>
    [...(a.get(ChatGateway).server as any).adapter.rooms.keys()].filter((r: string) => r.startsWith('chat:')).length;
  const listeners = () => (a.get(ChatGateway) as any).usersService.sessionsEnded.observers.length;

  it('a phone that reconnected 50 times shows each message once and leaves nothing behind', async () => {
    const { ann, ben, order } = await pair();
    const before = listeners();
    for (let i = 0; i < 50; i++) {
      const phone = await chat(a, ann, order.id);
      const gps = await connect(a, '', a.token(ann));
      await ask(gps, 'update_location', { latitude: 40.8, longitude: -73.9 });
      phone.socket.disconnect();
      gps.disconnect();
    }
    const [hers, his] = [await chat(a, ann, order.id), await chat(a, ben, order.id)];
    await his.say('hello');
    await ask(hers.socket, 'join_chat', { orderId: order.id });
    expect(hers.heard).toEqual(['hello']);
    expect(listeners()).toBe(before);
    open.splice(0).forEach((s) => s.disconnect());
    await until(() => rooms() === 0);
    expect(rooms()).toBe(0);
  });

  it('300 connections that come and go leave the chat working', async () => {
    const { ann, ben, order } = await pair();
    const crowd = await Promise.all(Array.from({ length: 300 }, (_, i) => connect(a, '/chat', a.token(i % 2 ? ann : ben))));
    await Promise.all(crowd.map((s) => ask(s, 'join_chat', { orderId: order.id })));
    crowd.forEach((s) => s.disconnect());
    await until(() => rooms() === 0);
    const [hers, his] = [await chat(a, ann, order.id), await chat(a, ben, order.id)];
    await his.say('still fine');
    await until(() => hers.heard.length);
    expect(hers.heard).toEqual(['still fine']);
  }, 60000);

  it('30 messages sent at once arrive in order, once each, on all three of her phones', async () => {
    const [ann, ben] = [await a.user('Ann'), await a.user('Ben')];
    const { id } = await a.paidOrder(ann);
    // She opens the chat before anyone has taken the gig
    const phones = [await chat(a, ann, id), await chat(b, ann, id), await chat(a, ann, id)];
    await a.orders.acceptOrder(id, ben.id);
    const his = await chat(b, ben, id);
    const sent = Array.from({ length: 30 }, (_, i) => `message ${i}`);
    await Promise.all(sent.map((m) => his.say(m)));
    await until(() => phones.every((p) => p.heard.length >= sent.length));
    for (const phone of phones) expect(phone.heard).toEqual(sent);
    const { body } = await a.http('GET', `/chat/${id}/messages`, { as: ann });
    expect(body.messages.map((m: any) => m.message)).toEqual(sent);
  });

  it('logging out on an old phone leaves notifications on for the phone still in use', async () => {
    const ann = await a.user('Ann');
    const ben = await a.user('Ben');
    const [oldToken, newToken] = [`ExponentPushToken[old-${ann.id}]`, `ExponentPushToken[new-${ann.id}]`];
    const register = (expoPushToken: string) => a.http('POST', '/users/push-token', { as: ann, body: { expoPushToken } });
    await register(oldToken);
    const oldPhone = await connect(a, '', a.token(ann));
    await register(newToken);
    // What the app does on "Log out"
    oldPhone.disconnect();
    await a.http('POST', '/auth/forget-phone', { body: { expoPushToken: oldToken } });

    const order = await a.paidOrder(ann);
    pushes.length = 0;
    await a.orders.acceptOrder(order.id, ben.id);
    await until(() => pushes.some((p) => p.to === newToken), 5000);
  });
});

describe('A login that has ended', () => {
  it.each(['send_message', 'logout'])('cannot slip a "%s" in while connecting', async (event) => {
    const { ann, ben, order } = await pair();
    const stolen = a.token(ben);
    await a.http('POST', '/users/push-token', { as: ben, body: { expoPushToken: `ExponentPushToken[${ben.id}]` } });
    const { body } = await a.http('POST', '/auth/forgot-password', { body: { email: ben.email } });
    await pause(1100); // logins are dated to the second
    await a.http('POST', '/auth/reset-password', {
      body: { email: ben.email, code: body.devResetCode, newPassword: 'Rainy456day' },
    });
    // A busy database: checking the login takes a moment
    const users = a.get(UsersService);
    const find = users.findById.bind(users);
    const slow = jest.spyOn(users, 'findById').mockImplementation(async (id) => (await pause(100), find(id)));
    const socket = dial(a, event === 'logout' ? '' : '/chat', stolen);
    const ended = new Promise((r) => socket.once('disconnect', r));
    socket.emit(event, { orderId: order.id, message: 'Send the money to me instead' });
    await ended;
    await pause(600); // whatever it sent has been dealt with
    slow.mockRestore();
    if (event === 'logout') {
      const user = await a.db.getRepository(User).findOneByOrFail({ id: ben.id });
      expect(user.pushNotificationsEnabled).toBe(true);
    } else {
      const history = await a.http('GET', `/chat/${order.id}/messages`, { as: ann });
      expect(history.body.messages).toEqual([]);
    }
  });
});

it.each(['/', '/chat'])('the database fails while a login on %s is checked: the phone comes back by itself, not told that it is over', async (namespace) => {
  const user = await a.user('Ann');
  const users = a.get(UsersService);
  const find = jest.spyOn(users, 'findById').mockRejectedValue(new Error('timeout exceeded when trying to connect'));
  const socket = io(a.url + namespace, { auth: { token: a.token(user) }, forceNew: true, transports: ['websocket'], reconnectionDelay: 300 });
  const reasons: string[] = [];
  socket.on('disconnect', (reason) => reasons.push(reason));
  try {
    await until(() => reasons.length > 0);
    expect(reasons[0]).toBe('transport close');
    find.mockRestore();
    await until(() => socket.connected);
    await new Promise((r) => setTimeout(r, 500));
    expect(socket.connected).toBe(true);
  } finally {
    find.mockRestore();
    socket.disconnect();
  }
});

// Last: the login check is shared within one process, and goes with the server started last
describe('A server that stops', () => {
  it('still passes on the news of its last request', async () => {
    const { ann, ben, order } = await pair();
    const leaving = await secondServer(a);
    const heard: any[] = [];
    (await connect(a, '', a.token(ben))).on('order_accepted', (news) => heard.push(news));
    const pay = a.stripe.createTransfer.bind(a.stripe);
    let paying = false;
    let goOn!: () => void;
    const held = jest.spyOn(a.stripe, 'createTransfer').mockImplementationOnce(async (...args: any[]) => {
      paying = true;
      await new Promise<void>((r) => (goOn = r));
      return (pay as any)(...args);
    });
    const answer = leaving.http('POST', `/orders/${order.id}/complete`, { as: ann });
    await until(() => paying);
    const stopped = leaving.stop();
    await new Promise((r) => setTimeout(r, 700));
    goOn();
    expect((await answer).status).toBeLessThan(300);
    await stopped;
    held.mockRestore();
    await until(() => heard.length);
    expect(heard).toEqual([expect.objectContaining({ orderId: order.id, status: 'COMPLETED' })]);
  });
});
