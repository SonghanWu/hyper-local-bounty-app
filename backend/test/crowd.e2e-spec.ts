import { randomUUID } from 'crypto';
import { io, Socket } from 'socket.io-client';
import { NotificationsService } from '../src/notifications/notifications.service';
import { OrderStatus } from '../src/orders/order.entity';
import { publicSpot } from '../src/orders/public-spot';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';

/** A busy area and a busy person; then blocks and reports over a gig's life. */
let h: Harness;
const open: Socket[] = [];
let spot = 0;
/** A place of its own for every test, hundreds of km from the others. */
const newPlace = () => ({ latitude: -20 - 5 * spot++, longitude: 130 });

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(console, 'error').mockImplementation(() => undefined); // refused chat messages are logged
});
afterEach(() => open.splice(0).forEach((s) => s.disconnect()));
afterAll(() => h.stop());

type Place = { latitude: number; longitude: number };

/** `count` paid gigs going north from `place`, about 0.55 m apart. Ids, nearest first. */
async function crowd(requester: User, place: Place, count: number, extra = '', from = 1): Promise<string[]> {
  const rows = await h.db.query(
    `INSERT INTO orders (title, description, "rewardAmount", latitude, longitude, "requesterId", "paymentStatus", "createdAt")
     SELECT 'Gig ' || i, $5, 20, $1::numeric + i * 0.000005, $2::numeric, $3, 'PAID', now() - i * interval '1 minute'
     FROM generate_series($6::int, $6::int + $4::int - 1) i ORDER BY i
     RETURNING id, title`,
    [place.latitude, place.longitude, requester.id, count, extra, from],
  );
  const n = (title: string) => Number(title.slice(4));
  return rows.sort((a, b) => n(a.title) - n(b.title)).map((r) => r.id);
}

const nearby = async (who: User, place: Place, radius = 5000) => {
  const r = await h.http('GET', `/orders/nearby?latitude=${place.latitude}&longitude=${place.longitude}&radius=${radius}`, { as: who });
  expect(r.status).toBe(200);
  return r.body as { count: number; orders: Array<{ id: string; distance: number }> };
};
const ids = (list: Array<{ id: string }>) => list.map((o) => o.id);
const kb = (body: unknown) => Buffer.byteLength(JSON.stringify(body)) / 1024;

describe('A busy area', () => {
  it('thousands of open gigs: the 200 nearest, in order, however many nearer ones may not be shown', async () => {
    const place = newPlace();
    const [viewer, poster, blocked, blocker] = [await h.user('Vic'), await h.user('Pat'), await h.user('Bea'), await h.user('Bo')];
    // The 900 nearest are all gigs Vic must not see
    await crowd(viewer, place, 300);
    await crowd(blocked, place, 300, '', 301);
    await crowd(blocker, place, 300, '', 601);
    const visible = await crowd(poster, place, 2100, 'x'.repeat(1000), 901);
    await h.http('POST', `/users/${blocked.id}/block`, { as: viewer });
    await h.http('POST', `/users/${viewer.id}/block`, { as: blocker });

    const list = await nearby(viewer, place);
    expect(list.count).toBe(200);
    expect(ids(list.orders)).toEqual(visible.slice(0, 200));
    expect(list.orders.map((o) => o.distance)).toEqual(list.orders.map((o) => o.distance).sort((a, b) => a - b));
    expect(kb(list)).toBeLessThan(400);
  });

  it('a gig just inside the radius is listed and one just outside is not', async () => {
    const place = newPlace();
    const [viewer, poster] = [await h.user('Vic'), await h.user('Pat')];
    const [id] = await crowd(poster, place, 1);
    // Others know a gig by its public spot
    const spot = publicSpot(place);
    const from = async (metres: number, bearing: number) => {
      const [{ lat, lon }] = await h.db.query(
        `SELECT ST_Y(p::geometry) AS lat, ST_X(p::geometry) AS lon
         FROM (SELECT ST_Project(ST_MakePoint($2::float8, $1::float8)::geography, $3::float8, radians($4::float8)) AS p) q`,
        [spot.latitude, spot.longitude, metres, bearing],
      );
      return { latitude: lat, longitude: lon };
    };
    for (const radius of [100, 500, 10000, 50000]) {
      for (const bearing of [0, 90, 180, 270]) {
        expect(ids((await nearby(viewer, await from(radius - 0.5, bearing), radius)).orders)).toContain(id);
        expect(ids((await nearby(viewer, await from(radius + 0.5, bearing), radius)).orders)).not.toContain(id);
      }
    }
  });
});

