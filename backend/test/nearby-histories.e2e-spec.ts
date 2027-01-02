/**
 * Random histories of who sees which gig, where, and who is told of new ones,
 * checked after every step against a small model.
 * A failure prints its seed and steps: NEARBY_SEEDS=17 replays it.
 */
import { randomUUID } from 'crypto';
import { NotificationsService } from '../src/notifications/notifications.service';
import { publicSpot } from '../src/orders/public-spot';
import { SafetyService } from '../src/safety/safety.service';
import { UsersService } from '../src/users/users.service';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

const SEEDS = process.env.NEARBY_SEEDS?.split(',').map(Number) ?? Array.from({ length: 40 }, (_, i) => i + 1);
/** How close to a radius either answer will do. */
const EDGE = 1;

jest.setTimeout(90000);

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

/** mulberry32, as in money-histories */
function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let h: Harness;
let pushed: Array<{ to: string; data: any }> = [];
let telling: Promise<unknown>[] = [];

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn((h.get(NotificationsService) as any).expo, 'sendPushNotificationsAsync').mockImplementation(async (m: any) => {
    pushed.push(...m);
    return [];
  });
  const orders = h.orders as any;
  const tell = orders.notifyNearbyHelpers.bind(orders);
  orders.notifyNearbyHelpers = (...args: unknown[]) => {
    const work = tell(...args);
    telling.push(work);
    return work;
  };
});
afterAll(() => h.stop());

interface Person {
  user: User;
  token: string;
  at: Point | null;
  fresh: boolean;
  alerts: boolean;
  radius: number;
  demo: boolean;
  gone: boolean;
}
interface Gig {
  id: string;
  poster: Person;
  helper: Person | null;
  status: 'PENDING' | 'ACCEPTED' | 'CANCELLED';
  exact: Point;
  /** Its helper took it more than ten minutes ago: told again when they leave. */
  longAgo?: boolean;
}

