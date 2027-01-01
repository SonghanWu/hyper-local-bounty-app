import { randomUUID } from 'crypto';
import { io, Socket } from 'socket.io-client';
import { formatDistance, NotificationsService } from '../src/notifications/notifications.service';
import { publicSpot } from '../src/orders/public-spot';
import { UsersService } from '../src/users/users.service';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/**
 * Is "nearby" true? Random gigs and people, the answer worked out here on the
 * WGS84 ellipsoid, and compared with the list and the push. Strangers know a gig
 * by its public spot, so that is what everything is measured to.
 * SEEDS=1,2,3 repeats a failing run.
 */
const SEEDS = process.env.SEEDS
  ? process.env.SEEDS.split(',').map(Number)
  : Array.from({ length: 3 }, () => 1 + Math.floor(Math.random() * 1e9));
/** How close to a radius either answer will do. */
const EDGE = 1;
const LIMIT = 200;
const run = randomUUID().slice(0, 8);
// Demo accounts of this file's own
const REVIEW = [`review-a-${run}@test.com`, `review-b-${run}@test.com`];
const TESTER = [`tester-a-${run}@test.com`, `tester-b-${run}@test.com`];
process.env.REVIEW_DEMO_EMAILS = REVIEW.join(',');
process.env.TESTER_DEMO_EMAILS = TESTER.join(',');

let h: Harness;
let pushed: Array<{ to: string; body: string; data: any }> = [];
const open: Socket[] = [];
jest.setTimeout(90000);

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn((h.get(NotificationsService) as any).expo, 'sendPushNotificationsAsync').mockImplementation(async (m: any) => {
    pushed.push(...m);
    return [];
  });
});
beforeEach(() => (pushed = []));
afterEach(() => open.splice(0).forEach((s) => s.disconnect()));
afterAll(() => h.stop());

interface Point { latitude: number; longitude: number }
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;
const fixed = (n: number) => Math.round(n * 1e8) / 1e8;

/** Vincenty's distance in metres on WGS84 (not for points on opposite sides of the earth). */
function metres(a: Point, b: Point): number {
  const major = 6378137;
  const f = 1 / 298.257223563;
  const minor = major * (1 - f);
  const L = rad(((((b.longitude - a.longitude) % 360) + 540) % 360) - 180);
  const u1 = Math.atan((1 - f) * Math.tan(rad(a.latitude)));
  const u2 = Math.atan((1 - f) * Math.tan(rad(b.latitude)));
  let lambda = L;
  for (let i = 0; i < 200; i++) {
    const x = Math.cos(u2) * Math.sin(lambda);
    const y = Math.cos(u1) * Math.sin(u2) - Math.sin(u1) * Math.cos(u2) * Math.cos(lambda);
    const sin = Math.hypot(x, y);
    if (sin === 0) return 0;
    const cos = Math.sin(u1) * Math.sin(u2) + Math.cos(u1) * Math.cos(u2) * Math.cos(lambda);
    const sigma = Math.atan2(sin, cos);
    const alpha = (Math.cos(u1) * Math.cos(u2) * Math.sin(lambda)) / sin;
    const cos2a = 1 - alpha * alpha;
    const m = cos2a ? cos - (2 * Math.sin(u1) * Math.sin(u2)) / cos2a : 0;
    const C = (f / 16) * cos2a * (4 + f * (4 - 3 * cos2a));
    const next = L + (1 - C) * f * alpha * (sigma + C * sin * (m + C * cos * (-1 + 2 * m * m)));
    if (Math.abs(next - lambda) > 1e-12) {
      lambda = next;
      continue;
    }
    const k = (cos2a * (major * major - minor * minor)) / (minor * minor);
    const A = 1 + (k / 16384) * (4096 + k * (-768 + k * (320 - 175 * k)));
    const B = (k / 1024) * (256 + k * (-128 + k * (74 - 47 * k)));
    const d = B * sin * (m + (B / 4) * (cos * (-1 + 2 * m * m) - (B / 6) * m * (-3 + 4 * sin * sin) * (-3 + 4 * m * m)));
    return minor * A * (sigma - d);
  }
  throw new Error('No distance');
}

