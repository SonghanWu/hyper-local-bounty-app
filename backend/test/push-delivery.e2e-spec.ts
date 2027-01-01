import { randomUUID } from 'crypto';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { io } from 'socket.io-client';
import { gunzipSync } from 'zlib';
import { expoClient, NotificationsService } from '../src/notifications/notifications.service';
import { Order, OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { MailService } from '../src/mail/mail.service';
import { Harness } from './harness';
import { LIMITS } from '../src/orders/fair-use';

// One person takes and cancels more here than anyone may (fair-use.e2e-spec.ts has the limits)
Object.assign(LIMITS, { gigsToDo: 1000, paidCancels: 1000 });

/**
 * Whether pushes reach the people they are meant for. The real Expo library
 * talks to a stand-in for Expo on this machine. Every gig has a spot of its
 * own, so people from other tests and files are never nearby.
 */
const expoValues = require('expo-server-sdk/build/ExpoClientValues');
let h: Harness;
let expo: Server;
const realUrl = expoValues.sendApiUrl;

interface Push { to: string; title: string; body: string; data: any }
type Ticket = { status: 'ok'; id: string } | { status: 'error'; message: string; details: { error: string } };
type Answer = { status: number; body: unknown } | 'hang';
const ok: Ticket = { status: 'ok', id: 'receipt' };
const tickets = (messages: Push[], ticket: (m: Push) => Ticket = () => ok): Answer => ({
  status: 200,
  body: { data: messages.map(ticket) },
});
const ticketError = (error: string): Ticket => ({ status: 'error', message: error, details: { error } });
const refuse = (status: number, code: string, details?: unknown): Answer => ({
  status,
  body: { errors: [{ code, message: code, details }] },
});

let answer: (messages: Push[], request: number) => Answer | Promise<Answer>;
/** Pushes Expo took (answered "ok" for). */
let delivered: Push[] = [];
/** Every request Expo got, whatever it answered. */
let requests: Push[][] = [];

jest.setTimeout(90000);
/** How long a fixed product may take to give up on a silent Expo. */
const PATIENCE = 40000;
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: () => unknown, ms = 5000) => {
  for (const end = Date.now() + ms; !(await what()); await pause(20)) {
    if (Date.now() > end) return false;
  }
  return true;
};
/** Wait for something that has to happen; a timeout fails the test. */
const must = async (what: () => unknown, ms?: number) => expect(await until(what, ms)).toBe(true);
/** Time for anything still on its way. */
const settle = () => pause(400);

beforeAll(async () => {
  expo = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      let raw = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') raw = gunzipSync(raw);
      const messages: Push[] = JSON.parse(raw.toString());
      requests.push(messages);
      const a = await answer(messages, requests.length);
      if (a === 'hang') return;
      const data = (a.body as { data?: Ticket[] }).data;
      if (a.status === 200 && data) delivered.push(...messages.filter((_, i) => data[i].status === 'ok'));
      res.writeHead(a.status, { 'Content-Type': 'application/json' }).end(JSON.stringify(a.body));
    });
  });
  await new Promise<void>((r) => expo.listen(0, r));
  expoValues.sendApiUrl = `http://127.0.0.1:${(expo.address() as AddressInfo).port}/push`;
  h = await Harness.start();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(async () => {
  expoValues.sendApiUrl = realUrl;
  expo.closeAllConnections();
  expo.close();
  await h.stop();
});
beforeEach(() => {
  // A client of its own, so a request left hanging by one test can't starve the next
  (h.get(NotificationsService) as any).expo = expoClient({ retryMinTimeout: 10 });
  answer = (m) => tickets(m);
  delivered = [];
  requests = [];
});
afterEach(async () => {
  answer = (m) => tickets(m);
  expo.closeAllConnections(); // ends anything left hanging
  await settle();
});

interface Spot { latitude: number; longitude: number }
let spots = 0;
const newSpot = (): Spot => ({ latitude: -40 + spots++, longitude: -140 + Math.random() });
const phone = (user: Pick<User, 'id'>) => `ExponentPushToken[${user.id}]`;
const users = () => h.db.getRepository(User);
const tokenOf = async (user: User) => (await users().findOneByOrFail({ id: user.id })).expoPushToken;