describe('A busy person', () => {
  it('hundreds of gigs and a long chat come back whole, once and in order', async () => {
    const place = newPlace();
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const posted = await crowd(ann, place, 400, 'x'.repeat(200));
    const helped = await crowd(ben, place, 200, '', 401);
    await h.db.query(`UPDATE orders SET "helperId" = $1, status = 'COMPLETED' WHERE id = ANY($2)`, [ann.id, helped]);
    await h.db.query(`UPDATE orders SET status = 'CANCELLED' WHERE id = ANY($1)`, [posted.slice(0, 50)]);

    const r = await h.http('GET', '/orders/my-orders', { as: ann });
    expect(r.body.count).toBe(600);
    expect(ids(r.body.orders)).toEqual([...posted, ...helped]);
    expect(kb(r.body)).toBeLessThan(1024);

    const [cat, dan] = [await h.user('Cat'), await h.user('Dan')];
    const order = await h.acceptedOrder(cat, dan);
    await h.db.query(
      `INSERT INTO chat_messages ("orderId", "senderId", message, "createdAt")
       SELECT $1, CASE WHEN i % 2 = 0 THEN $2::uuid ELSE $3::uuid END, 'old ' || i,
              (SELECT "acceptedAt" FROM orders WHERE id = $1) + i * interval '1 millisecond'
       FROM generate_series(1, 1500) i`,
      [order.id, cat.id, dan.id],
    );
    await new Promise((resolve) => setTimeout(resolve, 1600));
    const socket = io(`${h.url}/chat`, { auth: { token: h.token(cat) }, reconnection: false, forceNew: true });
    open.push(socket);
    await new Promise((resolve) => socket.once('connect', () => resolve(null)));
    const burst = Array.from({ length: 40 }, (_, i) => ({ id: randomUUID(), orderId: order.id, message: `new ${i}` }));
    // Every one is also sent a second time, as after a lost connection
    await Promise.all([...burst, ...burst].map((m) => socket.timeout(5000).emitWithAck('send_message', m)));

    const expected = [...Array.from({ length: 1500 }, (_, i) => `old ${i + 1}`), ...burst.map((m) => m.message)];
    for (const who of [cat, dan]) {
      const r = await h.http('GET', `/chat/${order.id}/messages`, { as: who });
      expect(r.body.messages.map((m) => m.message)).toEqual(expected);
    }
  });
});