/** About `distance` metres from `from` (on a ball; the truth is always measured with metres()). */
function near(from: Point, distance: number, bearing: number): Point {
  const d = distance / 6371008;
  const [p, t] = [rad(from.latitude), rad(bearing)];
  const lat = Math.asin(Math.sin(p) * Math.cos(d) + Math.cos(p) * Math.sin(d) * Math.cos(t));
  const lon = rad(from.longitude) + Math.atan2(Math.sin(t) * Math.sin(d) * Math.cos(p), Math.cos(d) - Math.sin(p) * Math.sin(lat));
  return { latitude: fixed(deg(lat)), longitude: fixed(((deg(lon) + 540) % 360) - 180) };
}

/** `distance` metres from `from` by metres(), to within a millimetre. */
function exactly(from: Point, distance: number, bearing: number): Point {
  let aim = distance;
  for (let i = 0; i < 6; i++) aim += distance - metres(from, near(from, aim, bearing));
  return near(from, aim, bearing);
}

function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const between = (min: number, max: number) => min + next() * (max - min);
  const pick = <T>(list: T[]) => list[Math.floor(next() * list.length)];
  return { next, between, pick };
}

/** An empty stretch of southern ocean. */
let spots = 0;
const newSpot = (): Point => ({ latitude: fixed(-58 + Math.random() * 10), longitude: fixed(40 + spots++ + Math.random() / 2) });

interface Gig extends Point {
  id: string; requesterId: string; status: string; paymentStatus: string;
  demoGroup: string | null; rewardAmount: number; createdAt: number;
}
function gig(requester: User, at: Point, more: Partial<Gig> = {}): Gig {
  return {
    id: randomUUID(), requesterId: requester.id, latitude: at.latitude, longitude: at.longitude,
    status: 'PENDING', paymentStatus: 'PAID', demoGroup: null, rewardAmount: 20,
    createdAt: Date.now() - Math.floor(Math.random() * 1e8), ...more,
  };
}
async function seedGigs(gigs: Gig[]): Promise<Gig[]> {
  await h.db.query(
    `INSERT INTO orders (id, title, "rewardAmount", latitude, longitude, "requesterId", status, "paymentStatus", "isDemo", "demoGroup", "createdAt")
     SELECT g.id, 'Gig', g."rewardAmount", g.latitude, g.longitude, g."requesterId", g.status::orders_status_enum, g."paymentStatus",
            g."demoGroup" IS NOT NULL, g."demoGroup", to_timestamp(g."createdAt" / 1000.0)
     FROM json_to_recordset($1) g(id uuid, "rewardAmount" numeric, latitude numeric, longitude numeric,
       "requesterId" uuid, status text, "paymentStatus" text, "demoGroup" text, "createdAt" float8)`,
    [JSON.stringify(gigs)],
  );
  return gigs;
}

interface Listed { id: string; distance: number; latitude: string; longitude: string; rewardAmount: string }
async function list(who: User, at: Point, radius?: number): Promise<Listed[]> {
  const query = `latitude=${at.latitude}&longitude=${at.longitude}${radius === undefined ? '' : `&radius=${radius}`}`;
  const r = await h.http('GET', `/orders/nearby?${query}`, { as: who });
  expect([query, r.status]).toEqual([query, 200]);
  expect(r.body.count).toBe(r.body.orders.length);
  return r.body.orders;
}

/**
 * Compares the list with the gigs this viewer may see (`allowed`), measured
 * here. Returns what is wrong, so that a failure shows all of it.
 */
function faults(listed: Listed[], allowed: Gig[], at: Point, radius: number): string[] {
  const wrong: string[] = [];
  const mine = new Map(allowed.map((g) => [g.id, { ...g, d: metres(at, publicSpot(g)) }]));
  const shown = new Set(listed.map((o) => o.id));
  if (shown.size !== listed.length) wrong.push('a gig twice');
  const full = listed.length === LIMIT;
  const farthest = listed.length ? listed[listed.length - 1].distance : 0;
  for (const g of mine.values()) {
    const inside = g.d <= radius - EDGE && (!full || g.d < farthest - EDGE);
    if (inside && !shown.has(g.id)) wrong.push(`missing: ${g.d.toFixed(2)} m of ${radius} m, at ${g.latitude},${g.longitude}`);
  }
  listed.forEach((o, i) => {
    const g = mine.get(o.id);
    if (!g) return wrong.push(`should not be listed: ${o.id}`);
    if (g.d > radius + EDGE) wrong.push(`too far: ${g.d.toFixed(2)} m of ${radius} m`);
    if (Math.abs(o.distance - g.d) > EDGE) wrong.push(`says ${o.distance} m, is ${g.d.toFixed(2)} m`);
    if (Number(o.rewardAmount) !== g.rewardAmount) wrong.push(`says $${o.rewardAmount}, is $${g.rewardAmount}`);
    if (i && o.distance < listed[i - 1].distance) wrong.push(`out of order at ${i}`);
  });
  return wrong;
}

