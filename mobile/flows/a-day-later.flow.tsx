/**
 * Alerts for new gigs, as they are lived with: the app opened once and put away,
 * hours or a day later a gig is posted. Who is told (read from the server's
 * pushes), what a tap on an old alert shows, and whether the switch and the
 * phone's permissions are kept to.
 */
import fs from 'fs';
import { database, Network, phoneFor, ServerTrouble, type Phone } from './support';
import { accept, emailFor, fillInGig, logIn, logOut, newcomer, openMyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

type Spot = ReturnType<typeof somewhere>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const SWITCH = 'Alerts for new gigs';

interface Push {
  to: string;
  body: string;
  data: { type: string; orderId: string };
}

const pushes = (): Push[] =>
  fs
    .readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8')
    .split('\n')
    .slice(0, -1) // The last one may be half written
    .filter((line) => line.startsWith('FLOW push '))
    .map((line) => JSON.parse(line.slice('FLOW push '.length)));

/** New-gig alerts about this gig that reached this phone. */
const alerts = (phone: Phone, orderId: string) =>
  pushes().filter((p) => p.to === phone.device.pushToken && p.data.orderId === orderId && p.data.type === 'NEW_ORDER');

async function until(done: () => boolean, what: string, ms = 10_000) {
  for (const end = Date.now() + ms; !done(); await sleep(100)) {
    if (Date.now() > end) throw new Error(`Still not: ${what}`);
  }
}

/** A phone that can get notifications. */
function realPhone(owner: string, location: Spot, via?: { url: string }) {
  const phone = phoneFor(owner, via);
  phone.device.location = { ...location };
  phone.device.pushToken = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
  return phone;
}

const idOf = async (phone: Phone): Promise<string> => (await phone.call('get', '/users/me')).user.id;

const located = (id: string) =>
  database('SELECT 1 FROM users WHERE id = $1 AND "lastLocationUpdatedAt" IS NOT NULL', [id]).length > 0;

/** Where the server thinks they are is this spot (to some metres). */
const locatedAt = (id: string, { latitude, longitude }: Spot) =>
  database(
    'SELECT 1 FROM users WHERE id = $1 AND abs("lastLatitude" - $2) < 0.0005 AND abs("lastLongitude" - $3) < 0.0005',
    [id, latitude, longitude],
  ).length > 0;

const tokenOf = (id: string): string | null =>
  database('SELECT "expoPushToken" AS t FROM users WHERE id = $1', [id])[0].t;

/** As if this many hours have gone by since the app last said where it is. */
const hoursPass = (id: string, hours: number) =>
  database(
    `UPDATE users SET "lastLocationUpdatedAt" = "lastLocationUpdatedAt" - ($2 || ' hours')::interval WHERE id = $1`,
    [id, String(hours)],
  );

/** Signed up, looking at the list, known to the server: where they are and where to push. */
async function helper(owner: string, spot: Spot, via?: { url: string }, email = emailFor(owner)) {
  const phone = realPhone(owner, spot, via);
  await newcomer(phone, spot, email);
  const id = await idOf(phone);
  await until(() => located(id) && tokenOf(id) === phone.device.pushToken, `${owner} known to the server`);
  return { phone, id, email };
}

/**
 * Someone posts a gig at this spot. A neighbour whose app has just been opened
 * hears of it, which shows that the alerts have gone out.
 */
async function neighbourhood(spot: Spot) {
  const poster = await newcomer(phoneFor('Pia'), spot);
  const { phone: witness } = await helper('Wes', spot);
  return {
    poster,
    async post(title: string, reward = 20) {
      const id = await paidGig(poster, title, reward);
      await until(() => alerts(witness, id).length > 0, `the neighbour told of ${title}`);
      await sleep(500);
      return id;
    },
  };
}

const said = (phone: Phone) => phone.device.dialogs.map((d) => `${d.title}: ${d.message ?? ''}`);
const switchedOn = (phone: Phone, label = SWITCH) => phone.isOn(label);

async function awhile(phone: Phone, seconds = 2) {
  for (let i = 0; i < seconds * 10; i++) await phone.rest();
}

/** Open the app and wait until the list is usable. */
async function open(phone: Phone) {
  await phone.openApp();
  await phone.sees('Gigs near you');
  await phone.sees(SWITCH);
}

/** A notification's tap starting the app. */
async function openFromAlert(phone: Phone, orderId: string) {
  phone.device.startedFrom = orderId;
  await phone.openApp();
}

test('opened yesterday, closed since: told of a gig next door, and the alert leads to accepting it', async () => {
  const home = somewhere();
  const hal = await helper('Hal', home);
  await setUpPayouts(hal.phone);
  await hal.phone.closeApp();
  hoursPass(hal.id, 23);
  const street = await neighbourhood(home);
  const gig = await street.post('Carry the shopping');

  expect(alerts(hal.phone, gig).map((p) => p.body)).toEqual(['Carry the shopping - $20.00 (0 m away)']);
  await openFromAlert(hal.phone, gig);
  await hal.phone.sees('Requester');
  await hal.phone.sees('Carry the shopping');
  await accept(hal.phone);
  await hal.phone.goBack();
  await hal.phone.sees('Gigs near you');
});

test('not opened for more than a day: nothing arrives, until the app is opened once more', async () => {
  const home = somewhere();
  const hal = await helper('Hal', home);
  await hal.phone.closeApp();
  hoursPass(hal.id, 25);
  const street = await neighbourhood(home);
  const missed = await street.post('While you were away');
  expect(alerts(hal.phone, missed)).toEqual([]);

  await open(hal.phone);
  await hal.phone.sees('While you were away');
  expect(switchedOn(hal.phone)).toBe(true);
  await until(() => database('SELECT 1 FROM users WHERE id = $1 AND "lastLocationUpdatedAt" > now() - interval \'1 hour\'', [hal.id]).length > 0, 'reported again');
  await hal.phone.closeApp();
  const next = await street.post('After you looked');
  expect(alerts(hal.phone, next)).toHaveLength(1);
});

test('moved across town and opened the app there: alerts follow, and the old street is quiet', async () => {
  const [home, office] = [somewhere(), somewhere()];
  const hal = await helper('Hal', home);
  await hal.phone.closeApp();
  hoursPass(hal.id, 20);
  hal.phone.device.location = office;
  await open(hal.phone);
  await until(() => locatedAt(hal.id, office), 'reported from the office');
  await hal.phone.closeApp();

  const atHome = await neighbourhood(home);
  const atOffice = await neighbourhood(office);
  const old = await atHome.post('Near the old place');
  const fresh = await atOffice.post('Near the office');
  expect(alerts(hal.phone, old)).toEqual([]);
  expect(alerts(hal.phone, fresh)).toHaveLength(1);
});

test('left in the background on the wallet, carried across town, brought back: the server hears of the new place', async () => {
  const [home, away] = [somewhere(), somewhere()];
  const hal = await helper('Hal', home);
  await hal.phone.tap('Wallet');
  await hal.phone.goTo('background');
  hoursPass(hal.id, 30);
  hal.phone.device.location = away;
  await hal.phone.goTo('active');
  await until(() => locatedAt(hal.id, away), 'reported from the new place');
  const there = await neighbourhood(away);
  await hal.phone.goTo('background');
  const gig = await there.post('Where the phone is now');
  expect(alerts(hal.phone, gig)).toHaveLength(1);
});

test('switched off: forgotten at once, stays off over a restart; switched on again: told again', async () => {
  const home = somewhere();
  const hal = await helper('Hal', home);
  const street = await neighbourhood(home);
  await hal.phone.toggle(SWITCH);
  await until(() => !located(hal.id), 'forgotten');
  await hal.phone.closeApp();
  await open(hal.phone);
  await awhile(hal.phone);
  expect(switchedOn(hal.phone)).toBe(false);
  await hal.phone.pullToRefresh();
  await hal.phone.leaveAndReturn();
  await awhile(hal.phone);
  const quiet = await street.post('Not for Hal');
  expect(alerts(hal.phone, quiet)).toEqual([]);
  await hal.phone.pullToRefresh();
  await hal.phone.sees('Not for Hal');

  await hal.phone.toggle(SWITCH);
  await until(() => located(hal.id), 'shared again');
  await hal.phone.closeApp();
  const loud = await street.post('For Hal too');
  expect(alerts(hal.phone, loud)).toHaveLength(1);
});

test('switched off with no signal, the app left open: once the signal is back the server forgets', async () => {
  const network = await Network.start();
  try {
    const home = somewhere();
    const hal = await helper('Hal', home, network);
    const street = await neighbourhood(home);
    network.cut();
    await awhile(hal.phone, 1);
    await hal.phone.toggle(SWITCH);
    expect(switchedOn(hal.phone)).toBe(false);
    network.restore();
    await until(() => !located(hal.id), 'forgotten after reconnecting', 20_000);
    const gig = await street.post('After the tunnel');
    expect(alerts(hal.phone, gig)).toEqual([]);
  } finally {
    network.stop();
  }
});

test('switched off with no signal, app swiped away, opened later with signal: the switch says off, so no alerts', async () => {
  const network = await Network.start();
  try {
    const home = somewhere();
    const hal = await helper('Hal', home, network);
    const street = await neighbourhood(home);
    network.cut();
    await awhile(hal.phone, 1);
    await hal.phone.toggle(SWITCH);
    await awhile(hal.phone, 1);
    await hal.phone.closeApp();

    network.restore();
    await open(hal.phone);
    await awhile(hal.phone, 4);
    expect(switchedOn(hal.phone)).toBe(false);
    await hal.phone.closeApp();
    hoursPass(hal.id, 5);
    const gig = await street.post('Hours after switching off');
    expect(alerts(hal.phone, gig).map((p) => p.body)).toEqual([]);
  } finally {
    network.stop();
  }
});

test('off and on again, all with no signal: when it returns, the switch and the server agree that alerts are on', async () => {
  const network = await Network.start();
  try {
    const home = somewhere();
    const hal = await helper('Hal', home, network);
    const street = await neighbourhood(home);
    network.cut();
    await awhile(hal.phone, 1);
    await hal.phone.toggle(SWITCH);
    await hal.phone.toggle(SWITCH);
    expect(switchedOn(hal.phone)).toBe(true);
    network.restore();
    await awhile(hal.phone, 8);
    expect(switchedOn(hal.phone)).toBe(true);
    await until(() => located(hal.id), 'still shared');
    await hal.phone.closeApp();
    const gig = await street.post('Changed my mind');
    expect(alerts(hal.phone, gig)).toHaveLength(1);
  } finally {
    network.stop();
  }
});

test('location permission withdrawn while the app was closed: opening it says so, and the old spot is dropped', async () => {
  const home = somewhere();
  const hal = await helper('Hal', home);
  const street = await neighbourhood(home);
  await hal.phone.closeApp();
  hal.phone.device.locationAllowed = false;
  hal.phone.device.locationCanAskAgain = false;
  await hal.phone.openApp();
  await hal.phone.sees('Turn on location');
  expect(hal.phone.hasButton('Open Settings')).toBe(true);
  await until(() => !located(hal.id), 'forgotten');
  const gig = await street.post('No business of Hal now');
  expect(alerts(hal.phone, gig)).toEqual([]);

  await hal.phone.goTo('background');
  hal.phone.device.locationAllowed = true;
  await hal.phone.goTo('active');
  await hal.phone.sees('No business of Hal now');
  await until(() => located(hal.id), 'shared again');
});

test('location permission withdrawn while the app sat on another tab: coming back drops the old spot', async () => {
  const home = somewhere();
  const hal = await helper('Hal', home);
  const street = await neighbourhood(home);
  await hal.phone.tap('Profile');
  await hal.phone.goTo('background');
  hal.phone.device.locationAllowed = false;
  await hal.phone.goTo('active');
  await until(() => !located(hal.id), 'forgotten');
  const gig = await street.post('After the permission went');
  expect(alerts(hal.phone, gig)).toEqual([]);
  await hal.phone.tap('Nearby');
  await hal.phone.sees(/Turn on location|After the permission went/);
});

test('location taken away while the list stays on screen: the alerts switch says why none will come', async () => {
  const home = somewhere();
  const hal = await helper('Hal', home);
  await hal.phone.sees('Alerts for new gigs');
  const why = "PinGig can't see where you are. Allow location in Settings.";
  expect(hal.phone.reads(why)).toBe(false);

  await hal.phone.goTo('background');
  hal.phone.device.locationAllowed = false;
  await hal.phone.goTo('active');
  await until(() => !located(hal.id), 'forgotten');
  await hal.phone.sees(why);

  await hal.phone.goTo('background');
  hal.phone.device.locationAllowed = true;
  hal.phone.device.accuracy = 3000;
  await hal.phone.goTo('active');
  await hal.phone.doesNotSee(why);
  await hal.phone.sees(/only knows your approximate location/);
});

test('no signal when it is opened a day later: when the signal returns the position is sent without a tap', async () => {
  const network = await Network.start();
  try {
    const home = somewhere();
    const hal = await helper('Hal', home, network);
    const street = await neighbourhood(home);
    await hal.phone.closeApp();
    hoursPass(hal.id, 26);
    network.cut();
    await hal.phone.openApp();
    await hal.phone.sees('Gigs near you');
    await awhile(hal.phone, 3);
    network.restore();
    await until(
      () => database('SELECT 1 FROM users WHERE id = $1 AND "lastLocationUpdatedAt" > now() - interval \'1 hour\'', [hal.id]).length > 0,
      'reported once the signal was back',
      25_000,
    );
    await hal.phone.sees(SWITCH);
    const gig = await street.post('Signal is back');
    expect(alerts(hal.phone, gig)).toHaveLength(1);
  } finally {
    network.stop();
  }
});

test('switched off while a slow position is still on its way: it does not come back afterwards', async () => {
  const home = somewhere();
  const hal = await helper('Hal', home);
  const street = await neighbourhood(home);
  await hal.phone.closeApp();
  hal.phone.device.lastKnown = home;
  hal.phone.device.gpsMs = 4000;
  await open(hal.phone);
  await hal.phone.toggle(SWITCH);
  await awhile(hal.phone, 6);
  expect(switchedOn(hal.phone)).toBe(false);
  expect(located(hal.id)).toBe(false);
  const gig = await street.post('Slow GPS');
  expect(alerts(hal.phone, gig)).toEqual([]);
});

test('"Share my location" on, then the alerts switched off and the phone carried about: nothing is shared again', async () => {
  const home = somewhere();
  const hal = await helper('Hal', home);
  const street = await neighbourhood(home);
  await hal.phone.toggle('Share my location');
  await awhile(hal.phone, 1);
  await hal.phone.toggle(SWITCH);
  expect(switchedOn(hal.phone, 'Share my location')).toBe(false);
  await until(() => !located(hal.id), 'forgotten');
  await hal.phone.walkTo({ latitude: home.latitude + 0.001, longitude: home.longitude });
  await awhile(hal.phone, 7);
  await hal.phone.tap('Map');
  await hal.phone.tap('Nearby');
  await awhile(hal.phone, 2);
  expect(located(hal.id)).toBe(false);
  const gig = await street.post('Walking about');
  expect(alerts(hal.phone, gig)).toEqual([]);
});

test('logged out: the phone hears nothing of that account; logged in again, it hears once', async () => {
  const home = somewhere();
  const hal = await helper('Hal', home);
  const street = await neighbourhood(home);
  await logOut(hal.phone);
  await until(() => tokenOf(hal.id) === null, 'phone forgotten');
  const quiet = await street.post('While logged out');
  expect(alerts(hal.phone, quiet)).toEqual([]);

  await logIn(hal.phone, hal.email);
  await hal.phone.sees('Gigs near you');
  await until(() => tokenOf(hal.id) === hal.phone.device.pushToken && located(hal.id), 'known again');
  const loud = await street.post('Back again');
  expect(alerts(hal.phone, loud)).toHaveLength(1);
});

test('someone else logs in on the phone: they get one alert for their spot, the first person none on this phone', async () => {
  const [home, work] = [somewhere(), somewhere()];
  const annEmail = emailFor('Ann');
  const ann = await helper('Ann', home, undefined, annEmail);
  await ann.phone.toggle(SWITCH);
  await logOut(ann.phone);
  await ann.phone.closeApp();

  const bo = await helper('Bo', home);
  await bo.phone.closeApp();
  ann.phone.device.location = work;
  await ann.phone.openApp();
  await logIn(ann.phone, bo.email);
  await ann.phone.sees('Gigs near you');
  // Bo's account is on this phone now, and the choice Ann made is not theirs
  await until(() => tokenOf(bo.id) === ann.phone.device.pushToken && locatedAt(bo.id, work), 'Bo on this phone');
  await ann.phone.sees(SWITCH);
  expect(switchedOn(ann.phone)).toBe(true);
  expect(tokenOf(ann.id)).toBeNull();
  const atWork = await neighbourhood(work);
  const gig = await atWork.post('At work');
  expect(alerts(ann.phone, gig)).toHaveLength(1);
});

test('the helper has blocked the person who posts: no alert, and unblocked, alerts again', async () => {
  const home = somewhere();
  const hal = await helper('Hal', home);
  const street = await neighbourhood(home);
  const posterId = await idOf(street.poster);
  await hal.phone.call('post', `/users/${posterId}/block`);
  const blocked = await street.post('From someone blocked');
  expect(alerts(hal.phone, blocked)).toEqual([]);
  await hal.phone.pullToRefresh();
  expect(hal.phone.reads('From someone blocked')).toBe(false);

  await hal.phone.tap('Profile');
  await hal.phone.tap('Unblock Pia');
  await hal.phone.answer('Unblock Pia?', 'Unblock');
  await hal.phone.doesNotSee('Blocked people');
  await hal.phone.tap('Nearby');
  await hal.phone.sees('From someone blocked');
  const free = await street.post('Friends again');
  expect(alerts(hal.phone, free)).toHaveLength(1);
});

test('the alert came, then the poster blocked them: a tap hours later shows no gig and lands on the list', async () => {
  const home = somewhere();
  const hal = await helper('Hal', home);
  await hal.phone.closeApp();
  const street = await neighbourhood(home);
  const gig = await street.post('Before the block');
  expect(alerts(hal.phone, gig)).toHaveLength(1);
  await street.poster.call('post', `/users/${hal.id}/block`);
  const later = await street.post('After the block');
  expect(alerts(hal.phone, later)).toEqual([]);

  await openFromAlert(hal.phone, gig);
  const told = await hal.phone.answer("Couldn't load this gig");
  expect(told.message).toBe('This gig is no longer available');
  await hal.phone.sees('Gigs near you');
  expect(hal.phone.reads('Before the block')).toBe(false);
  expect(hal.phone.canGoBack()).toBe(false);
});

test('the gig was taken by someone else before the alert was tapped: told so, and the list is right', async () => {
  const home = somewhere();
  const hal = await helper('Hal', home);
  await hal.phone.closeApp();
  const street = await neighbourhood(home);
  const gig = await street.post('First come');
  const cy = await newcomer(phoneFor('Cy'), home);
  await setUpPayouts(cy);
  await cy.call('post', `/orders/${gig}/accept`);
  hoursPass(hal.id, 6);

  await openFromAlert(hal.phone, gig);
  const told = await hal.phone.answer("Couldn't load this gig");
  expect(told.message).toBe('This gig is no longer available');
  await hal.phone.sees('Gigs near you');
  await hal.phone.sees(SWITCH);
  expect(hal.phone.reads('First come')).toBe(false);
  expect(said(hal.phone)).toEqual([]);
});

test('cancelled, and the alert tapped hours later with the app open on the wallet: back to the wallet, still usable', async () => {
  const home = somewhere();
  const hal = await helper('Hal', home);
  const street = await neighbourhood(home);
  const gig = await street.post('Changed their mind');
  await hal.phone.tap('Wallet');
  await hal.phone.goTo('background');
  await street.poster.call('post', `/orders/${gig}/cancel`);
  await hal.phone.goTo('active');
  hal.phone.device.tapNotification(gig);
  await hal.phone.answer("Couldn't load this gig");
  await hal.phone.sees('Wallet');
  expect(hal.phone.canGoBack()).toBe(false);
  await hal.phone.tap('Nearby');
  await hal.phone.doesNotSee('Changed their mind');
});

test('the server is down when an old alert is tapped: said plainly, and the gig opens once it is back', async () => {
  const server = await ServerTrouble.start();
  try {
    const home = somewhere();
    const hal = await helper('Hal', home, server);
    await hal.phone.closeApp();
    const street = await neighbourhood(home);
    const gig = await street.post('Try me twice');
    server.on(/^GET \/orders\/[0-9a-f-]{36}$/, { status: 502 });
    await openFromAlert(hal.phone, gig);
    await hal.phone.sees("Couldn't load this gig");
    await hal.phone.sees(/^PinGig has a problem right now/);
    // By itself: they tap nothing
    await hal.phone.sees('Requester');
    await hal.phone.sees('Try me twice');
    expect(server.hits).toBe(1);
  } finally {
    server.stop();
  }
});

test('a gig saved but not paid for alerts nobody; paid a day later, it reaches those who opened the app since', async () => {
  const home = somewhere();
  const hal = await helper('Hal', home);
  await hal.phone.closeApp();
  const old = await helper('Ola', home);
  await old.phone.closeApp();
  const poster = await newcomer(phoneFor('Pia'), home);
  poster.device.card = 'cancel';
  await fillInGig(poster, 'Lift a box');
  await poster.answer('Payment needed');
  const [{ id }] = await poster.myGigs();
  await sleep(1000);
  expect(alerts(hal.phone, id)).toEqual([]);

  hoursPass(old.id, 25);
  hoursPass(hal.id, 25);
  await open(hal.phone);
  await awhile(hal.phone);
  await hal.phone.closeApp();
  await openMyGig(poster, 'Lift a box');
  poster.device.card = 'pay';
  await poster.tap(/^Pay /);
  await poster.answer('Payment received');
  await until(() => alerts(hal.phone, id).length > 0, 'told once it was paid');
  await sleep(500);
  expect(alerts(old.phone, id)).toEqual([]);
  await openFromAlert(hal.phone, id);
  await hal.phone.sees('Lift a box');
  await hal.phone.sees(/^Accept for \$20/);
});
