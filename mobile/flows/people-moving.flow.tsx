/**
 * People on the move: a day's walk, a tunnel, a wandering GPS, the sharing
 * switch, and who is told about a new gig nearby. Each test says what should happen.
 */
import fs from 'fs';
import { database, Network, phoneFor, stripeEvent, type Phone } from './support';
import { emailFor, logIn, logOut, newcomer, openMyGig, somewhere } from './support/people';
import { paidGig } from './support/seed';
import { PIN } from './support/pin';

type Spot = { latitude: number; longitude: number };
/** A spot so many meters north. */
const north = ({ latitude, longitude }: Spot, meters: number) => ({
  latitude: latitude + meters / 111_200,
  longitude,
});

/** The phones' clocks can be moved on, instead of waiting, or held still. */
const realNow = Date.now.bind(Date);
let ahead = 0;
let heldAt: number | undefined;
beforeAll(() => void jest.spyOn(Date, 'now').mockImplementation(() => (heldAt ?? realNow()) + ahead));
afterEach(() => void (heldAt = undefined));

/** Some seconds later the phone finds itself somewhere else. */
async function walk(phone: Phone, spot: Spot, seconds = 30) {
  ahead += seconds * 1000;
  await phone.walkTo(spot);
}

const myId = async (phone: Phone) => (await phone.call('get', '/users/me')).user.id as string;

function kept(id: string): Spot | null {
  const [row] = database('SELECT "lastLatitude" AS latitude, "lastLongitude" AS longitude FROM users WHERE id = $1', [id]);
  return row?.latitude === null || !row ? null : { latitude: Number(row.latitude), longitude: Number(row.longitude) };
}

const metersApart = (a: Spot | null, b: Spot) =>
  a ? Math.round(Math.hypot(a.latitude - b.latitude, a.longitude - b.longitude) * 111_200) : Infinity;

/** The live connection is up once a gig can be posted. */
async function connected(phone: Phone) {
  for (const end = realNow() + 15_000; !phone.buttons().includes('Post a gig') && realNow() < end; ) await phone.rest();
  expect(phone.buttons()).toContain('Post a gig');
}

async function share(phone: Phone) {
  await connected(phone);
  await phone.toggle('Share my location');
}

/** Wait for the server to have this person here; says how far off it still is. */
async function serverOff(phone: Phone, id: string, spot: Spot) {
  let off = metersApart(kept(id), spot);
  for (const end = realNow() + 10_000; off > 5 && realNow() < end; ) {
    await phone.rest();
    off = metersApart(kept(id), spot);
  }
  return off;
}

async function rests(phone: Phone, times = 8) {
  for (let i = 0; i < times; i++) await phone.rest();
}

/** How far the list says a gig is. */
async function listed(phone: Phone, distance: string) {
  await phone.sees(new RegExp(`^${distance} away, posted`));
}

// ── Following someone about ──────────────────────────────────────────

test("a day's walk: list, map and the server's idea of where they are all follow, and never jump back", async () => {
  const home = somewhere();
  const office = north(home, 3000);
  const ann = await newcomer(phoneFor('Ann'), home);
  await paidGig(ann, 'By the house');
  const ben = await newcomer(phoneFor('Ben'), home);
  const id = await myId(ben);
  await listed(ben, '0 m');
  await share(ben);
  expect(await serverOff(ben, id, home)).toBeLessThan(5);

  // Half way, pulling the list down
  await walk(ben, north(home, 600));
  await ben.pullToRefresh();
  await ben.sees(/^(59\d|60\d) m away, posted/);
  expect(await serverOff(ben, id, north(home, 600))).toBeLessThan(5);

  // Phone away for the ride in. It is slow to find itself and still remembers home
  await ben.goTo('background');
  await walk(ben, office, 1200);
  ben.device.gpsMs = 1500;
  ben.device.lastKnown = home;
  await ben.goTo('active');
  await ben.sees('No gigs within 1 km');
  await ben.tap('Map');
  await ben.sees('0 gigs within 2 km');
  await ben.tap('10 km');
  await ben.sees('1 gig within 10 km');
  await ben.tap(PIN);
  await ben.sees('3 km away');
  await ben.tap('Nearby');
  ahead += 30_000;
  await ben.pullToRefresh();
  await rests(ben, 25);
  await ben.sees('No gigs within 1 km');
  await ben.doesNotSee(/ away, posted/);
  expect(metersApart(kept(id), office)).toBeLessThan(5);
});