async function history(seed: number, log: string[], people: Person[], gigs: Gig[]) {
  const r = random(seed);
  const pick = <T>(of: T[]) => of[Math.floor(r() * of.length)];
  const users = h.get(UsersService);
  const safety = h.get(SafetyService);
  const blocks = new Set<string>();
  const blocked = (a: Person, b: Person) => blocks.has(`${a.user.id} ${b.user.id}`) || blocks.has(`${b.user.id} ${a.user.id}`);

  const base = pick([
    { latitude: -41.3, longitude: 174.7 },
    { latitude: -16.5, longitude: 179.999 },
    { latitude: 65.2, longitude: -179.9985 },
    { latitude: 84.9, longitude: 20 },
    { latitude: 89.6, longitude: -60 },
    { latitude: 0.0001, longitude: 0.0001 },
  ]);
  const home = near(base, 40, 70);
  /** The same building, around the corner, across town, or right at a radius from a gig. */
  const spot = (): Point => {
    const how = r();
    if (how < 0.2) return home;
    if (how < 0.4 && gigs.length) {
      return exactly(publicSpot(pick(gigs).exact), pick([500, 1000, 2000, 5000]) + pick([-3, 3]), r() * 360);
    }
    return near(base, how < 0.75 ? r() * 700 : r() * 7000, r() * 360);
  };

  const move = async (p: Person, at: Point) => {
    await users.updateUserLocation(p.user.id, { lastLatitude: at.latitude, lastLongitude: at.longitude, lastLocationUpdatedAt: new Date() });
    if (!p.gone) Object.assign(p, { at, fresh: true });
  };
  // A demo account of this history's own
  const email = `walk-demo-${randomUUID()}@test.com`;
  process.env.REVIEW_DEMO_EMAILS = email;
  for (let i = 0; i < 5; i++) {
    const demo = i === 4;
    const user = await h.user(`P${i}`, false, demo ? { email } : {});
    const radius = pick([500, 1000, 2000, 5000]);
    const token = `ExponentPushToken[${randomUUID()}]`;
    await h.db.getRepository(User).update(user.id, { notificationRadius: radius, expoPushToken: token });
    const p: Person = { user, token, at: null, fresh: false, alerts: true, radius, demo, gone: false };
    people.push(p);
    await move(p, spot());
  }

  /** Who hears of a gig that is up for grabs now. */
  const check_pushes = (gig: Gig | null, dropped?: Person) => {
    // Other pushes are about one's own gigs
    const got = pushed.filter((m) => m.data.type === 'NEW_ORDER').map((m) => ({ who: people.findIndex((p) => p.token === m.to), id: m.data.orderId })).filter((m) => m.who >= 0);
    if (!gig) return expect(got).toEqual([]);
    const spotOf = publicSpot(gig.exact);
    const must: number[] = [];
    const may: number[] = [];
    people.forEach((p, i) => {
      if (p === gig.poster || p === dropped || p.demo || gig.poster.demo || p.gone || !p.alerts || !p.at || !p.fresh) return;
      if (blocked(p, gig.poster)) return;
      const d = metres(p.at, spotOf);
      if (d <= p.radius - EDGE) must.push(i);
      else if (d <= p.radius + EDGE) may.push(i);
    });
    const who = got.map((m) => m.who);
    expect(new Set(who).size).toBe(who.length);
    expect(got.filter((m) => m.id !== gig.id)).toEqual([]);
    expect(must.filter((i) => !who.includes(i))).toEqual([]);
    expect(who.filter((i) => !must.includes(i) && !may.includes(i))).toEqual([]);
  };

  const check_views = async () => {
    for (const [i, p] of people.entries()) {
      if (p.gone) continue;
      const from = r() < 0.5 && p.at ? p.at : spot();
      for (const radius of [pick([500, 2000, 5000])]) {
        const res = await h.http('GET', `/orders/nearby?latitude=${from.latitude}&longitude=${from.longitude}&radius=${radius}`, { as: p.user });
        expect(res.status).toBe(200);
        const listed: any[] = res.body.orders.filter((o: any) => gigs.some((g) => g.id === o.id));
        const open = gigs.filter((g) => g.status === 'PENDING' && g.poster !== p && g.poster.demo === p.demo && !blocked(p, g.poster));
        for (const g of open) {
          const d = metres(from, publicSpot(g.exact));
          if (Math.abs(d - radius) > EDGE) expect([i, g.id, listed.some((o) => o.id === g.id)]).toEqual([i, g.id, d < radius]);
        }
        for (const [n, o] of listed.entries()) {
          const g = open.find((x) => x.id === o.id)!;
          expect(g).toBeDefined();
          expect({ latitude: Number(o.latitude), longitude: Number(o.longitude) }).toEqual(publicSpot(g.exact));
          expect(Math.abs(o.distance - metres(from, publicSpot(g.exact)))).toBeLessThan(EDGE);
          if (n) expect(o.distance).toBeGreaterThanOrEqual(listed[n - 1].distance);
        }
      }
      for (const g of gigs) {
        const res = await h.http('GET', `/orders/${g.id}`, { as: p.user });
        const party = g.poster === p || g.helper === p;
        const seen = party || (g.status === 'PENDING' && g.poster.demo === p.demo && !blocked(p, g.poster));
        expect([i, g.id, res.status]).toEqual([i, g.id, seen ? 200 : 404]);
        if (!seen) continue;
        const at = { latitude: Number(res.body.order.latitude), longitude: Number(res.body.order.longitude) };
        expect(at).toEqual(party ? g.exact : publicSpot(g.exact));
        if (!party) expect(JSON.stringify(res.body)).not.toMatch(/"last(Latitude|Longitude)"/);
      }
    }
  };

  const post = async (poster: Person) => {
    const exact = spot();
    const { id, paymentStatus } = await h.orders.createOrder(poster.user.id, { title: 'Carry boxes', rewardAmount: 20, ...exact });
    const gig: Gig = { id, poster, helper: null, status: 'PENDING', exact };
    gigs.push(gig);
    if (paymentStatus === 'REQUIRES_PAYMENT') {
      await h.payments.preparePayment(await h.order(id), poster.user);
      const { paymentIntentId } = await h.order(id);
      await h.webhook('payment_intent.succeeded', { id: paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } });
    }
    return gig;
  };

  for (let step = 0; step < 18; step++) {
    const here = people.filter((p) => !p.gone);
    if (!here.length) break;
    const p = pick(here);
    const open = gigs.filter((g) => g.status === 'PENDING');
    const taken = gigs.filter((g) => g.status === 'ACCEPTED');
    const what = step < 2 ? 'post' : pick(['post', 'post', 'edit', 'cancel', 'accept', 'accept', 'drop', 'expire', 'block', 'unblock',
      'alerts', 'sharing', 'move', 'move', 'day', 'suspend', 'delete', 'remove']);
    pushed = [];
    telling = [];
    let news: Gig | null = null;
    let dropped: Person | undefined;
    const who = `${people.indexOf(p)}`;
    log.push(`${step}: ${what} by ${who}`);
    if (what === 'post') {
      news = await post(p);
    } else if (what === 'edit' && open.length) {
      const g = pick(open);
      await h.orders.updateOrder(g.id, g.poster.user.id, { title: 'Carry more boxes' });
    } else if (what === 'cancel' && open.length) {
      const g = pick(open);
      await h.orders.cancelOrder(g.id, g.poster.user.id);
      g.status = 'CANCELLED';
    } else if (what === 'accept' && open.length) {
      const g = pick(open);
      if (g.poster !== p && g.poster.demo === p.demo && !blocked(p, g.poster)) {
        // Real gigs can only be taken by someone who can be paid
        await h.db.getRepository(User).update(p.user.id, { stripeAccountId: `acct_${p.user.id}`, stripePayoutsEnabled: true });
        await h.orders.acceptOrder(g.id, p.user.id);
        const longAgo = people.indexOf(p) % 2 === gigs.indexOf(g) % 2;
        if (longAgo) await h.set(g.id, { acceptedAt: new Date(Date.now() - 11 * 60_000) });
        Object.assign(g, { status: 'ACCEPTED', helper: p, longAgo });
      }
    } else if (what === 'drop' && taken.length) {
      const g = pick(taken);
      dropped = g.helper!;
      await h.orders.cancelOrder(g.id, dropped.user.id);
      if (g.poster.gone) {
        // A suspended account's gig doesn't open again
        g.status = 'CANCELLED';
      } else {
        Object.assign(g, { status: 'PENDING', helper: null });
        if (g.longAgo) news = g;
      }
    } else if (what === 'expire' && taken.length) {
      const g = pick(taken);
      await h.orders.cancelOrder(g.id, g.poster.user.id);
      await h.set(g.id, { cancelRequestedAt: new Date(Date.now() - 100 * 3600_000) });
      await h.orders.expireCancelRequests();
      g.status = 'CANCELLED';
    } else if (what === 'block' || what === 'unblock') {
      const to = pick(here.filter((x) => x !== p));
      if (to) {
        await safety[what === 'block' ? 'blockUser' : 'unblockUser'](p.user.id, to.user.id);
        blocks[what === 'block' ? 'add' : 'delete'](`${p.user.id} ${to.user.id}`);
      }
    } else if (what === 'alerts') {
      p.alerts = !p.alerts;
      await users.updatePushNotifications(p.user.id, p.alerts);
    } else if (what === 'sharing' && p.at) {
      await users.updateUserLocation(p.user.id, { lastLatitude: null, lastLongitude: null, lastLocationUpdatedAt: null } as any);
      p.at = null;
    } else if (what === 'sharing' || what === 'move') {
      await move(p, spot());
    } else if (what === 'day') {
      await h.db.query(`UPDATE users SET "lastLocationUpdatedAt" = "lastLocationUpdatedAt" - interval '25 hours' WHERE id = ANY($1)`, [
        people.map((x) => x.user.id),
      ]);
      people.forEach((x) => (x.fresh = false));
      await h.get(NotificationsService).forgetOldPositions();
      const left = await h.db.query(`SELECT id FROM users WHERE "lastLatitude" IS NOT NULL AND id = ANY($1)`, [people.map((x) => x.user.id)]);
      expect(left).toEqual([]);
    } else if (what === 'suspend') {
      await users.suspend(p.user.id);
      p.gone = true;
      const { removed, reopened } = await h.orders.closeGigsOfSuspended(p.user.id);
      for (const g of gigs) {
        if (removed.includes(g.id)) g.status = 'CANCELLED';
        if ((reopened as any[]).some((x) => (x.id ?? x) === g.id)) {
          Object.assign(g, { status: 'PENDING', helper: null });
          news = g;
          dropped = p;
        }
      }
    } else if (what === 'delete' && !gigs.some((g) => g.status !== 'CANCELLED' && (g.poster === p || g.helper === p))) {
      await users.deleteAccount(p.user.id);
      p.gone = true;
    } else if (what === 'remove' && (open.length || taken.length)) {
      const g = pick([...open, ...taken]);
      await h.orders.removeGig(g.id);
      g.status = 'CANCELLED';
    }
    await Promise.all(telling);
    // More than one gig reopened at once is told of one by one
    if (what !== 'suspend') check_pushes(news, dropped);
    await check_views();
  }
}

it.each(SEEDS)('history %d', async (seed) => {
  const log: string[] = [];
  const people: Person[] = [];
  const gigs: Gig[] = [];
  try {
    await history(seed, log, people, gigs);
  } catch (error) {
    error.message = `seed ${seed}\n${log.join('\n')}\n${error.message}`;
    throw error;
  } finally {
    // So the next history has the ocean to itself
    await h.db.query(`UPDATE orders SET status = 'CANCELLED' WHERE id = ANY($1)`, [gigs.map((g) => g.id)]);
    await h.db.query(`UPDATE users SET "lastLatitude" = NULL, "expoPushToken" = NULL, email = id || '@gone.test' WHERE id = ANY($1)`, [
      people.map((p) => p.user.id),
    ]);
  }
});