const block = (who: User, whom: User) => h.http('POST', `/users/${whom.id}/block`, { as: who });
const demo = (email: string) => h.user('Demo', false, { email });
const usersTable = () => h.db.getRepository(User);
const phone = (u: Pick<User, 'id'>) => `ExponentPushToken[${u.id}]`;
const MINUTE = 60_000;
const ago = (minutes: number) => new Date(Date.now() - minutes * MINUTE);

/** Someone with the app on their phone, last seen at `at`. */
async function person(at: Point | null, more: Partial<User> = {}): Promise<User> {
  const user = await h.user('Nia');
  await usersTable().update(user.id, {
    expoPushToken: phone(user),
    ...(at && { lastLatitude: at.latitude, lastLongitude: at.longitude, lastLocationUpdatedAt: new Date() }),
    ...more,
  });
  return user;
}

/** News of a gig at `at`; which of `people` were told, and what. */
async function announce(at: Point, poster: User, people: User[]) {
  pushed = [];
  await h.get(NotificationsService).sendNewOrderNotification(randomUUID(), 'Mow', 20, at, poster.id);
  const mine = new Map(people.map((p) => [phone(p), p.id]));
  return new Map(pushed.filter((m) => mine.has(m.to)).map((m) => [mine.get(m.to)!, m]));
}

/** Someone's app, connected as it is while open. */
async function app(user: User): Promise<Socket> {
  const socket = io(h.url, { auth: { token: h.token(user) }, reconnection: false, forceNew: true });
  open.push(socket);
  await new Promise((resolve) => socket.once('connect', () => resolve(null)));
  return socket;
}
const share = async (socket: Socket, at: Point) =>
  expect((await socket.timeout(5000).emitWithAck('update_location', at)).success).toBe(true);

/** Posted and paid through the API, as the app does it. */
async function post(requester: User, at: Point, title = 'Carry boxes') {
  const r = await h.http('POST', '/orders', { as: requester, body: { title, rewardAmount: 20, ...at } });
  expect(r.status).toBe(201);
  const { id } = r.body.order;
  await h.payments.preparePayment(await h.order(id), requester);
  const { paymentIntentId } = await h.order(id);
  await h.webhook('payment_intent.succeeded', { id: paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } });
  return id as string;
}