/** Someone with the app on their phone; `metres` north of `spot` if given. */
async function person(name: string, spot?: Spot, metres = 0): Promise<User> {
  const user = await h.user(name);
  await users().update(user.id, {
    expoPushToken: phone(user),
    ...(spot && {
      lastLatitude: spot.latitude + metres / 111000,
      lastLongitude: spot.longitude,
      lastLocationUpdatedAt: new Date(),
    }),
  });
  return user;
}
/** Many neighbours, nearest first. */
async function crowd(count: number, spot: Spot): Promise<User[]> {
  return users().save(
    Array.from({ length: count }, (_, i) => {
      const id = randomUUID();
      return users().create({
        id,
        name: 'Neighbour',
        email: `n_${id}@test.com`,
        password: 'not-a-hash',
        expoPushToken: phone({ id }),
        lastLatitude: spot.latitude + i / 111000,
        lastLongitude: spot.longitude,
        lastLocationUpdatedAt: new Date(),
      });
    }),
  );
}

/** A gig posted through the API, not yet paid for. */
async function post(requester: User, spot: Spot, title = 'Carry boxes'): Promise<string> {
  const r = await h.http('POST', '/orders', { as: requester, body: { title, rewardAmount: 20, ...spot } });
  expect(r.status).toBe(201);
  const { id } = await h.db.getRepository(Order).findOneByOrFail({ requesterId: requester.id, title: title.trim() });
  return id;
}
/** Stripe's news that the gig is paid for, which is when the neighbours hear of it. */
async function pay(requester: User, orderId: string) {
  await h.payments.preparePayment(await h.order(orderId), requester);
  const { paymentIntentId } = await h.order(orderId);
  expect(
    await h.webhook('payment_intent.succeeded', {
      id: paymentIntentId,
      latest_charge: `ch_${orderId}`,
      metadata: { orderId },
    }),
  ).toBeLessThan(300);
}
async function gig(requester: User, spot: Spot, title?: string): Promise<string> {
  const id = await post(requester, spot, title);
  await pay(requester, id);
  return id;
}
const act = async (user: User, path: string, body: unknown = {}) =>
  expect((await h.http('POST', path, { as: user, body })).status).toBeLessThan(300);
const pushesTo = (user: Pick<User, 'id'>) => delivered.filter((p) => p.to === phone(user));
const timesTold = (people: User[]) => people.map((u) => pushesTo(u).length);

describe('A phone that no longer has the app', () => {
  it('is forgotten after news of a gig nearby, only that one, and not tried again', async () => {
    const spot = newSpot();
    const [ann, gone, cat] = [await person('Ann'), await person('Gone', spot), await person('Cat', spot, 10)];
    answer = (m) => tickets(m, (p) => (p.to === phone(gone) ? ticketError('DeviceNotRegistered') : ok));
    await gig(ann, spot);
    await must(() => pushesTo(cat).length === 1);
    await until(async () => (await tokenOf(gone)) === null, 2000);
    expect(await tokenOf(cat)).toBe(phone(cat));
    requests = [];
    await gig(ann, spot, 'Walk dog');
    await must(() => pushesTo(cat).length === 2);
    expect(requests.flat().map((p) => p.to)).toEqual([phone(cat)]);
  });

  it('is forgotten after news about one’s own gig', async () => {
    const spot = newSpot();
    const [ann, ben] = [await person('Ann'), await person('Ben')];
    const id = await gig(ann, spot);
    answer = (m) => tickets(m, () => ticketError('DeviceNotRegistered'));
    await act(ben, `/orders/${id}/accept`);
    await must(() => requests.length === 1);
    await until(async () => (await tokenOf(ann)) === null, 2000);
    expect(await tokenOf(ann)).toBeNull();
  });

  it('does not take along the new phone registered while Expo was answering', async () => {
    const spot = newSpot();
    const [ann, ben] = [await person('Ann'), await person('Ben', spot)];
    const fresh = `ExponentPushToken[new-${ben.id}]`;
    answer = async (m) => {
      await act(ben, '/users/push-token', { expoPushToken: fresh });
      return tickets(m, () => ticketError('DeviceNotRegistered'));
    };
    await gig(ann, spot);
    await must(() => requests.length === 1);
    await settle();
    expect(await tokenOf(ben)).toBe(fresh);
  });

  it('other ticket errors cost nobody their token, and the next gig still goes to them', async () => {
    const spot = newSpot();
    const ann = await person('Ann');
    const errors = ['MessageTooBig', 'MessageRateExceeded', 'InvalidCredentials'];
    const people = [await person('Ben', spot), await person('Cat', spot, 10), await person('Dan', spot, 20)];
    answer = (m) => tickets(m, (p) => ticketError(errors[people.findIndex((u) => phone(u) === p.to)]));
    await gig(ann, spot);
    await must(() => requests.length === 1);
    await settle();
    expect(await Promise.all(people.map(tokenOf))).toEqual(people.map(phone));
    answer = (m) => tickets(m);
    await gig(ann, spot, 'Walk dog');
    await must(() => timesTold(people).every((n) => n === 1));
  });
});

