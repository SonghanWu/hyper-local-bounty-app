import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { io, Socket } from 'socket.io-client';
import { setFlagsFromString } from 'v8';
import { runInNewContext } from 'vm';
import { ChatGateway } from '../src/chat/chat.gateway';
import { LocationGateway } from '../src/location/location.gateway';
import { NotificationsService } from '../src/notifications/notifications.service';
import { OrderStatus } from '../src/orders/order.entity';
import { RedisService } from '../src/redis/redis.service';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { Harness } from './harness';

/** One server that is never restarted, and timers that wake up to a pile of work. */
let h: Harness;
/** What the server's own timer runs. */
let timer: () => Promise<unknown>;
const pushes: any[] = [];
jest.setTimeout(60000);

const PASSWORD = 'Sunny123day';
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: () => unknown, ms = 10000) => {
  for (const end = Date.now() + ms; !(await what()); await pause(20)) {
    if (Date.now() > end) throw new Error(`Never happened: ${what}`);
  }
};
const many = <T>(n: number, work: (i: number) => Promise<T>) => Promise.all(Array.from({ length: n }, (_, i) => work(i)));

beforeAll(async () => {
  const intervals = jest.spyOn(global, 'setInterval');
  h = await Harness.start();
  timer = intervals.mock.calls.find(([, ms]) => ms === 86_400_000)![0] as () => Promise<unknown>;
  intervals.mockRestore();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn((h.get(NotificationsService) as any).expo, 'sendPushNotificationsAsync').mockImplementation(async (m: any) => {
    pushes.push(...m);
    return [];
  });
});
afterAll(() => h.stop());

// ── Long uptime ──────────────────────────────────────────────────────

/** Both kinds of socket as the server holds them. */
function held() {
  const location = (h.get(LocationGateway).server as any).sockets;
  const chat = h.get(ChatGateway).server as any;
  return Object.fromEntries(
    Object.entries({ location, chat }).map(([name, nsp]: [string, any]) => [
      name,
      { sockets: nsp.sockets.size, joined: nsp.adapter.sids.size, rooms: nsp.adapter.rooms.size },
    ]),
  );
}
const NOBODY = { sockets: 0, joined: 0, rooms: 0 };
const dial = (namespace: '' | '/chat', token: string) =>
  io(h.url + namespace, { auth: { token }, reconnection: false, forceNew: true, transports: ['websocket'] });
const connected = (socket: Socket) =>
  new Promise<Socket>((resolve, reject) => {
    socket.once('connect', () => resolve(socket));
    socket.once('connect_error', reject);
  });
const ask = (socket: Socket, event: string, data: object) => socket.timeout(5000).emitWithAck(event, data);

/** A phone that opens the app and a chat, does its things and goes away. */
async function visit(user: User, orderId: string, i: number) {
  const [map, chat] = await Promise.all([connected(dial('', h.token(user))), connected(dial('/chat', h.token(user)))]);
  await ask(map, 'update_location', { latitude: 40.7 + (i % 100) / 1000, longitude: -73.9 });
  await ask(chat, 'join_chat', { orderId });
  await ask(chat, 'typing', { orderId, isTyping: true });
  if (i % 10 === 0) await ask(chat, 'send_message', { id: randomUUID(), orderId, message: 'Still here' });
  if (i % 2 === 0) await ask(chat, 'leave_chat', { orderId });
  map.disconnect();
  chat.disconnect();
}

/** Everything on the server that could be subscribed to once per request or connection. */
function listeners() {
  const server = (h as any).app.getHttpServer();
  return {
    http: ['request', 'upgrade', 'connection', 'error'].map((e) => server.listenerCount(e)),
    redis: h.get(RedisService).getClient().eventNames().map((e) => h.get(RedisService).getClient().listenerCount(e)),
    database: (h.db.driver as any).master.listenerCount('error'),
    logins: (h.get(UsersService).sessionsEnded as any).observers.length,
    process: process.eventNames().map((e) => process.listenerCount(e as any)),
  };
}