describe.each(SEEDS)('A random neighbourhood, seed %d', (seed) => {
  const R = random(seed);
  const centre: Point = { latitude: fixed(R.between(-58, -48)), longitude: fixed(R.between(40, 100)) };
  const somewhere = (max = 12000) => near(centre, Math.sqrt(R.next()) * max, R.between(0, 360));
  let real: User[], reviewers: User[];
  let gigs: Gig[];
  const blocks: Array<[string, string]> = [];

  beforeAll(async () => {
    real = [];
    for (let i = 0; i < 6; i++) real.push(await h.user('Rae'));
    reviewers = await Promise.all(REVIEW.map(async (email) => (await usersTable().findOneBy({ email })) ?? demo(email)));
    gigs = await seedGigs([
      ...Array.from({ length: 150 }, () =>
        gig(R.pick(real), somewhere(), {
          status: R.pick(['PENDING', 'PENDING', 'PENDING', 'PENDING', 'ACCEPTED', 'COMPLETED', 'CANCELLED']),
          paymentStatus: R.pick(['PAID', 'PAID', 'PAID', 'NOT_REQUIRED', 'REQUIRES_PAYMENT', 'REFUNDED', 'CANCELLED']),
          rewardAmount: Math.round(R.between(5, 500)),
        }),
      ),
      ...Array.from({ length: 20 }, () =>
        gig(R.pick(reviewers), somewhere(), { demoGroup: 'review', paymentStatus: 'NOT_REQUIRED' }),
      ),
    ]);
    for (let i = 0; i < 4; i++) {
      const [a, b] = [R.pick(real), R.pick(real)];
      if (a !== b && (await block(a, b)).status === 200) blocks.push([a.id, b.id]);
    }
  });

  const allowed = (viewer: User) => {
    const isDemo = REVIEW.includes(viewer.email);
    return gigs.filter(
      (g) =>
        g.status === 'PENDING' &&
        // Without a card payment only between demo accounts
        (g.paymentStatus === 'PAID' || (g.paymentStatus === 'NOT_REQUIRED' && !!g.demoGroup)) &&
        g.requesterId !== viewer.id &&
        (g.demoGroup !== null) === isDemo &&
        !blocks.some(([a, b]) => (a === viewer.id && b === g.requesterId) || (b === viewer.id && a === g.requesterId)),
    );
  };

  it('lists exactly what is within the radius, with true distances, nearest first', async () => {
    const own = new Set(gigs.map((g) => g.id));
    const wrong: string[] = [];
    for (let i = 0; i < 40; i++) {
      const viewer = R.pick([...real, ...real, ...reviewers]);
      const at = somewhere();
      const radius = R.pick([undefined, 100, 500, 1000, 2000, 5000, 10000, 50000, Math.round(R.between(100, 20000))]);
      const listed = (await list(viewer, at, radius)).filter((o) => own.has(o.id));
      wrong.push(...faults(listed, allowed(viewer), at, radius ?? 1000).map((w) => `seed ${seed}, search ${i}: ${w}`));
    }
    expect(wrong).toEqual([]);
  });

  it('tells exactly the people whose own radius reaches the gig and whose position is current', async () => {
    const people: Array<{ user: User; at: Point | null; radius: number; fit: boolean; blocked: boolean }> = [];
    const poster = await h.user('Pia');
    for (let i = 0; i < 60; i++) {
      const at = R.next() < 0.1 ? null : somewhere(6000);
      const radius = R.pick([500, 1000, 2000, 5000]);
      const off = R.next() < 0.15;
      const age = R.pick([0, 1, 31, 600, 1438, 1442, 3000]);
      const noToken = R.next() < 0.1;
      const user = await person(at, {
        notificationRadius: radius,
        pushNotificationsEnabled: !off,
        ...(at && { lastLocationUpdatedAt: ago(age) }),
        ...(noToken && { expoPushToken: null as any }),
      });
      const blocked = R.next() < 0.1;
      if (blocked) await (R.next() < 0.5 ? block(user, poster) : block(poster, user));
      people.push({ user, at, radius, fit: !!at && !off && !noToken && age < 24 * 60, blocked });
    }
    for (const email of [REVIEW[0], TESTER[0]]) {
      const user = (await usersTable().findOneBy({ email })) ?? (await demo(email));
      await usersTable().update(user.id, {
        expoPushToken: phone(user), lastLatitude: centre.latitude, lastLongitude: centre.longitude, lastLocationUpdatedAt: new Date(),
      });
      people.push({ user, at: centre, radius: 5000, fit: false, blocked: false });
    }
    const wrong: string[] = [];
    for (let i = 0; i < 6; i++) {
      const at = somewhere(4000);
      const told = await announce(at, poster, people.map((p) => p.user));
      for (const p of people) {
        const d = p.at ? metres(at, p.at) : Infinity;
        const message = told.get(p.user.id);
        const should = p.fit && !p.blocked && d <= p.radius - EDGE;
        const may = p.fit && !p.blocked && d <= p.radius + EDGE;
        if (should && !message) wrong.push(`not told at ${d.toFixed(1)} m of ${p.radius} m`);
        if (!may && message) wrong.push(`told at ${d.toFixed(1)} m of ${p.radius} m (fit ${p.fit}, blocked ${p.blocked})`);
        if (message && (Math.abs(message.data.distance - d) > EDGE || !message.body.includes(`(${formatDistance(message.data.distance)} away)`)))
          wrong.push(`told "${message.body}" at ${d.toFixed(1)} m`);
      }
    }
    expect(wrong.map((w) => `seed ${seed}: ${w}`)).toEqual([]);
  });
});