describe('Expo refusing a request', () => {
  it('phones of two Expo projects in one batch: everyone is still told, once', async () => {
    const spot = newSpot();
    const ann = await person('Ann');
    const ours = [await person('Ben', spot), await person('Cat', spot, 10)];
    const theirs = await person('Old', spot, 20); // still on a build from another project
    answer = (m) => {
      const other = m.filter((p) => p.to === phone(theirs)).map((p) => p.to);
      const rest = m.filter((p) => p.to !== phone(theirs)).map((p) => p.to);
      return other.length && rest.length
        ? refuse(400, 'PUSH_TOO_MANY_EXPERIENCE_IDS', { '@pingig/app': rest, '@old/app': other })
        : tickets(m);
    };
    await gig(ann, spot);
    await until(() => timesTold([...ours, theirs]).every((n) => n === 1), 3000);
    await settle();
    expect(timesTold([...ours, theirs])).toEqual([1, 1, 1]);
  });

  it('one message Expo won’t take: the rest of the batch is still told, once', async () => {
    const spot = newSpot();
    const ann = await person('Ann');
    const fine = [await person('Ben', spot), await person('Cat', spot, 20)];
    const bad = await person('Bad', spot, 10);
    answer = (m) => (m.some((p) => p.to === phone(bad)) ? refuse(400, 'VALIDATION_ERROR') : tickets(m));
    await gig(ann, spot);
    await until(() => timesTold(fine).every((n) => n === 1), 3000);
    await settle();
    expect(timesTold(fine)).toEqual([1, 1]);
  });

  it('more than 100 nearby and one batch fails: all the other batches still go, once each', async () => {
    const spot = newSpot();
    const ann = await person('Ann');
    const people = await crowd(230, spot);
    let failed: string[] = [];
    answer = (m, n) => {
      if (n !== 2) return tickets(m);
      failed = m.map((p) => p.to);
      return refuse(500, 'INTERNAL');
    };
    await gig(ann, spot);
    await must(() => delivered.length >= 130);
    await settle();
    expect(failed).toHaveLength(100);
    const expected = people.map(phone).filter((t) => !failed.includes(t));
    expect(delivered.map((p) => p.to).sort()).toEqual(expected.sort());
  });

  it('a momentary 502 does not lose the news that a helper took the gig', async () => {
    const spot = newSpot();
    const [ann, ben] = [await person('Ann'), await person('Ben')];
    const id = await gig(ann, spot);
    answer = (m, n) => (n === 1 ? refuse(502, 'BAD_GATEWAY') : tickets(m));
    await act(ben, `/orders/${id}/accept`);
    await until(() => pushesTo(ann).length === 1, 8000);
    expect(pushesTo(ann)).toHaveLength(1);
  });
});

describe('What arrives', () => {
  it('the longest title, all emoji, arrives whole and within Expo’s size limit', async () => {
    const spot = newSpot();
    const [ann, ben] = [await person('Ann'), await person('Ben', spot, 1900)];
    const title = '👨‍👩‍👧‍👦'.repeat(14); // 98 of the 100 characters allowed, 350 bytes
    const id = await gig(ann, spot, title);
    await must(() => pushesTo(ben).length === 1);
    await act(ben, `/orders/${id}/accept`);
    await act(ben, `/orders/${id}/mark-done`);
    await must(() => pushesTo(ann).length === 2);
    for (const p of delivered) {
      expect(p.body).toContain(title);
      expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThan(4096);
    }
  });
});