describe('A server that has been up for months', () => {
  let pairs: Array<{ ann: User; ben: User; orderId: string }>;
  beforeAll(async () => {
    pairs = await many(20, async () => {
      const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
      return { ann, ben, orderId: (await h.acceptedOrder(ann, ben)).id };
    });
  });
  const visits = (rounds: number) =>
    Array.from({ length: rounds }).reduce<Promise<unknown>>(
      (before, _, r) =>
        before.then(() => Promise.all(pairs.flatMap((p, i) => [visit(p.ann, p.orderId, r + i), visit(p.ben, p.orderId, r + i + 1)]))),
      Promise.resolve(),
    );

  it('2,000 sockets that joined chats and shared locations leave nothing behind', async () => {
    await visits(1);
    const before = listeners();
    await visits(25);
    await until(() => held().location.sockets + held().chat.sockets === 0);
    expect(held()).toEqual({ location: NOBODY, chat: NOBODY });
    expect(listeners()).toEqual(before);
    const redis = h.get(RedisService).getClient();
    for (const { ann, ben } of pairs) {
      for (const who of [ann, ben]) expect(await redis.zScore('users:locations', who.id)).toBeNull();
    }
  });

  it('phones that hang up while their login is still being checked leave nothing behind', async () => {
    const before = held();
    for (let round = 0; round < 10; round++) {
      await many(40, async (i) => {
        const socket = await connected(dial(i % 2 ? '' : '/chat', h.token(pairs[i % 20].ann)));
        socket.disconnect();
      });
    }
    await pause(1000);
    expect(held()).toEqual(before);
  });

  it('logins, wrong passwords, push tokens and timer runs leave no key, timer or connection behind', async () => {
    const redis = h.get(RedisService).getClient();
    const keys = new Set(await redis.keys('*'));
    const hash = await bcrypt.hash(PASSWORD, 4);
    const people = await many(50, () => h.user('Lou', false, { password: hash }));
    const timeouts = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
    await timer();
    const timersBefore = timeouts();

    for (let round = 0; round < 4; round++) {
      await many(50, async (i) => {
        const who = people[i];
        const login = (password: string) =>
          h.http('POST', '/auth/login', { body: { identifier: who.email, password }, ip: `10.9.${round}.${i}` });
        expect((await login(PASSWORD)).status).toBe(201);
        expect((await login('Wrong123day')).status).toBe(401);
        const phone = `ExponentPushToken[uptime-${i}-${round}]`;
        expect((await h.http('POST', '/users/push-token', { as: who, body: { expoPushToken: phone } })).status).toBe(201);
      });
    }
    for (let i = 0; i < 200; i++) await timer();

    const added = (await redis.keys('*')).filter((k) => !keys.has(k) && k !== 'users:locations');
    expect(added.length).toBeGreaterThanOrEqual(200);
    const forever: string[] = [];
    for (const key of added) if ((await redis.ttl(key)) === -1) forever.push(key);
    expect(forever).toEqual([]);
    expect(timeouts()).toBeLessThanOrEqual(timersBefore + 2);
    const [db] = await h.db.query(
      `SELECT COUNT(*)::int AS open, COUNT(*) FILTER (WHERE state LIKE 'idle in transaction%')::int AS stuck
       FROM pg_stat_activity WHERE datname = current_database()`,
    );
    expect(db.open).toBeLessThanOrEqual(10);
    expect(db.stuck).toBe(0);
  });

  it('memory stays where it was after the same work many times over', async () => {
    setFlagsFromString('--expose_gc');
    const gc = runInNewContext('gc') as () => void;
    const work = async () => {
      await visits(5);
      for (let i = 0; i < 10; i++) {
        await many(20, async (j) => {
          const { ann, orderId } = pairs[j];
          await h.http('GET', '/orders/my-orders', { as: ann });
          await h.http('GET', `/chat/${orderId}/messages`, { as: ann });
          await h.http('GET', '/orders/nearby?latitude=40.8&longitude=-73.9', { as: ann });
        });
        await timer();
      }
    };
    const used = async () => {
      // The tests' own notes of what was logged, mailed and pushed
      (console.log as jest.Mock).mockClear();
      (console.error as jest.Mock).mockClear();
      h.mails.length = 0;
      pushes.length = 0;
      await pause(300);
      gc();
      gc();
      return process.memoryUsage().heapUsed / 1024 / 1024;
    };
    await work();
    await work();
    const before = await used();
    await work();
    await work();
    await work();
    expect((await used()) - before).toBeLessThan(15);
  });

  it('a timer that fires while its last run is still going does not start the same work again', async () => {
    await h.db.query('DELETE FROM monthly_payouts');
    (h.orders as any).payoutsDoneFor = null;
    let release: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let asked = 0;
    const slow = jest.spyOn(h.stripe, 'getAvailableBalanceCents').mockImplementation(async () => {
      asked++;
      await gate;
      return 0;
    });
    const runs = [timer()];
    await until(() => asked === 1);
    runs.push(timer(), timer());
    await pause(500);
    const started = asked;
    release!();
    await Promise.all(runs);
    slow.mockRestore();
    expect(started).toBe(1);
  });
});