test('into a tunnel and out far away: no fixes, then everything is about the new place', async () => {
  const start = somewhere();
  const end = north(start, 8000);
  const ann = await newcomer(phoneFor('Ann'), start);
  await paidGig(ann, 'At the near end');
  const cat = await newcomer(phoneFor('Cat'), end);
  await paidGig(cat, 'At the far end');
  const ben = await newcomer(phoneFor('Ben'), start);
  const id = await myId(ben);
  await ben.sees('At the near end');
  await share(ben);

  // Ten minutes without a fix, then the other end
  await walk(ben, end, 600);
  expect(await serverOff(ben, id, end)).toBeLessThan(5);
  await ben.pullToRefresh();
  await ben.sees('At the far end');
  await ben.doesNotSee('At the near end');
  await ben.tap('Map');
  await ben.sees('1 gig within 2 km');
});

test('the iPhone loses its position for a moment: the server and the map go on following', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  await share(ann);
  await ann.tap('Map');
  await ann.until(() => ann.device.watchers.size === 2, 'sharing and the map to follow');
  [...ann.device.watchFailures].forEach((fail) => fail());
  expect(ann.device.watchers.size).toBe(0);
  await new Promise((resolve) => setTimeout(resolve, 11_000));
  await ann.until(() => ann.device.watchers.size === 2, 'both to follow again');
  // Leaving the map and switching off still end them
  await ann.tap('Nearby');
  await ann.until(() => ann.device.watchers.size === 1, 'the map to stop following');
  [...ann.device.watchFailures].forEach((fail) => fail());
  await logOut(ann);
  await new Promise((resolve) => setTimeout(resolve, 11_000));
  expect(ann.device.watchers.size).toBe(0);
}, 90_000);

test('walking with the app open: after the map has found the new place, the list is about it too', async () => {
  const start = somewhere();
  const end = north(start, 3000);
  const ann = await newcomer(phoneFor('Ann'), start);
  await paidGig(ann, 'Left behind');
  const ben = await newcomer(phoneFor('Ben'), start);
  await ben.sees('Left behind');
  await share(ben);
  await walk(ben, end, 1800);
  await ben.tap('Map');
  await ben.sees('0 gigs within 2 km');
  await ben.tap('Nearby');
  // 3 km away, and the list shows gigs within 1 km
  await ben.doesNotSee('Left behind');
});

test('standing still while the GPS wanders tens of meters: the list holds still and the server stays close', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  await paidGig(ann, 'Down the road');
  const ben = await newcomer(phoneFor('Ben'), north(spot, 200));
  const id = await myId(ben);
  await ben.sees(/^(19|20)\d m away, posted/);
  const before = ben.lines().find((line) => / away, posted/.test(line))!.split(', posted')[0];
  await share(ben);
  for (const drift of [15, -20, 10, -15, 0, 20]) {
    await walk(ben, north(spot, 200 + drift), 10);
    await ben.tap('Map');
    await ben.tap('Nearby');
    await ben.sees(new RegExp(`^${before}, posted`));
    expect(await serverOff(ben, id, north(spot, 200 + drift))).toBeLessThan(5);
  }
});

test('signal lost on the way and then standing still: once it is back, the server learns where they are', async () => {
  const network = await Network.start();
  try {
    const home = somewhere();
    const there = north(home, 4000);
    const ben = await newcomer(phoneFor('Ben', network), home);
    const id = await myId(ben);
    await ben.sees(/^No gigs within/);
    await ben.toggle('Share my location');
    expect(await serverOff(ben, id, home)).toBeLessThan(5);

    network.cut();
    await rests(ben);
    await walk(ben, there, 600);
    await rests(ben);
    network.restore();
    ahead += 60_000;
    // They sit down and look at the phone, long enough for it to reconnect
    await ben.goTo('background');
    await ben.goTo('active');
    await rests(ben, 60);
    expect(metersApart(kept(id), there)).toBeLessThan(5);
  } finally {
    network.stop();
  }
});

test('a rough first fix corrected a moment later: the server keeps the good one', async () => {
  const home = somewhere();
  const rough = north(home, 1500);
  const ben = await newcomer(phoneFor('Ben'), home);
  const id = await myId(ben);
  await ben.sees(/^No gigs within/);
  ben.device.location = rough;
  ahead += 30_000;
  await connected(ben);
  // The two fixes are two seconds apart, however slow this computer is
  heldAt = realNow();
  await ben.toggle('Share my location');
  expect(await serverOff(ben, id, rough)).toBeLessThan(5);
  // GPS locks on two seconds later, and they don't move after that
  await walk(ben, home, 2);
  heldAt = undefined;
  await rests(ben, 40);
  expect(metersApart(kept(id), home)).toBeLessThan(5);
});