describe('Expo not answering', () => {
  it('posting, paying, accepting and confirming answer promptly and stay done', async () => {
    const spot = newSpot();
    const [ann, ben] = [await person('Ann'), await person('Ben', spot)];
    answer = () => 'hang';
    const quick = async <T>(step: Promise<T>): Promise<T> => {
      const start = Date.now();
      const result = await step;
      expect(Date.now() - start).toBeLessThan(5000);
      return result;
    };
    const id = await quick(post(ann, spot));
    await quick(pay(ann, id));
    await quick(act(ben, `/orders/${id}/accept`));
    await quick(act(ben, `/orders/${id}/mark-done`));
    await quick(act(ann, `/orders/${id}/complete`));
    expect(requests.length).toBeGreaterThan(0);
    expo.closeAllConnections(); // Expo gives up in the end
    await settle();
    expect((await h.order(id)).status).toBe(OrderStatus.COMPLETED);
    expect(h.transfersFor(await h.order(id))).toHaveLength(1);
  });

  it('one request that gets no answer does not keep the other batches waiting for good', async () => {
    const spot = newSpot();
    const ann = await person('Ann');
    await crowd(230, spot);
    answer = (m, n) => (n === 1 ? 'hang' : tickets(m));
    await gig(ann, spot);
    await until(() => delivered.length >= 130, PATIENCE);
    expect(delivered.length).toBeGreaterThanOrEqual(130);
  });

  it('pushes work again once Expo is back, without restarting the server', async () => {
    const spot = newSpot();
    const ben = await person('Ben');
    const waiting: Array<[User, string]> = [];
    for (let i = 0; i < 7; i++) {
      const ann = await person('Ann');
      waiting.push([ann, await gig(ann, spot)]);
    }
    const [last, ...stuck] = waiting.reverse();
    answer = () => 'hang';
    for (const [, id] of stuck) await act(ben, `/orders/${id}/accept`);
    await must(() => requests.length === 6);
    answer = (m) => tickets(m); // Expo is well again
    await act(ben, `/orders/${last[1]}/accept`);
    await until(() => pushesTo(last[0]).length === 1, PATIENCE);
    expect(pushesTo(last[0])).toHaveLength(1);
  });

  it('a hanging push does not hold up the payment of other disputed gigs', async () => {
    const orders: Order[] = [];
    for (let i = 0; i < 2; i++) {
      const [ann, ben] = [await person('Ann'), await person('Ben')];
      const order = await h.disputedOrder(ann, ben);
      await h.say(order, ben, 'I did it [fake:payout]');
      // Reviewed before any dispute left over from elsewhere
      await h.db.query(`UPDATE orders SET "updatedAt" = '2000-01-0${i + 1}' WHERE id = $1`, [order.id]);
      orders.push(order);
    }
    await settle();
    answer = () => 'hang';
    const sweep: Promise<void> = (h.orders as any).sweep();
    const paid = async () => (await Promise.all(orders.map((o) => h.order(o.id)))).every((o) => o.status === OrderStatus.COMPLETED);
    await until(paid, PATIENCE);
    const statuses = (await Promise.all(orders.map((o) => h.order(o.id)))).map((o) => o.status);
    answer = (m) => tickets(m);
    expo.closeAllConnections();
    await sweep;
    expect(statuses).toEqual([OrderStatus.COMPLETED, OrderStatus.COMPLETED]);
  });
});

describe('Changes between posting and the push', () => {
  it('notifications off, account deleted, logged out or blocked: only the others are told', async () => {
    const spot = newSpot();
    const ann = await person('Ann');
    const [off, deleted, out, blocked, blocker, stays] = [
      await person('Off', spot),
      await person('Del', spot),
      await person('Out', spot),
      await person('Blocked', spot),
      await person('Blocker', spot),
      await person('Stays', spot),
    ];
    const id = await post(ann, spot);
    // What the older app's log out does: turns notifications off
    const socket = io(h.url, { auth: { token: h.token(off) }, reconnection: false, forceNew: true });
    await new Promise<void>((r) => socket.once('connect', () => r()));
    await socket.timeout(3000).emitWithAck('logout');
    socket.disconnect();
    expect((await h.http('DELETE', '/users/me', { as: deleted })).status).toBeLessThan(300);
    await act(out, '/auth/forget-phone', { expoPushToken: phone(out) });
    await act(ann, `/users/${blocked.id}/block`);
    await act(blocker, `/users/${ann.id}/block`);
    await pay(ann, id);
    await must(() => pushesTo(stays).length === 1);
    await settle();
    expect(requests.flat().map((p) => p.to)).toEqual([phone(stays)]);
  });
});