describe('Blocks and reports over a gig’s life', () => {
  let ann: User, ben: User;
  let place: Place;
  beforeEach(async () => {
    [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    place = newPlace();
  });

  const block = (who: User, whom: User) => h.http('POST', `/users/${whom.id}/block`, { as: who });
  const unblock = (who: User, whom: User) => h.http('DELETE', `/users/${whom.id}/block`, { as: who });
  const openGig = async (requester: User) => {
    const { id } = await h.paidOrder(requester);
    await h.set(id, place);
    return id;
  };
  /** What `viewer` can do with an open gig. */
  const reach = async (viewer: User, id: string) => ({
    listed: ids((await nearby(viewer, place)).orders).includes(id),
    opened: (await h.http('GET', `/orders/${id}`, { as: viewer })).status === 200,
  });

  it('before accepting, a block from either side hides gigs both ways until both are lifted', async () => {
    const [anns, bens] = [await openGig(ann), await openGig(ben)];
    const [from, to] = [ben, ann];
    await block(from, to);
    expect(await reach(ben, anns)).toEqual({ listed: false, opened: false });
    expect(await reach(ann, bens)).toEqual({ listed: false, opened: false });
    expect((await h.http('POST', `/orders/${anns}/accept`, { as: ben })).status).toBe(400);
    expect((await h.http('POST', `/orders/${bens}/accept`, { as: ann })).status).toBe(400);
    // Both block, one lifts: still hidden
    await block(to, from);
    await unblock(from, to);
    expect(await reach(ben, anns)).toEqual({ listed: false, opened: false });
    await unblock(to, from);
    expect(await reach(ben, anns)).toEqual({ listed: true, opened: true });
  });

  it('during the work, a block stops the chat both ways but the gig can still be finished and reported', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const message = await h.say(order, ben, 'Rude words');
    const sockets = await Promise.all(
      [ann, ben].map(async (user) => {
        const socket = io(`${h.url}/chat`, { auth: { token: h.token(user) }, reconnection: false, forceNew: true });
        open.push(socket);
        await new Promise((resolve) => socket.once('connect', () => resolve(null)));
        await socket.timeout(3000).emitWithAck('join_chat', { orderId: order.id });
        return socket;
      }),
    );
    const heard: string[] = [];
    sockets.forEach((s) => ['new_message', 'user_typing'].forEach((e) => s.on(e, () => heard.push(e))));
    await block(ann, ben);
    for (const socket of sockets) {
      const sent = await socket.timeout(3000).emitWithAck('send_message', { orderId: order.id, message: 'hello' });
      expect(sent.error).toBeDefined();
      await socket.timeout(3000).emitWithAck('typing', { orderId: order.id, isTyping: true });
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(heard).toEqual([]);
    for (const who of [ann, ben]) {
      const history = await h.http('GET', `/chat/${order.id}/messages`, { as: who });
      expect(history.body.messages).toHaveLength(1);
    }
    h.mails.length = 0;
    const report = await h.http('POST', '/reports', { as: ann, body: { messageId: message.id, orderId: order.id, reason: 'HARASSMENT' } });
    expect(report.status).toBe(201);
    // Mailed right after the answer
    for (let i = 0; i < 100 && !h.teamMails('New report').length; i++) await new Promise((r) => setTimeout(r, 20));
    expect(h.teamMails('New report')[0].text).toContain(message.id);
    expect((await h.http('POST', `/orders/${order.id}/mark-done`, { as: ben })).status).toBe(201);
    expect((await h.http('POST', `/orders/${order.id}/complete`, { as: ann })).status).toBe(201);
    expect(h.transfersFor(order)).toHaveLength(1);
  });

  it('a helper who blocks and drops out never gets the gig back, and can still be blocked and reported', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.set(order.id, place);
    await h.say(order, ben, 'I am off');
    await block(ben, ann);
    expect((await h.http('POST', `/orders/${order.id}/cancel`, { as: ben })).status).toBe(201);
    expect((await h.order(order.id)).status).toBe(OrderStatus.PENDING);
    expect(await reach(ben, order.id)).toEqual({ listed: false, opened: false });
    expect((await h.http('POST', `/orders/${order.id}/accept`, { as: ben })).status).toBe(400);
    const mine = await h.http('GET', `/orders/${order.id}`, { as: ann });
    expect(mine.body.order.lastHelper).toEqual({ id: ben.id, name: 'Ben' });
    expect((await block(ann, ben)).status).toBe(200);
    expect((await h.http('POST', '/reports', { as: ann, body: { reportedUserId: ben.id, reason: 'SAFETY' } })).status).toBe(201);
  });

  it('a helper who took it, said nothing and dropped out can be blocked too, and then stays away', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.set(order.id, place);
    expect((await h.http('POST', `/orders/${order.id}/cancel`, { as: ben })).status).toBe(201);
    const mine = (await h.http('GET', `/orders/${order.id}`, { as: ann })).body.order;
    expect(mine.earlierHelpers).toEqual([{ id: ben.id, name: 'Ben' }]);
    expect(mine.pastHelperIds).toBeUndefined();
    expect((await block(ann, ben)).status).toBe(200);
    expect((await h.http('POST', `/orders/${order.id}/accept`, { as: ben })).status).toBe(400);
    expect(await reach(ben, order.id)).toEqual({ listed: false, opened: false });
  });

  it('after completion, a block keeps the history and stops new gigs and pushes, also after one deletes their account', async () => {
    const order = await h.completedOrder(ann, ben);
    const notifications = h.get(NotificationsService);
    const pushed: string[] = [];
    const expo = jest.spyOn((notifications as any).expo, 'sendPushNotificationsAsync').mockImplementation(async (m: any) => {
      pushed.push(...m.map((x) => x.to));
      return [];
    });
    const token = `ExponentPushToken[${ben.id}]`;
    await h.db.getRepository(User).update(ben.id, {
      expoPushToken: token,
      lastLatitude: place.latitude,
      lastLongitude: place.longitude,
      lastLocationUpdatedAt: new Date(Date.now() - HOUR / 60),
    });
    const announce = () => notifications.sendNewOrderNotification(randomUUID(), 'Mow', 20, place, ann.id);
    await announce();
    expect(pushed).toEqual([token]);
    await block(ben, ann);
    await announce();
    expect(pushed).toHaveLength(1);
    expo.mockRestore();

    for (const who of [ann, ben]) {
      const mine = await h.http('GET', '/orders/my-orders', { as: who });
      expect(ids(mine.body.orders)).toEqual([order.id]);
    }
    expect((await h.http('DELETE', '/users/me', { as: ann })).status).toBe(200);
    const list = await h.http('GET', '/users/me/blocks', { as: ben });
    expect(list.body.blocks).toEqual([expect.objectContaining({ id: ann.id, name: 'Deleted user' })]);
    expect((await h.http('POST', '/reports', { as: ben, body: { orderId: order.id, reason: 'SCAM' } })).status).toBe(201);
  });
});