describe('Hard places on the globe', () => {
  it.each([
    ['across the 180° meridian, on the equator', { latitude: 0.001, longitude: 179.999 }],
    ['across the 180° meridian, far south', { latitude: -70, longitude: -179.99 }],
    ['exactly on the 180° meridian', { latitude: -55, longitude: 180 }],
    ['by the north pole', { latitude: 89.99, longitude: 20 }],
    ['on the north pole', { latitude: 90, longitude: 0 }],
    ['on the south pole', { latitude: -90, longitude: 77 }],
  ])('%s: the list and the push are still right to the metre', async (_, centre) => {
    const [viewer, poster] = [await h.user('Vic'), await h.user('Pat')];
    const gigs: Gig[] = [];
    for (const radius of [100, 2000, 5000]) {
      for (const bearing of [0, 90, 180, 270]) {
        for (const d of [radius - 2, radius + 2]) gigs.push(gig(poster, exactly(centre, d, bearing)));
      }
    }
    await seedGigs(gigs);
    const own = new Set(gigs.map((g) => g.id));
    const wrong: string[] = [];
    for (const radius of [100, 2000, 5000]) {
      const listed = (await list(viewer, centre, radius)).filter((o) => own.has(o.id));
      wrong.push(...faults(listed, gigs, centre, radius));
    }
    const [inside, outside] = [
      await person(exactly(centre, 1998, 90), { notificationRadius: 2000 }),
      await person(exactly(centre, 2002, 270), { notificationRadius: 2000 }),
    ];
    const told = await announce(centre, poster, [inside, outside]);
    expect([wrong, [...told.keys()]]).toEqual([[], [inside.id]]);
    await usersTable().update([inside.id, outside.id], { lastLocationUpdatedAt: ago(25 * 60) });
    await h.db.query(`UPDATE orders SET status = 'CANCELLED' WHERE id = ANY($1)`, [[...own]]);
  });

  it('the edge of the radius: a gig is found with the very distance the list gave for it', async () => {
    const centre = newSpot();
    const [viewer, poster] = [await h.user('Vic'), await h.user('Pat')];
    const [g] = await seedGigs([gig(poster, near(centre, 1234.5, 33))]);
    const [{ distance }] = await list(viewer, centre, 5000);
    expect((await list(viewer, centre, distance + 0.001)).map((o) => o.id)).toEqual([g.id]);
    expect(await list(viewer, centre, distance - 0.01)).toEqual([]);
  });
});

describe('Many gigs', () => {
  it('more than 200 at one address: the newest 200, the same ones every time, however far the search', async () => {
    const centre = newSpot();
    const [viewer, poster] = [await h.user('Vic'), await h.user('Pat')];
    const now = Date.now();
    // Pairs posted in the same second are ties all the way down
    const gigs = await seedGigs(
      Array.from({ length: 230 }, (_, i) => gig(poster, centre, { createdAt: now - Math.floor(i / 2) * 1000 })),
    );
    const newest = [...gigs].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1)).slice(0, LIMIT);
    for (const radius of [200, 200, 50000]) {
      expect((await list(viewer, centre, radius)).map((o) => o.id)).toEqual(newest.map((g) => g.id));
    }
  });

  it('more than 200 in reach: the nearest are kept, however they were posted', async () => {
    const centre = newSpot();
    const R = random(SEEDS[0]);
    const [viewer, poster] = [await h.user('Vic'), await h.user('Pat')];
    const gigs = await seedGigs(Array.from({ length: 500 }, () => gig(poster, near(centre, R.between(0, 9000), R.between(0, 360)))));
    const nearest = [...gigs]
      .sort((a, b) => metres(centre, publicSpot(a)) - metres(centre, publicSpot(b)) || b.createdAt - a.createdAt).slice(0, LIMIT);
    const listed = await list(viewer, centre, 10000);
    expect(listed.map((o) => o.id)).toEqual(nearest.map((g) => g.id));
  });
});