describe('The right person, once', () => {
  it('a chat message is announced to the other person, without its words, and once if it is sent again', async () => {
    const spot = newSpot();
    const [ann, ben] = [await person('Ann'), await person('Ben')];
    const orderId = await gig(ann, spot);
    await act(ben, `/orders/${orderId}/accept`);
    await must(() => pushesTo(ann).length === 1);
    delivered = [];
    const socket = io(`${h.url}/chat`, { auth: { token: h.token(ben) }, reconnection: false, forceNew: true });
    await new Promise<void>((r) => socket.once('connect', () => r()));
    const message = { id: randomUUID(), orderId, message: 'The door code is 4711' };
    for (let i = 0; i < 2; i++) expect((await socket.timeout(3000).emitWithAck('send_message', message)).success).toBe(true);
    await must(() => pushesTo(ann).length === 1);
    await settle();
    expect([pushesTo(ann).length, pushesTo(ben).length]).toEqual([1, 0]);
    expect(delivered[0]).toMatchObject({
      body: 'Ben sent you a message about "Carry boxes"',
      data: { type: 'CHAT_MESSAGE', orderId },
    });
    expect(JSON.stringify(delivered)).not.toContain('4711');

    // Expo hanging or a block doesn't get in the way of the chat itself
    answer = () => 'hang';
    const start = Date.now();
    expect((await socket.timeout(3000).emitWithAck('send_message', { orderId, message: 'Hello?' })).success).toBe(true);
    expect(Date.now() - start).toBeLessThan(3000);
    await must(() => requests.flat().some((p) => p.data.type === 'CHAT_MESSAGE' && !delivered.includes(p)));
    requests = [];
    await act(ann, `/users/${ben.id}/block`);
    expect((await socket.timeout(3000).emitWithAck('send_message', { orderId, message: 'Hello??' })).error).toBeTruthy();
    socket.disconnect();
    await settle();
    expect(requests).toEqual([]);
  });

  it('a returned payout is told to that helper once, however often Stripe says so', async () => {
    const [helper, other] = [await person('Ben'), await person('Cat')];
    const { stripeAccountId } = await users().findOneByOrFail({ id: helper.id });
    const event = {
      type: 'payout.failed',
      account: stripeAccountId,
      data: { object: { id: `po_${helper.id}`, amount: 4250 } },
    };
    const send = () => h.http('POST', '/payments/webhook', { body: event });
    await Promise.all([send(), send(), send()]);
    await send();
    await must(() => delivered.length > 0);
    await settle();
    expect(delivered.map((p) => [p.to, p.data.type])).toEqual([[phone(helper), 'PAYOUT_RETURNED']]);
    expect(delivered[0].body).toContain('$42.50');
    expect(pushesTo(other)).toEqual([]);
  });

  it('a returned payout that Expo turned down while mail was down is mailed later', async () => {
    const helper = await person('Ben');
    const { stripeAccountId } = await users().findOneByOrFail({ id: helper.id });
    const event = { type: 'payout.failed', account: stripeAccountId, data: { object: { id: `po_${helper.id}`, amount: 4250 } } };
    const send = () => h.http('POST', '/payments/webhook', { body: event });
    answer = (m) => tickets(m, () => ticketError('MessageRateExceeded'));
    const mail = jest.spyOn(h.get(MailService), 'send').mockRejectedValueOnce(new Error('mail is down'));
    expect((await send()).status).toBeLessThan(300);
    expect(delivered).toEqual([]);

    await (h.orders as any).retryMails();
    expect(mail.mock.calls.filter(([to]) => to === helper.email)).toHaveLength(2);
    // Stripe repeats its events: told once
    expect((await send()).status).toBeLessThan(300);
    expect(mail.mock.calls.filter(([to]) => to === helper.email)).toHaveLength(2);
  });

  it('a dispute settled twice at the same moment tells each person once and pays once', async () => {
    const [ann, ben] = [await person('Ann'), await person('Ben')];
    const order = await h.disputedOrder(ann, ben);
    await must(() => delivered.length === 3).catch((e) => { throw new Error(`LEN ${JSON.stringify(delivered)} REQ ${requests.length}`); }); // accepted, done, disputed
    delivered = [];
    const results = await Promise.allSettled([
      h.orders.resolveDispute(order.id, 'payout'),
      h.orders.resolveDispute(order.id, 'payout'),
    ]);
    await settle();
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(timesTold([ann, ben])).toEqual([1, 1]);
    expect(h.transfersFor(order)).toHaveLength(1);
  });
});

it('every push names the Android channel the app creates, and alerts about gigs nearby expire', async () => {
  const spot = newSpot();
  const [ann, ben] = [await person('Ann'), await person('Ben', spot, 100)];
  const id = await post(ann, spot);
  await pay(ann, id);
  await must(() => delivered.some((p) => p.to === phone(ben)));
  await h.orders.acceptOrder(id, ben.id);
  await must(() => delivered.some((p) => p.to === phone(ann)));
  const [near, news] = [ben, ann].map((who) => delivered.find((p) => p.to === phone(who)) as any);
  // mobile/src/services/notification.service.ts
  expect(near).toMatchObject({ channelId: 'default', ttl: 6 * 3600 });
  expect(news.channelId).toBe('default');
  // Someone accepted, or the money came back: that is still news days later
  expect(news.ttl).toBeUndefined();
});
