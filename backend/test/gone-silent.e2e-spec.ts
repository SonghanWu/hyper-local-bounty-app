import axios from 'axios';
import { ChildProcess, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { AddressInfo, createConnection, createServer, Server, Socket as NetSocket } from 'net';
import { join } from 'path';
import { Client } from 'pg';
import { io, Socket } from 'socket.io-client';
import { OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';
import { secondServer } from './two-servers';

/**
 * PostgreSQL or Redis stop answering while their TCP connections stay open: a
 * failover, a dropped NAT entry, a dead node. The server reaches both through
 * relays that can do that. The phone app gives up after 15 s (chat after 10 s).
 */
jest.setTimeout(60_000);

const APP_WAITS = 15_000;
const CHAT_WAITS = 10_000;

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: () => unknown, ms = 10_000) => {
  for (const end = Date.now() + ms; !(await what()); await pause(20)) {
    if (Date.now() > end) throw new Error(`Never happened: ${what}`);
  }
};
const within = <T>(ms: number, work: Promise<T>): Promise<T | 'no answer'> =>
  Promise.race([work, pause(ms).then(() => 'no answer' as const)]);

interface Wire {
  near: NetSocket;
  far: NetSocket;
  /** Bytes were dropped in this direction, so it never carries anything again. */
  lostUp: boolean;
  lostDown: boolean;
  held: Array<() => void>;
}

class Relay {
  port = 0;
  private mode: 'pass' | 'silent' | 'mute' | 'stalled' = 'pass';
  private trap: RegExp | null = null;
  /** How often the armed statement has gone by. */
  sprung = 0;
  private readonly wires = new Set<Wire>();
  private readonly server: Server;

  constructor(host: string, to: number) {
    this.server = createServer((near) => {
      const far = createConnection(to, host);
      const lost = this.mode === 'silent' || this.mode === 'mute';
      const wire: Wire = { near, far, lostUp: lost, lostDown: lost, held: [] };
      this.wires.add(wire);
      const pass = (into: NetSocket, data: Buffer) => {
        if (this.mode === 'stalled') wire.held.push(() => into.write(data));
        else into.write(data);
      };
      near.on('data', (data) => {
        if (wire.lostUp) return;
        if (this.trap?.test(data.toString('latin1'))) {
          this.trap = null;
          this.sprung += 1;
          wire.lostDown = true; // the work is done, nobody hears of it
        }
        pass(far, data);
      });
      far.on('data', (data) => void (wire.lostDown || pass(near, data)));
      near.on('error', () => undefined);
      far.on('error', () => undefined);
      // A connection that lost bytes doesn't tell the other side that it closed either
      near.on('close', () => void (wire.lostUp || far.destroy()));
      far.on('close', () => void (wire.lostDown || near.destroy()));
    });
  }

  async open() {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }
  /** Everything is swallowed, all connections stay open. */
  silence() {
    this.mode = 'silent';
    this.wires.forEach((w) => (w.lostUp = w.lostDown = true));
  }
  /** A failover: the old connections are closed, new ones are accepted and never answered. */
  failover() {
    this.cut();
    this.mode = 'mute';
  }
  stall() {
    this.mode = 'stalled';
  }
  /** The network is back. Connections that lost bytes stay dead, new and stalled ones work. */
  heal() {
    this.mode = 'pass';
    this.trap = null;
    this.wires.forEach((w) => w.held.splice(0).forEach((send) => send()));
  }
  /** The next statement like this is carried out, but its answer never arrives. */
  loseAnswerTo(statement: RegExp) {
    this.trap = statement;
    this.sprung = 0;
  }
  /** Every connection is reset, which ends whatever still waits on one. */
  cut() {
    this.wires.forEach((w) => (w.near.destroy(), w.far.destroy()));
    this.wires.clear();
    this.heal();
  }
  close() {
    this.cut();
    this.server.close();
  }
}

const real = {
  DB_HOST: process.env.DB_HOST,
  DB_PORT: process.env.DB_PORT,
  REDIS_HOST: process.env.REDIS_HOST,
  REDIS_PORT: process.env.REDIS_PORT,
};
const pgWay = new Relay(real.DB_HOST || 'localhost', Number(real.DB_PORT || 5432));
const redisWay = new Relay(real.REDIS_HOST || 'localhost', Number(real.REDIS_PORT || 6379));
/** Past the relays, to see what is really saved. */
const truth = new Client({
  host: real.DB_HOST || 'localhost',
  port: Number(real.DB_PORT || 5432),
  user: process.env.DB_USERNAME || 'bounty_user',
  password: process.env.DB_PASSWORD || 'bounty_password',
  database: process.env.DB_DATABASE,
});
const one = async (sql: string, ...args: unknown[]) => (await truth.query(sql, args)).rows[0];
const savedOrder = (id: string) => one('SELECT * FROM orders WHERE id = $1', id);

/**
 * Only the last test with servers in this process starts a second one: the
 * login check is registered for the whole process, so the newer server's
 * database would check the logins of the first.
 */
let a: Harness;
const sockets: Socket[] = [];

beforeAll(async () => {
  await Promise.all([pgWay.open(), redisWay.open(), truth.connect()]);
  Object.assign(process.env, {
    DB_HOST: '127.0.0.1',
    DB_PORT: `${pgWay.port}`,
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: `${redisWay.port}`,
  });
  a = await Harness.start();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(async () => {
  // afterEach has left every connection working
  await within(10_000, a.stop());
  pgWay.close();
  redisWay.close();
  await truth.end();
  for (const [key, value] of Object.entries(real)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
/** Frees whatever a test left hanging, so that each one starts on a working server. */
afterEach(async () => {
  sockets.splice(0).forEach((s) => s.disconnect());
  pgWay.cut();
  redisWay.cut();
  await pause(300);
  await until(async () => (await phone('GET', '/health/deep')).status === 200, 20_000);
});

interface Ask {
  as?: User;
  body?: unknown;
  on?: Harness;
  url?: string;
  wait?: number;
}
/** One request as the app makes it: it gives up after a while. */
async function phone(method: string, path: string, { as, body, on = a, url, wait = APP_WAITS }: Ask = {}) {
  const started = Date.now();
  try {
    const r = await axios.request({
      method,
      url: (url ?? on.url) + path,
      data: body,
      timeout: wait,
      headers: {
        'X-Forwarded-For': `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 256)).join('.')}`,
        ...(as && { Authorization: `Bearer ${a.token(as)}` }),
      },
      validateStatus: () => true,
    });
    return { status: r.status as number | 'gave up', body: r.data as any, ms: Date.now() - started };
  } catch (error) {
    if (error.code !== 'ECONNABORTED') throw error;
    return { status: 'gave up' as number | 'gave up', body: null as any, ms: Date.now() - started };
  }
}

async function dial(server: Harness, namespace: '' | '/chat', user: User) {
  const socket = io(server.url + namespace, { auth: { token: a.token(user) }, forceNew: true, transports: ['websocket'] });
  sockets.push(socket);
  await new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(null));
    socket.once('connect_error', reject);
  });
  return socket;
}
const emit = (socket: Socket, event: string, data: object, wait = CHAT_WAITS) =>
  socket.timeout(wait).emitWithAck(event, data).catch(() => 'no answer');
async function chat(server: Harness, user: User, orderId: string) {
  const socket = await dial(server, '/chat', user);
  const heard: string[] = [];
  socket.on('new_message', (m) => heard.push(m.message));
  await emit(socket, 'join_chat', { orderId });
  return { heard, say: (message: string, id?: string) => emit(socket, 'send_message', { orderId, message, id }) };
}

async function pair() {
  const [ann, ben] = [await a.user('Ann'), await a.user('Ben')];
  return { ann, ben, order: await a.acceptedOrder(ann, ben) };
}
const gig = () => ({ id: randomUUID(), title: 'Water the plants', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
const NEARBY = '/orders/nearby?latitude=40.8&longitude=-73.9';
/** As on a busy server: several database connections are open. */
const busy = (user: User) => Promise.all(Array.from({ length: 10 }, () => phone('GET', '/orders/my-orders', { as: user })));

describe('The database goes silent', () => {
  it('/health stays up, so the load balancer keeps the task', async () => {
    pgWay.silence();
    expect(await phone('GET', '/health', { wait: 3000 })).toMatchObject({ status: 200 });
  });

  it('/health/deep answers 503 and names the database within 10 s (the watchdog waits that long)', async () => {
    await busy(await a.user('Ann'));
    pgWay.silence();
    const answer = await phone('GET', '/health/deep', { wait: 10_000 });
    expect(answer).toMatchObject({ status: 503, body: { checks: { database: { status: 'error' } } } });
  });

  it('every phone request gets an answer before the app gives up (15 s)', async () => {
    const { ann, ben, order } = await pair();
    const open = await a.paidOrder(ann);
    await busy(ann);
    pgWay.silence();
    const asked = {
      'nearby gigs': phone('GET', NEARBY, { as: ben }),
      'my gigs': phone('GET', '/orders/my-orders', { as: ann }),
      posting: phone('POST', '/orders', { as: ann, body: gig() }),
      accepting: phone('POST', `/orders/${open.id}/accept`, { as: ben }),
      confirming: phone('POST', `/orders/${order.id}/complete`, { as: ann }),
      'logging in': phone('POST', '/auth/login', { body: { identifier: ann.email, password: 'Sunny123day' } }),
    };
    const got: Record<string, unknown> = {};
    for (const [what, answer] of Object.entries(asked)) got[what] = (await answer).status;
    expect(Object.entries(got).filter(([, status]) => status === 'gave up')).toEqual([]);
  });

  it('a chat message gets "not sent" before the app gives up (10 s)', async () => {
    const { ann, order } = await pair();
    const hers = await chat(a, ann, order.id);
    pgWay.silence();
    expect(await hers.say('Are you there?')).toHaveProperty('error');
  });

  it('a failover where new connections are never answered: phones get an error within 15 s', async () => {
    const ann = await a.user('Ann');
    pgWay.failover();
    await pause(100);
    const answer = await phone('GET', '/orders/my-orders', { as: ann });
    expect(answer.status).toBeGreaterThanOrEqual(500);
  });

  it('a 5 s stall: what was asked meanwhile is answered once it is over', async () => {
    const { ann, order } = await pair();
    await busy(ann);
    pgWay.stall();
    const asked = [
      phone('GET', '/orders/my-orders', { as: ann }),
      phone('POST', `/orders/${order.id}/complete`, { as: ann }),
    ];
    await pause(5000);
    pgWay.heal();
    expect((await Promise.all(asked)).map((r) => r.status)).toEqual([200, 201]);
    expect(a.transfersFor(order)).toHaveLength(1);
  });
});

describe('The network to the database is back', () => {
  // The pool closes what has been idle for 10 s, so that is how long dead connections can last
  it('11 s after a short silence in which 3 requests were caught, nobody is handed a dead connection', async () => {
    const ann = await a.user('Ann');
    await busy(ann);
    pgWay.silence();
    await Promise.all([1, 2, 3].map(() => phone('GET', '/orders/my-orders', { as: ann, wait: 1000 })));
    pgWay.heal();
    await pause(11_000);
    const answers = await busy(ann);
    expect(answers.filter((r) => r.status !== 200)).toEqual([]);
  });

  it('after 30 requests were caught in the silence, the server serves again by itself', async () => {
    const ann = await a.user('Ann');
    await busy(ann);
    pgWay.silence();
    // The phones give up, the server keeps what they asked
    await Promise.all(Array.from({ length: 30 }, () => phone('GET', '/orders/my-orders', { as: ann, wait: 2000 })));
    pgWay.heal();
    // Longer than the 10 s that a request waits for a free connection
    await pause(12_000);
    expect(await phone('GET', '/orders/my-orders', { as: ann })).toMatchObject({ status: 200 });
  });

  it('after 4 confirmations were caught half way, the next one still goes through (they share 4 places)', async () => {
    const caught = await Promise.all([1, 2, 3, 4].map(() => pair()));
    const next = await pair();
    for (const { ann, order } of caught) {
      // Inside the payment's transaction, the connection to the database dies
      pgWay.loseAnswerTo(/FOR UPDATE/);
      await phone('POST', `/orders/${order.id}/complete`, { as: ann, wait: 1000 });
      expect(pgWay.sprung).toBe(1);
    }
    const answer = await phone('POST', `/orders/${next.order.id}/complete`, { as: next.ann });
    expect(answer).toMatchObject({ status: 201 });
  });

  it('a deadline sweep that was caught does not stop later sweeps from paying', async () => {
    const { order } = await pair();
    await a.set(order.id, { doneAt: new Date(Date.now() - 73 * HOUR) });
    await busy(await a.user('Ann'));
    const sweep = () => (a.orders as any).sweep() as Promise<void>;
    pgWay.silence();
    const caught = sweep();
    await pause(500);
    pgWay.heal();
    // Its parts run one after the other, and each can meet one more dead connection (8 s). The next round is a minute later
    expect(await within(55_000, caught)).not.toBe('no answer');
    await within(8000, sweep());
    expect((await savedOrder(order.id)).status).toBe(OrderStatus.COMPLETED);
  });

  it('a gig whose accept was caught half way can be taken by the next helper', async () => {
    const [ann, ben, cat] = [await a.user('Ann'), await a.user('Ben'), await a.user('Cat')];
    const order = await a.paidOrder(ann);
    // The row is locked, and the answer to the lock is lost
    pgWay.loseAnswerTo(/FOR UPDATE/);
    await phone('POST', `/orders/${order.id}/accept`, { as: ben, wait: 2000 });
    expect(pgWay.sprung).toBe(1);
    const answer = await phone('POST', `/orders/${order.id}/accept`, { as: cat });
    expect(answer).toMatchObject({ status: 201 });
  });
});

/**
 * The database did the work, its answer got lost, and the connection is reset
 * later (as TCP does in the end). Then the phone or the sweep tries again.
 */
describe('The work was done, but the server never heard', () => {
  async function lost(statement: RegExp, work: () => Promise<unknown>, done: () => Promise<unknown>) {
    pgWay.loseAnswerTo(statement);
    const first = Promise.resolve(work()).catch(() => undefined);
    await until(done);
    pgWay.cut();
    await within(8000, first);
    await pause(200);
  }
  const COMMIT = /COMMIT/;

  it('an accept: the retry says yes, and the gig has that one helper', async () => {
    const [ann, ben] = [await a.user('Ann'), await a.user('Ben')];
    const order = await a.paidOrder(ann);
    const accept = () => phone('POST', `/orders/${order.id}/accept`, { as: ben });
    await lost(COMMIT, accept, async () => (await savedOrder(order.id)).status === OrderStatus.ACCEPTED);
    expect(await accept()).toMatchObject({ status: 201 });
    expect(await savedOrder(order.id)).toMatchObject({ status: OrderStatus.ACCEPTED, helperId: ben.id });
  });

  it('a confirmation: the helper is paid once, and the retry says it is done', async () => {
    const { ann, order } = await pair();
    const confirm = () => phone('POST', `/orders/${order.id}/complete`, { as: ann });
    await lost(COMMIT, confirm, async () => (await savedOrder(order.id)).status === OrderStatus.COMPLETED);
    expect(await confirm()).toMatchObject({ status: 400, body: { message: 'This gig is already completed.' } });
    expect((await savedOrder(order.id)).paymentStatus).toBe(OrderPaymentStatus.PAID_OUT);
    expect(a.transfersFor(order)).toHaveLength(1);
  });

  it('a new gig: sent again with the same id, it is there once', async () => {
    const ann = await a.user('Ann');
    const body = gig();
    const post = () => phone('POST', '/orders', { as: ann, body });
    await lost(COMMIT, post, () => savedOrder(body.id));
    expect(await post()).toMatchObject({ status: 201, body: { order: { id: body.id } } });
    expect(await one('SELECT count(*)::int AS n FROM orders WHERE "requesterId" = $1', ann.id)).toEqual({ n: 1 });
  });

  it('a chat message: sent again, it is saved once and the other person sees it', async () => {
    const { ann, ben, order } = await pair();
    const [hers, his] = [await chat(a, ann, order.id), await chat(a, ben, order.id)];
    const id = randomUUID();
    await lost(COMMIT, () => hers.say('Ring twice', id), () =>
      one('SELECT 1 FROM chat_messages WHERE id = $1', id),
    );
    expect(await hers.say('Ring twice', id)).toHaveProperty('success', true);
    await until(() => his.heard.length);
    expect(await one('SELECT count(*)::int AS n FROM chat_messages WHERE "orderId" = $1', order.id)).toEqual({ n: 1 });
  });

  it('"work is done": the requester is still mailed, as 72 h of silence pays the helper', async () => {
    const { ann, ben, order } = await pair();
    const done = () => phone('POST', `/orders/${order.id}/mark-done`, { as: ben });
    await lost(COMMIT, done, async () => (await savedOrder(order.id)).doneAt);
    await done(); // tries again
    await pause(1000);
    expect(a.mails.filter((m) => m.to === ann.email && m.text.includes('finished'))).toHaveLength(1);
  });

  it('an automatic payment: the next sweep pays nothing more', async () => {
    await a.orders.payUnansweredOrders(); // what earlier tests left due
    const { order } = await pair();
    await a.set(order.id, { doneAt: new Date(Date.now() - 73 * HOUR) });
    await lost(COMMIT, () => a.orders.payUnansweredOrders(), async () =>
      (await savedOrder(order.id)).status === OrderStatus.COMPLETED,
    );
    await a.orders.payUnansweredOrders();
    expect(a.transfersFor(order)).toHaveLength(1);
  });

  it('a notice to the team that was claimed: the sweep mails it once', async () => {
    const { order } = await pair();
    const report = () => (a.orders as any).reportOnce(order.id, 'Stuck gig', 'It does not move.') as Promise<void>;
    await lost(COMMIT, report, async () => (await savedOrder(order.id)).unsentTeamMail);
    await a.orders.retryTeamMails();
    await report();
    await a.orders.retryTeamMails();
    expect(a.teamMails('Stuck gig')).toHaveLength(1);
  });
});

describe('Redis goes silent', () => {
  it('logging in, the gig lists, posting and accepting work, and /health stays up', async () => {
    const [ann, ben] = [await a.user('Ann'), await a.user('Ben')];
    const account = { identifier: `${randomUUID()}@test.com`, password: 'Sunny123day' };
    await phone('POST', '/auth/register', { body: { email: account.identifier, password: account.password, name: 'Eve' } });
    const order = await a.paidOrder(ann);
    redisWay.silence();
    const answers = await Promise.all([
      phone('GET', '/health', { wait: 3000 }),
      phone('POST', '/auth/login', { body: account }),
      phone('GET', NEARBY, { as: ben }),
      phone('GET', '/orders/my-orders', { as: ann }),
      phone('POST', '/orders', { as: ann, body: gig() }),
      phone('POST', `/orders/${order.id}/accept`, { as: ben }),
    ]);
    expect(answers.map((r) => r.status)).toEqual([200, 201, 200, 200, 201, 201]);
    expect(Math.max(...answers.map((r) => r.ms))).toBeLessThan(5000);
  });

  it('/health/deep answers 503 and names Redis within 10 s', async () => {
    redisWay.silence();
    const answer = await phone('GET', '/health/deep', { wait: 10_000 });
    expect(answer).toMatchObject({ status: 503, body: { checks: { redis: { status: 'error' } } } });
  });

  it('a chat message still reaches someone on the same server', async () => {
    const { ann, ben, order } = await pair();
    const [hers, his] = [await chat(a, ann, order.id), await chat(a, ben, order.id)];
    redisWay.silence();
    expect(await his.say('At the door')).toHaveProperty('success', true);
    await until(() => hers.heard.length);
  });

  it('after a 5 s stall, live messages cross between two servers again', async () => {
    const { ann, ben, order } = await pair();
    const b = await secondServer(a);
    try {
      const [hers, his] = [await chat(a, ann, order.id), await chat(b, ben, order.id)];
      redisWay.stall();
      await pause(5000);
      redisWay.heal();
      await his.say('Back again');
      await until(() => hers.heard.includes('Back again'));
    } finally {
      await within(5000, b.stop());
    }
  });
});

describe('A deploy while nothing answers', () => {
  let child: ChildProcess | undefined;
  afterEach(() => void child?.kill('SIGKILL'));

  async function start() {
    const free = createServer();
    await new Promise<void>((resolve) => free.listen(0, resolve));
    const { port } = free.address() as AddressInfo;
    await new Promise((resolve) => free.close(resolve));
    const server = (child = spawn(process.execPath, ['-r', 'ts-node/register/transpile-only', join('src', 'main.ts')], {
      cwd: join(__dirname, '..'),
      // main.ts itself has no defaults for these two
      env: {
        ...process.env,
        PORT: `${port}`,
        DB_USERNAME: process.env.DB_USERNAME || 'bounty_user',
        DB_PASSWORD: process.env.DB_PASSWORD || 'bounty_password',
      },
      stdio: 'ignore',
    }));
    const gone = new Promise<number | null>((resolve) => server.once('exit', resolve));
    const url = `http://127.0.0.1:${port}`;
    await until(() => phone('GET', '/health', { url, wait: 500 }).then((r) => r.status === 200, () => false), 45_000);
    return { server, port, url, gone };
  }

  it('SIGTERM with the database and Redis silent: the process is gone within 25 s', async () => {
    const { server, url, gone } = await start();
    const ann = await a.user('Ann');
    pgWay.silence();
    redisWay.silence();
    void phone('GET', '/orders/my-orders', { url, as: ann }).catch(() => undefined);
    await pause(300);
    server.kill('SIGTERM');
    // It may only leave by force (exit code 1), but it must leave
    expect(await within(27_000, gone)).not.toBe('no answer');
  });

  it.each(['silence', 'failover'] as const)('a server that starts while Redis is away (%s) serves people, and has Redis once it is back', async (how) => {
    const ann = await a.user('Ann');
    redisWay[how]();
    const { url } = await start();
    const list = await phone('GET', '/orders/my-orders', { url, as: ann });
    expect(list.status).toBe(200);
    expect((await phone('GET', '/health/deep', { url })).status).toBe(503);
    redisWay.cut();
    await until(() => phone('GET', '/health/deep', { url }).then((r) => r.status === 200, () => false), 20_000);
  });

  it('Redis goes away with live messages half way: the server stays up, and live messages come back', async () => {
    const { server, url, gone } = await start();
    const on = { url } as Harness;
    const { ann, ben, order } = await pair();
    const [hers, his] = [await chat(on, ann, order.id), await chat(on, ben, order.id)];
    redisWay.silence();
    expect(await his.say('Said without Redis')).toHaveProperty('success', true);
    await until(() => hers.heard.includes('Said without Redis'));
    await pause(300);
    // What Redis was asked meanwhile now fails, and nobody waits for it
    redisWay.cut();
    expect(await within(2000, gone)).toBe('no answer');
    expect(server.exitCode).toBeNull();
    await until(() => phone('GET', '/health/deep', { url }).then((r) => r.status === 200), 20_000);
    expect(await hers.say('Said afterwards')).toHaveProperty('success', true);
    await until(() => his.heard.includes('Said afterwards'));
  });

  // The load balancer keeps its connections open for a minute
  it('SIGTERM during a request: it is answered, and the process leaves by itself soon after', async () => {
    const { server, port, gone } = await start();
    const line = createConnection(port, '127.0.0.1');
    let heard = '';
    line.on('data', (data) => (heard += data));
    line.on('error', () => undefined);
    const body = JSON.stringify({ identifier: 'nobody@example.com', password: 'Wrong-pass1' });
    line.write(
      `POST /auth/login HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 10)}`,
    );
    await pause(300);
    server.kill('SIGTERM');
    await pause(2000);
    line.write(body.slice(10));
    await until(() => heard.includes('HTTP/1.1 '));
    expect(heard).toContain('HTTP/1.1 401');
    expect(await within(8000, gone)).toBe(0);
    line.destroy();
  });
});