describe('The list follows what happens to a gig', () => {
  it('not before payment, then listed; new words show; gone when taken or cancelled; back when dropped', async () => {
    const centre = newSpot();
    const [ann, ben, cat] = [await h.user('Ann'), await h.user('Ben'), await h.user('Cat')];
    const r = await h.http('POST', '/orders', { as: ann, body: { title: 'Mow', rewardAmount: 20, ...centre } });
    const { id } = r.body.order;
    const seen = async () => (await list(cat, centre, 200)).map((o: any) => [o.id, o.title]);
    expect(await seen()).toEqual([]);
    await h.payments.preparePayment(await h.order(id), ann);
    const { paymentIntentId } = await h.order(id);
    await h.webhook('payment_intent.succeeded', { id: paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } });
    expect(await seen()).toEqual([[id, 'Mow']]);
    expect((await h.http('PUT', `/orders/${id}`, { as: ann, body: { title: 'Mow twice' } })).status).toBe(200);
    expect(await seen()).toEqual([[id, 'Mow twice']]);
    // A gig can't be moved after helpers have seen where it is
    expect((await h.http('PUT', `/orders/${id}`, { as: ann, body: { latitude: 0, longitude: 0 } })).status).toBe(400);
    expect((await h.http('POST', `/orders/${id}/accept`, { as: ben })).status).toBe(201);
    expect(await seen()).toEqual([]);
    expect((await h.http('POST', `/orders/${id}/cancel`, { as: ben })).status).toBe(201);
    expect(await seen()).toEqual([[id, 'Mow twice']]);
    expect((await h.http('POST', `/orders/${id}/cancel`, { as: ann })).status).toBe(201);
    expect(await seen()).toEqual([]);
  });

  it('a tester sees testers’ gigs from the other side of the world with true distances, and nobody else does', async () => {
    const [here, there] = [newSpot(), { latitude: 51.5, longitude: -0.12 }];
    const [a, b] = await Promise.all(TESTER.map(async (email) => (await usersTable().findOneBy({ email })) ?? demo(email)));
    const gigs = await seedGigs([gig(a, there, { demoGroup: 'tester', paymentStatus: 'NOT_REQUIRED' })]);
    const listed = (await list(b, here, 100)).filter((o) => o.id === gigs[0].id);
    expect(listed).toHaveLength(1);
    // Over thousands of km Vincenty and PostGIS agree to well under a metre
    expect(Math.abs(listed[0].distance - metres(here, publicSpot(there)))).toBeLessThan(EDGE);
    expect((await list(await h.user('Vic'), there, 50000)).map((o) => o.id)).not.toContain(gigs[0].id);
  });
});

describe('Who hears of a new gig, as they move', () => {
  it('follows the phone: moved away, moved back, sharing off, sharing on, app closed, a day later', async () => {
    const [centre, away] = [newSpot(), newSpot()];
    const [poster, ben] = [await h.user('Pat'), await person(null)];
    const socket = await app(ben);
    const told = async (at: Point) => (await announce(at, poster, [ben])).has(ben.id);
    await share(socket, centre);
    expect([await told(centre), await told(away)]).toEqual([true, false]);
    await share(socket, away);
    expect([await told(centre), await told(away)]).toEqual([false, true]);
    expect((await socket.timeout(5000).emitWithAck('stop_sharing', {})).success).toBe(true);
    expect([await told(centre), await told(away)]).toEqual([false, false]);
    await share(socket, centre);
    socket.disconnect();
    expect(await told(centre)).toBe(true);
    await usersTable().update(ben.id, { lastLocationUpdatedAt: ago(24 * 60 + 0.1) });
    expect(await told(centre)).toBe(false);
    await usersTable().update(ben.id, { lastLocationUpdatedAt: ago(24 * 60 - 0.5) });
    expect(await told(centre)).toBe(true);
    await h.http('PATCH', '/users/me', { as: ben, body: { notificationRadius: 500 } });
    expect(await told(exactly(centre, 600, 0))).toBe(false);
    await h.http('PATCH', '/users/me', { as: ben, body: { notificationRadius: 1000 } });
    expect(await told(exactly(centre, 600, 0))).toBe(true);
  });

  it('a slow position sent just before switching off does not come back afterwards', async () => {
    const ben = await person(null);
    const socket = await app(ben);
    const users = h.get(UsersService);
    const update = users.updateUserLocation.bind(users);
    const slow = jest.spyOn(users, 'updateUserLocation').mockImplementationOnce(async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      return update(...args);
    });
    const reported = share(socket, newSpot());
    expect((await socket.timeout(5000).emitWithAck('stop_sharing', {})).success).toBe(true);
    await reported;
    slow.mockRestore();
    expect((await usersTable().findOneByOrFail({ id: ben.id })).lastLatitude).toBeNull();
  });

  it('every push about a posted gig is for a gig that person finds in the list, at the same distance', async () => {
    const centre = newSpot();
    const R = random(SEEDS[0] + 1);
    const poster = await h.user('Pat');
    const people: Array<{ user: User; at: Point; radius: number }> = [];
    for (let i = 0; i < 15; i++) {
      const at = near(centre, R.between(0, 6000), R.between(0, 360));
      const radius = R.pick([500, 1000, 2000, 5000]);
      people.push({ user: await person(at, { notificationRadius: radius }), at, radius });
    }
    pushed = [];
    const id = await post(poster, centre);
    for (const { user, at, radius } of people) {
      const message = pushed.find((m) => m.to === phone(user) && m.data.orderId === id);
      const found = (await list(user, at, radius)).find((o) => o.id === id);
      expect([metres(publicSpot(centre), at), !!message]).toEqual([metres(publicSpot(centre), at), !!found]);
      if (message) expect(Math.abs(message.data.distance - found!.distance)).toBeLessThan(0.01);
    }
  });
});