describe('Events Stripe delivers again and again', () => {
  it('a payment and a chargeback reported 50 times each are acted on once', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const order = await h.acceptedOrder(ann, ben);
    h.mails.length = 0;
    const paid = { id: order.paymentIntentId, latest_charge: 'ch_again', metadata: { orderId: order.id } };
    const bank = { id: `dp_${order.id}`, payment_intent: order.paymentIntentId };
    for (let i = 0; i < 50; i++) {
      expect(await h.webhook('payment_intent.succeeded', paid)).toBe(200);
      expect(await h.webhook('charge.dispute.created', bank)).toBe(200);
    }
    expect((await h.order(order.id)).unsentTeamMail).toBeNull();
    expect(h.teamMails('chargeback opened')).toHaveLength(1);
  });

  it('a failed refund reported again tells the requester and the team once', async () => {
    const ann = await h.user('Ann');
    const order = await h.paidOrder(ann);
    await h.orders.cancelOrder(order.id, ann.id);
    await pause(200);
    h.mails.length = 0;
    const event = { id: `re_${order.id}`, payment_intent: order.paymentIntentId };
    for (let i = 0; i < 5; i++) expect(await h.webhook('refund.failed', event)).toBe(200);
    await pause(300);
    expect({
      team: h.teamMails('refund failed').length,
      requester: h.mails.filter((m) => m.to === ann.email).length,
    }).toEqual({ team: 1, requester: 1 });
  });
});

// ── The backlog after an outage ──────────────────────────────────────

/** `count` accepted, paid gigs whose `column` ran out `hours` or more ago, oldest first. */
async function overdue(count: number, column: 'doneAt' | 'cancelRequestedAt' | 'disputedAt', hours: number, ann: User, ben: User, title = 'Late') {
  const rows = await h.db.query(
    `INSERT INTO orders (title, "rewardAmount", status, "paymentStatus", latitude, longitude, "requesterId", "helperId",
                         "paymentIntentId", "stripeChargeId", "acceptedAt", "${column}", "updatedAt")
     SELECT $1, 20, 'ACCEPTED', 'PAID', 1, 1, $2, $3, 'pi_late_' || gen_random_uuid(), 'ch_late',
            now() - interval '30 days', t, t
     FROM (SELECT i, now() - $4 * interval '1 hour' - ($5::int - i) * interval '1 minute' AS t
           FROM generate_series(1, $5::int) i) x ORDER BY i
     RETURNING id`,
    [title, ann.id, ben.id, hours, count],
  );
  return rows.map((r) => r.id as string);
}
const statuses = async (ids: string[]) => {
  const rows = await h.db.query(`SELECT status, COUNT(*)::int AS n FROM orders WHERE id = ANY($1) GROUP BY status`, [ids]);
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
};