test('sharing on: it follows from every screen; off, logged out or deleted: nothing more is kept', async () => {
  const home = somewhere();
  const ann = await newcomer(phoneFor('Ann'), home);
  await paidGig(ann, 'Sweep the path');
  const email = emailFor('Ben');
  const ben = await newcomer(phoneFor('Ben'), home, email);
  const id = await myId(ben);
  await share(ben);
  let meters = 0;
  const moveOn = async () => {
    meters += 100;
    await walk(ben, north(home, meters));
  };

  for (const screen of ['Map', 'My gigs', 'Wallet', 'Profile', 'Nearby']) {
    await ben.tap(screen);
    await moveOn();
    expect({ screen, off: (await serverOff(ben, id, north(home, meters))) < 5 }).toEqual({ screen, off: true });
  }
  await ben.tap('Sweep the path');
  await ben.sees('Requester');
  await moveOn();
  expect(await serverOff(ben, id, north(home, meters))).toBeLessThan(5);
  await ben.goBack();

  await ben.toggle('Share my location');
  await moveOn();
  await ben.tap('Map');
  await ben.tap('Nearby');
  await rests(ben);
  expect(kept(id)).toBeFalsy();
  expect(ben.device.watchers.size).toBe(0);

  await share(ben);
  expect(await serverOff(ben, id, north(home, meters))).toBeLessThan(5);
  const atLogout = north(home, meters);
  await logOut(ben);
  await moveOn();
  await rests(ben);
  expect(ben.device.watchers.size).toBe(0);
  expect(metersApart(kept(id), atLogout)).toBeLessThan(5);

  await logIn(ben, email);
  await ben.sees('Gigs near you');
  await ben.tap('Profile');
  await ben.tap('Delete account');
  await ben.answer('Delete account?', 'Delete');
  await ben.answer('Account deleted');
  await moveOn();
  await rests(ben);
  expect(ben.device.watchers.size).toBe(0);
  expect(kept(id)).toBeNull();
});

// ── Who is told about a new gig nearby ───────────────────────────────

interface Push {
  to: string;
  title: string;
  body: string;
  data: { type: string; orderId: string };
}