describe('Where people and gigs are', () => {
  it('only the two people involved learn the exact place, whatever others search or are told', async () => {
    const [home, away] = [newSpot(), newSpot()];
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const sam = await person(near(home, 300, 80), { notificationRadius: 2000 });
    const id = await post(ann, home);
    const spot = publicSpot(home);
    const place = async (who: User) => {
      const { order } = (await h.http('GET', `/orders/${id}`, { as: who })).body;
      return { latitude: Number(order.latitude), longitude: Number(order.longitude), isApproximate: !!order.isApproximate };
    };
    const exact = { ...home, isApproximate: false };
    expect(await place(ann)).toEqual(exact);
    expect(await place(sam)).toEqual({ ...spot, isApproximate: true });
    const [listed] = await list(sam, home, 1000);
    expect(listed).toMatchObject(spot);
    // Measuring from around it, or trying radii, only finds the public spot
    for (const bearing of [0, 120, 240]) {
      const from = exactly(spot, 700, bearing);
      expect((await list(sam, from, 1000))[0].distance).toBeCloseTo(700, 1);
      expect([(await list(sam, from, 699)).length, (await list(sam, from, 701)).length]).toEqual([0, 1]);
    }
    const news = pushed.find((m) => m.to === phone(sam))!;
    expect(news.data.distance).toBeCloseTo(metres(spot, near(home, 300, 80)), 1);
    expect((await h.http('GET', `/orders/nearby?latitude=${away.latitude}&longitude=${away.longitude}`, { as: sam })).body.count).toBe(0);

    expect((await h.http('POST', `/orders/${id}/accept`, { as: ben })).status).toBe(201);
    expect(await place(ben)).toEqual(exact);
    expect((await h.http('GET', `/orders/${id}`, { as: sam })).status).toBe(404);
  });

  it('the public spot is near the place, on the globe, and the same for a whole home', () => {
    const R = random(SEEDS[0] + 2);
    const at = (latitude: number, longitude: number) => ({ latitude: fixed(latitude), longitude: fixed(longitude) });
    const places = [
      at(90, 0), at(-90, 77), at(0, 180), at(0, -180), at(89.9999, 179.9999), at(-89.5, -180),
      ...Array.from({ length: 3000 }, () => at(R.between(-90, 90), R.between(-180, 180))),
    ];
    const seen = places.map((p) => ({ p, spot: publicSpot(p), off: metres(p, publicSpot(p)) }));
    expect(seen.filter(({ off, spot }) => off > 160 || Math.abs(spot.latitude) > 90 || Math.abs(spot.longitude) > 180)).toEqual([]);
    expect(seen.reduce((sum, { off }) => sum + off, 0) / seen.length).toBeGreaterThan(60);
    // The public spot gives nothing more away when it is looked up itself
    expect(seen.filter(({ spot }) => metres(publicSpot(spot), spot) > 1)).toEqual([]);
  });

  it('an empty latitude or longitude is missing, not zero', async () => {
    const who = await h.user('Vic');
    for (const query of ['latitude=&longitude=', 'latitude=40.8&longitude=', 'latitude=%20&longitude=-73.9']) {
      expect([query, (await h.http('GET', `/orders/nearby?${query}`, { as: who })).status]).toEqual([query, 400]);
    }
  });

  it('nobody is given another person’s last position', async () => {
    const centre = newSpot();
    const [ann, ben] = [await person(null), await person(null)];
    const theirs = near(centre, 321, 45);
    await share(await app(ben), theirs);
    const id = await post(ann, centre);
    expect((await h.http('POST', `/orders/${id}/accept`, { as: ben })).status).toBe(201);
    const answers = await Promise.all(
      [`/orders/${id}`, '/orders/my-orders', `/chat/${id}/messages`].map((path) => h.http('GET', path, { as: ann })),
    );
    const text = JSON.stringify(answers.map((a) => a.body));
    for (const secret of ['lastLatitude', 'lastLongitude', String(theirs.latitude).slice(0, 8), 'expoPushToken', ben.email]) {
      expect(text).not.toContain(secret);
    }
  });
});