describe('The timers after an outage', () => {
  // What is deliberately left broken must not fill the queues of later files
  const made: User[] = [];
  const person = async (name: string, payouts = true) => {
    const user = await h.user(name, payouts);
    made.push(user);
    return user;
  };
  afterAll(async () => {
    await h.db.query(`UPDATE orders SET status = 'CANCELLED', "unsentTeamMail" = NULL WHERE "requesterId" = ANY($1)`, [
      made.map((u) => u.id),
    ]);
  });

  it('hundreds of overdue gigs are all dealt with, oldest first, past the broken ones, while people use the app', async () => {
    const [ann, ben, cat, dan] = [await person('Ann'), await person('Ben'), await person('Cat'), await person('Dan')];
    const nobody = await person('Nix', false);
    // The oldest of each kind cannot be paid or refunded
    const stuckPay = await overdue(15, 'doneAt', 200, ann, nobody);
    const pay = await overdue(200, 'doneAt', 73, ann, ben);
    const stuckRefund = await overdue(15, 'cancelRequestedAt', 200, cat, ben);
    const refund = await overdue(100, 'cancelRequestedAt', 49, ann, ben);
    const notYet = await overdue(5, 'doneAt', 1, ann, ben);

    const transfer = h.stripe.createTransfer.bind(h.stripe);
    const giveBack = h.stripe.refundPaymentIntent.bind(h.stripe);
    const slow = [
      jest.spyOn(h.stripe, 'createTransfer').mockImplementation(async (args: any) => (await pause(15), transfer(args))),
      jest.spyOn(h.stripe, 'refundPaymentIntent').mockImplementation(async (intent, orderId) => {
        await pause(15);
        if (stuckRefund.includes(orderId)) throw new Error('This charge cannot be refunded');
        return giveBack(intent, orderId);
      }),
    ];
    h.mails.length = 0;
    let over = false;
    const run = timer().then(() => (over = true));
    await until(async () => (await statuses(refund)).CANCELLED > 0);

    const answers: number[] = [];
    const timed = async (work: Promise<{ status: number }>) => {
      const from = Date.now();
      expect([200, 201]).toContain((await work).status);
      answers.push(Date.now() - from);
    };
    const [eve, fay] = [await person('Eve'), await person('Fay')];
    const gig = await h.acceptedOrder(eve, fay);
    await timed(h.http('GET', '/orders/my-orders', { as: ann }));
    await timed(h.http('GET', '/orders/nearby?latitude=40.8&longitude=-73.9', { as: fay }));
    await timed(h.http('POST', `/orders/${gig.id}/mark-done`, { as: fay }));
    await timed(h.http('POST', `/orders/${gig.id}/complete`, { as: eve }));
    expect(over).toBe(false);
    expect(Math.max(...answers)).toBeLessThan(3000);

    await run;
    slow.forEach((spy) => spy.mockRestore());
    expect(await statuses(pay)).toEqual({ COMPLETED: 200 });
    expect(await statuses(refund)).toEqual({ CANCELLED: 100 });
    expect(await statuses([...stuckPay, ...stuckRefund, ...notYet])).toEqual({ ACCEPTED: 35 });
    const paidInOrder = h.stripe.transfers.filter((t) => pay.includes(t.orderId)).map((t) => t.orderId);
    expect(paidInOrder).toEqual(pay);
    expect(h.teamMails('Helper not paid').filter((m) => stuckPay.some((id) => m.subject.includes(id)))).toHaveLength(15);

    // The next run tries the broken ones again without paying or mailing twice
    await timer();
    expect(h.stripe.transfers.filter((t) => pay.includes(t.orderId))).toHaveLength(200);
    expect(h.refundsFor({ id: refund[0] } as any)).toHaveLength(1);
    expect(h.teamMails('Helper not paid').filter((m) => stuckPay.some((id) => m.subject.includes(id)))).toHaveLength(15);
    await h.db.query(`UPDATE orders SET status = 'CANCELLED' WHERE id = ANY($1)`, [[...stuckPay, ...stuckRefund]]);
  });

  it('disputes: a dozen the judge fails on do not keep the others from their turn', async () => {
    // Earlier files' open disputes would share the turns
    await h.db.query(`UPDATE orders SET "aiReviewedAt" = now() WHERE "disputedAt" IS NOT NULL OR "cancelDeclinedAt" IS NOT NULL`);
    const [ann, ben] = [await person('Ann'), await person('Ben')];
    const broken = await overdue(12, 'disputedAt', 100, ann, ben, 'Broken');
    const good = await overdue(30, 'disputedAt', 30, ann, ben);
    const judge = (h.orders as any).disputeJudge;
    const real = judge.judge.bind(judge);
    const heard: string[] = [];
    const spy = jest.spyOn(judge, 'judge').mockImplementation(async (c: any) => {
      heard.push(c.title);
      if (c.title === 'Broken') throw new Error('The judge cannot read this one');
      return real(c);
    });
    for (let run = 0; run < 5; run++) await h.orders.settleDisputes();
    spy.mockRestore();
    const [{ waiting }] = await h.db.query(`SELECT COUNT(*)::int AS waiting FROM orders WHERE id = ANY($1) AND "aiReviewedAt" IS NULL`, [good]);
    expect(waiting).toBe(0);
    expect(heard.filter((t) => t === 'Late')).toHaveLength(30);
    expect((await statuses(broken))[OrderStatus.ACCEPTED]).toBe(12);
    await h.db.query(`UPDATE orders SET status = 'CANCELLED' WHERE id = ANY($1)`, [[...broken, ...good]]);
  });

  it('news for the team that piled up while mail was down all goes out, each once', async () => {
    const [ann, ben] = [await person('Ann'), await person('Ben')];
    const ids = await overdue(70, 'doneAt', 1, ann, ben);
    await h.db.query(`UPDATE orders SET "unsentTeamMail" = 'Payment problem: test' || chr(10) || chr(10) || 'Order: ' || id WHERE id = ANY($1)`, [ids]);
    h.mails.length = 0;
    for (let run = 0; run < 5; run++) await timer();
    const sent = h.teamMails('Payment problem: test').map((m) => m.text.split('Order: ')[1]);
    expect(sent.sort()).toEqual([...ids].sort());
  });
});