const newToken = () => `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;

/** New-gig messages the server has sent to this address. */
const pushesTo = (token: string, orderId?: string): Push[] =>
  fs
    .readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8')
    .split('\n')
    .slice(0, -1) // The last one may be half written
    .filter((line) => line.startsWith('FLOW push '))
    .map((line) => JSON.parse(line.slice('FLOW push '.length)) as Push)
    .filter((push) => push.to === token && push.data.type === 'NEW_ORDER' && (!orderId || push.data.orderId === orderId));

/** Someone with notifications on, at home with location shared. */
async function listener(name: string, spot: Spot, email = emailFor(name)) {
  const phone = phoneFor(name);
  phone.device.pushToken = newToken();
  await newcomer(phone, spot, email);
  const id = await myId(phone);
  await share(phone);
  expect(await serverOff(phone, id, spot)).toBeLessThan(5);
  return { phone, id, email, token: phone.device.pushToken! };
}

/** Post, and wait until the person who is surely near has been told: the rest went out with it. */
async function postedNear(requester: Phone, witness: { phone: Phone; token: string }, title: string) {
  const id = await paidGig(requester, title);
  for (let i = 0; i < 60 && !pushesTo(witness.token, id).length; i++) await witness.phone.rest();
  expect(pushesTo(witness.token, id)).toHaveLength(1);
  return id;
}

const told = (who: { token: string }, orderId: string) => pushesTo(who.token, orderId).map((p) => p.body);

/** The one message they got, with the distance in it rounded to the nearest fifty meters. */
const toldOnce = (who: { token: string }, orderId: string) =>
  told(who, orderId).map((body) => body.replace(/\((\d+) m away\)/, (_, m) => `(${Math.round(m / 50) * 50} m away)`));

async function chooseRadius(phone: Phone, radius: string) {
  await phone.tap('Profile');
  await phone.tap(radius);
  await phone.tap('Save changes');
  await phone.answer('Changes saved');
  await phone.tap('Nearby');
}

test('a new gig: each neighbour is told once, at the distance they are now and only as far out as they asked', async () => {
  const spot = somewhere();
  const ann = await listener('Ann', spot);
  const near = await listener('Ned', spot);
  const ben = await listener('Ben', north(spot, 800));
  const cat = await listener('Cat', north(spot, 800));
  const dan = await listener('Dan', spot);
  await chooseRadius(cat.phone, '500 m');
  await dan.phone.call('post', `/users/${ann.id}/block`);

  const first = await postedNear(ann.phone, near, 'Water the plants');
  expect(toldOnce(ben, first)).toEqual(['Water the plants - $20.00 (800 m away)']);
  expect(told(cat, first)).toEqual([]);
  expect(told(dan, first)).toEqual([]);
  expect(told(ann, first)).toEqual([]);
  // Stripe says it again: nobody hears it twice
  await stripeEvent('payment_intent.succeeded', { id: `again_${first}`, latest_charge: `ch_${first}`, metadata: { orderId: first } });

  // Ben walks out of range, Cat walks closer
  await walk(ben.phone, north(spot, 2600));
  await walk(cat.phone, north(spot, 300));
  expect(await serverOff(ben.phone, ben.id, north(spot, 2600))).toBeLessThan(5);
  expect(await serverOff(cat.phone, cat.id, north(spot, 300))).toBeLessThan(5);
  const second = await postedNear(ann.phone, near, 'Feed the cat');
  expect(told(ben, second)).toEqual([]);
  expect(toldOnce(cat, second)).toEqual(['Feed the cat - $20.00 (300 m away)']);
  expect(pushesTo(near.token, first)).toHaveLength(1);

  await chooseRadius(ben.phone, '5 km');
  const third = await postedNear(ann.phone, near, 'Move a table');
  expect(toldOnce(ben, third)).toEqual(['Move a table - $20.00 (2.6 km away)']);
});

test('a gig not paid for is told to nobody; paid later, once', async () => {
  const spot = somewhere();
  const ann = await listener('Ann', spot);
  const ben = await listener('Ben', spot);
  ann.phone.device.card = 'cancel';
  await ann.phone.tap('Post a gig');
  await ann.phone.type('What do you need done?', 'Pay me later');
  await ann.phone.type('Reward in dollars', '20');
  await ann.phone.tap('Continue to payment');
  await ann.phone.answer('Payment needed');
  await rests(ben.phone);
  expect(pushesTo(ben.token)).toEqual([]);

  ann.phone.device.card = 'pay';
  await openMyGig(ann.phone, 'Pay me later');
  await ann.phone.tap(/^Pay \$/);
  for (let i = 0; i < 60 && !pushesTo(ben.token).length; i++) await ben.phone.rest();
  await rests(ben.phone);
  expect(pushesTo(ben.token).map((p) => p.body)).toEqual(['Pay me later - $20.00 (0 m away)']);
});

test('pocketed or closed, a neighbour is still told for a while; logged out, not at all', async () => {
  const spot = somewhere();
  const ann = await listener('Ann', spot);
  const asleep = await listener('Sam', spot);
  const closed = await listener('Cleo', spot);
  const out = await listener('Otto', spot);
  await asleep.phone.goTo('background');
  await closed.phone.closeApp();
  await logOut(out.phone);
  const witness = await listener('Wes', spot);

  const first = await postedNear(ann.phone, witness, 'Carry a sofa');
  expect(told(asleep, first)).toHaveLength(1);
  expect(told(closed, first)).toHaveLength(1);
  expect(told(out, first)).toEqual([]);

  // A day on, the server no longer says where they are
  database('UPDATE users SET "lastLocationUpdatedAt" = now() - interval \'25 hours\' WHERE id = ANY($1)', [
    [asleep.id, closed.id],
  ]);
  const second = await postedNear(ann.phone, witness, 'Carry a bed');
  expect(told(asleep, second)).toEqual([]);
  expect(told(closed, second)).toEqual([]);
});

test('one account on two phones: after logging out on the newer one, the older one is told again', async () => {
  const spot = somewhere();
  const ann = await listener('Ann', spot);
  const witness = await listener('Wes', spot);
  const old = await listener('Ben', spot);
  const newer = phoneFor('Ben');
  newer.device.pushToken = newToken();
  newer.device.location = { ...spot };
  await newer.openApp();
  await logIn(newer, old.email);
  await newer.sees('Gigs near you');

  // The newest login gets them, once
  const first = await postedNear(ann.phone, witness, 'First');
  for (let i = 0; i < 30 && !pushesTo(newer.device.pushToken, first).length; i++) await newer.rest();
  expect(pushesTo(newer.device.pushToken, first)).toHaveLength(1);
  expect(pushesTo(old.token, first)).toEqual([]);

  await logOut(newer);
  // The older phone is picked up again and used
  await old.phone.goTo('background');
  ahead += 60_000;
  await old.phone.goTo('active');
  await old.phone.pullToRefresh();
  await rests(old.phone, 20);
  const second = await postedNear(ann.phone, witness, 'Second');
  expect(told(old, second)).toHaveLength(1);
});
