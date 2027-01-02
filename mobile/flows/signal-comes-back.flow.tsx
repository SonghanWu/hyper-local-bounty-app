/**
 * The app is opened or used with no signal, and the signal returns seconds,
 * minutes or hours later, with the app on screen, in the background or on
 * another tab. Every screen should recover by itself, waiting messages should go
 * once and in order, and two phones should agree.
 */
import fs from 'fs';
import { database, Network, phoneFor, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  logIn,
  logOut,
  newcomer,
  openMyGig,
  openNearbyGig,
  PASSWORD,
  postGig,
  somewhere,
} from './support/people';
import { paidGig, setUpPayouts } from './support/seed';
import { phoneClock } from './support/time';
import { PIN } from './support/pin';

let network: Network;
beforeEach(async () => {
  network = await Network.start();
});
afterEach(() => network.stop());

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function awhile(phone: Phone, seconds = 2) {
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) await phone.rest();
}
/** Wait without failing: the assertion after it says what was wrong. */
async function until(phone: Phone, done: () => boolean, seconds = 12) {
  const end = Date.now() + seconds * 1000;
  while (!done() && Date.now() < end) await phone.rest();
}
/** The app's live connection tries again every five seconds at most. */
const back = (phone: Phone, text: string | RegExp) => until(phone, () => phone.reads(text));

/**
 * The app is gone, with all it held in memory, and opened afresh with what the
 * phone had stored. (closeApp alone keeps things like the payment settings.)
 */
async function killed(phone: Phone) {
  await phone.closeApp();
  const next = phoneFor(phone.owner, network);
  next.device.location = phone.device.location;
  for (const [key, value] of phone.device.keychain) next.device.keychain.set(key, value);
  for (const key of await phone.device.storage.getAllKeys()) {
    await next.device.storage.setItem(key, await phone.device.storage.getItem(key));
  }
  return next;
}

/** Ann, whose signal comes and goes, and Bo, whose doesn't. */
async function annAndBo(email = emailFor('Ann')) {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', network), spot, email);
  const bo = await newcomer(phoneFor('Bo'), spot);
  return { ann, bo, spot };
}

async function takenGig(requester: Phone, helper: Phone, title: string) {
  await setUpPayouts(helper);
  const id = await paidGig(requester, title);
  await helper.call('post', `/orders/${id}/accept`);
  requester.putAway();
  helper.putAway();
  return id;
}

const stored = (orderId: string): string[] =>
  database('SELECT message FROM chat_messages WHERE "orderId" = $1 ORDER BY "createdAt"', [orderId]).map((r) => r.message);
/** These messages as they are on screen, oldest first (the chat lists newest first). */
const onScreen = (phone: Phone, messages: string[]) => phone.lines().filter((l) => messages.includes(l)).reverse();

const pushes = (token: string) =>
  fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8').split('\n')
    .slice(0, -1) // The last one may be half written
    .filter((l) => l.startsWith('FLOW push') && l.includes(token));

/**
 * Someone with notifications, logged in before, who now opens the app in a dead
 * spot somewhere else. Returns where they are standing.
 */
async function openedInADeadSpot() {
  const email = emailFor('Ann');
  const token = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
  const ann = phoneFor('Ann', network);
  ann.device.pushToken = token;
  await newcomer(ann, somewhere(), email);
  await until(ann, () => database('SELECT 1 FROM users WHERE "expoPushToken" = $1', [token]).length > 0);
  await ann.closeApp();
  const here = somewhere();
  ann.device.location = here;
  network.cut();
  await ann.openApp();
  await awhile(ann);
  const serverHas = () => {
    const [row] = database('SELECT "lastLatitude" FROM users WHERE email = $1', [email]);
    return Math.abs(Number(row.lastLatitude) - here.latitude) < 0.001;
  };
  expect(serverHas()).toBe(false);
  return { ann, here, token, serverHas };
}

/** Somebody next door posts a gig. */
async function postedNextDoor(spot: { latitude: number; longitude: number }, title: string) {
  const cy = await newcomer(phoneFor('Cy'), spot);
  await paidGig(cy, title);
  await sleep(1500);
}

/** The signal returns; wait until the server has the position, or long enough. */
async function positionArrives(phone: Phone, serverHas: () => boolean) {
  network.restore();
  const end = Date.now() + 12_000;
  while (!serverHas() && Date.now() < end) await awhile(phone, 0.5);
}

// ── New-gig alerts ──────────────────────────────────────────────────

test('opened with no signal, back after 5 seconds, app on screen: alerts follow them there', async () => {
  const { ann, here, token, serverHas } = await openedInADeadSpot();
  await positionArrives(ann, serverHas);
  expect(serverHas()).toBe(true);
  await postedNextDoor(here, 'Early errand');
  expect(pushes(token)).toHaveLength(1);
});

test('opened with no signal, back after 11 minutes, app on screen: alerts follow them there', async () => {
  const { ann, here, token, serverHas } = await openedInADeadSpot();
  phoneClock(11 / 60);
  await positionArrives(ann, serverHas);
  await postedNextDoor(here, 'Later errand');
  expect({ serverKnowsWhere: serverHas(), alerts: pushes(token).length }).toEqual({ serverKnowsWhere: true, alerts: 1 });
});

test('opened with no signal, left on the Wallet, back after three hours: alerts follow them there', async () => {
  const { ann, serverHas } = await openedInADeadSpot();
  await ann.tap('Wallet');
  await ann.sees("Couldn't load your wallet");
  phoneClock(3);
  await positionArrives(ann, serverHas);
  await ann.sees('No payments yet');
  expect(serverHas()).toBe(true);
});

test('opened with no signal, put in the pocket, back after hours: opening it again sends the position', async () => {
  const { ann, serverHas } = await openedInADeadSpot();
  await ann.goTo('background');
  phoneClock(3);
  network.restore();
  await ann.goTo('active');
  await positionArrives(ann, serverHas);
  expect(serverHas()).toBe(true);
});

test('"Share my location" on, 11 minutes without signal while moving: the server hears where they are', async () => {
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann', network), somewhere(), email);
  await ann.toggle('Share my location');
  await awhile(ann);
  network.cut();
  const there = somewhere();
  await ann.walkTo(there);
  await awhile(ann);
  phoneClock(11 / 60);
  const latitude = () => Number(database('SELECT "lastLatitude" FROM users WHERE email = $1', [email])[0].lastLatitude);
  await positionArrives(ann, () => Math.abs(latitude() - there.latitude) < 0.001);
  expect(latitude()).toBeCloseTo(there.latitude, 3);
});

// ── Each screen by itself ───────────────────────────────────────────

test('opened with no signal: the list of gigs appears by itself, and posting works', async () => {
  const { ann, bo } = await annAndBo();
  await ann.closeApp();
  await paidGig(bo, 'Already waiting');
  network.cut();
  await ann.openApp();
  await ann.sees("Can't reach PinGig");
  await awhile(ann, 4);
  network.restore();
  await back(ann, 'Already waiting');
  await ann.sees('Already waiting');
  expect(ann.reads("Can't reach PinGig")).toBe(false);
  await ann.tap('Already waiting');
  await ann.sees('Requester');
});

test('opened with no signal, then posting once it is back: the form says what it will cost', async () => {
  const first = await newcomer(phoneFor('Ann', network));
  const ann = await killed(first);
  network.cut();
  await ann.openApp();
  await ann.sees("Can't reach PinGig");
  network.restore();
  await back(ann, /^No gigs within/);
  await ann.sees(/^No gigs within/);
  await ann.tap('Post a gig');
  await awhile(ann, 3);
  // With the signal there from the start: "Continue to payment", the limits and the fee
  expect({ button: ann.hasButton('Continue to payment'), saysFee: ann.reads(/15% fee/) }).toEqual({
    button: true,
    saysFee: true,
  });
});

test('the map opened in a dead spot: it says so, then shows the pin by itself', async () => {
  const { ann, bo } = await annAndBo();
  await paidGig(bo, 'Pinned job');
  network.cut();
  await ann.tap('Map');
  await ann.sees("Can't load gigs, trying again");
  await awhile(ann, 3);
  network.restore();
  await until(ann, () => ann.reads('1 gig within 2 km'), 25);
  await ann.tap(PIN);
  await ann.sees('Pinned job');
});

test('My gigs opened with no signal, back after hours on screen: shows what happened meanwhile', async () => {
  const { ann, bo } = await annAndBo();
  await setUpPayouts(bo);
  const id = await paidGig(ann, 'Taken meanwhile');
  network.cut();
  await ann.tap('My gigs');
  await ann.sees("Couldn't load your gigs");
  await bo.call('post', `/orders/${id}/accept`);
  phoneClock(3);
  network.restore();
  await back(ann, 'Bo is your helper');
  await ann.sees('Bo is your helper');
  await ann.tap('Taken meanwhile');
  await ann.sees('Chat with Bo');
});

test('a gig left open through a dead spot while the work is finished: confirm appears, and both phones agree', async () => {
  const { ann, bo } = await annAndBo();
  const id = await takenGig(ann, bo, 'Finished unseen');
  await openMyGig(ann, 'Finished unseen');
  network.cut();
  await openMyGig(bo, 'Finished unseen', 'Helping');
  await bo.tap('Mark as done');
  await bo.answer('Work finished?', 'Mark as done');
  await bo.sees('Waiting for confirmation');
  await ann.goTo('background');
  phoneClock(5);
  network.restore();
  await ann.goTo('active');
  await back(ann, 'Is the work done?');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ann.sees('Completed');
  await bo.answer('Gig updated');
  await bo.sees('Completed');
  expect((await ann.myGigs()).find((g) => g.id === id)!.status).toBe('COMPLETED');
});

test('the Wallet opened with no signal: the payments appear by themselves', async () => {
  const { ann } = await annAndBo();
  await paidGig(ann, 'On the books');
  network.cut();
  await ann.tap('Wallet');
  await ann.answer("Couldn't load your wallet");
  await ann.sees("Couldn't load your wallet");
  await awhile(ann, 3);
  network.restore();
  await back(ann, 'Paid: On the books');
  await ann.sees('Paid: On the books');
});

test('Profile opened with no signal: name and email appear once it is back', async () => {
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann', network), somewhere(), email);
  network.cut();
  await ann.tap('Profile');
  await ann.answer("Couldn't load your profile");
  network.restore();
  await back(ann, email);
  await awhile(ann, 2);
  expect({ name: ann.reads('Ann'), email: ann.reads(email) }).toEqual({ name: true, email: true });
});

test('signing in and signing up with no signal: said plainly, what was typed stays, and it works afterwards', async () => {
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann', network), somewhere(), email);
  await logOut(ann);
  network.cut();
  await logIn(ann, email);
  await ann.sees(/Can't reach PinGig/);
  phoneClock(3);
  network.restore();
  await ann.tap('Log in');
  await ann.sees('Gigs near you');
  await back(ann, /^No gigs within/);
  await logOut(ann);

  const second = emailFor('Bea');
  await ann.tap('Create account');
  await ann.type('Name', 'Bea');
  await ann.type('Email', second);
  await ann.type('Password', PASSWORD);
  await ann.type('Confirm password', PASSWORD);
  network.cut();
  await ann.tap('Create account');
  await ann.sees(/Can't reach PinGig|Check your connection/);
  network.restore();
  await ann.tap('Create account');
  await ann.sees('Check your email');
  expect(database('SELECT 1 FROM users WHERE email = $1', [second])).toHaveLength(1);
});

// ── Chat ────────────────────────────────────────────────────────────

const THREE = ['one: on my way', 'two: at the door', 'three: no, the back door'];

test.each([
  ['with the chat on screen', false],
  ['with the phone in the pocket meanwhile', true],
])('three messages sent with no signal, back after a few seconds %s: once each, in order', async (_, pocket) => {
  const { ann, bo } = await annAndBo();
  const id = await takenGig(ann, bo, 'Spare key');
  await openMyGig(ann, 'Spare key');
  await ann.tap('Chat with Bo');
  await chat(ann, 'hello');
  await ann.sees('hello');
  await openMyGig(bo, 'Spare key', 'Helping');
  await bo.tap('Chat with Ann');
  await bo.sees('hello');

  network.cut();
  for (const message of THREE) await chat(ann, message);
  if (pocket) await ann.goTo('background');
  await awhile(ann, 2);
  network.restore();
  if (pocket) await ann.goTo('active');
  await until(bo, () => THREE.every((m) => bo.reads(m)));

  expect(stored(id)).toEqual(['hello', ...THREE]);
  await until(ann, () => THREE.every((m) => ann.reads(m)));
  expect(onScreen(ann, THREE)).toEqual(THREE);
  expect(onScreen(bo, THREE)).toEqual(THREE);
  expect(ann.device.dialogs).toEqual([]);
});

test('messages waiting through 11 minutes: told, the words are kept in order, and one tap sends them once', async () => {
  const { ann, bo } = await annAndBo();
  const id = await takenGig(ann, bo, 'Long tunnel');
  await openMyGig(ann, 'Long tunnel');
  await ann.tap('Chat with Bo');
  await chat(ann, 'hello');
  await ann.sees('hello');
  network.cut();
  await chat(ann, 'first part');
  await chat(ann, 'second part');
  // The app gives up after eight seconds, long before the signal is back
  await awhile(ann, 9);
  while (ann.device.dialogs.length) await ann.answer('Message not sent');
  phoneClock(11 / 60);
  network.restore();
  await awhile(ann, 7);

  expect(stored(id)).toEqual(['hello']);
  await ann.sees('first part\nsecond part');
  await ann.tap('send');
  await until(ann, () => stored(id).length > 1);
  await awhile(ann);
  expect(stored(id)).toEqual(['hello', 'first part\nsecond part']);
});

test('a message still waiting when they go to another tab: it goes once when the signal is back', async () => {
  const { ann, bo } = await annAndBo();
  const id = await takenGig(ann, bo, 'Walk away');
  await openMyGig(ann, 'Walk away');
  await ann.tap('Chat with Bo');
  await chat(ann, 'hello');
  await ann.sees('hello');
  network.cut();
  await chat(ann, 'leaving it by the door');
  await ann.goBack();
  await ann.goBack();
  await ann.tap('Profile');
  await awhile(ann, 3);
  network.restore();
  await until(ann, () => stored(id).length > 1);
  await awhile(ann, 3);
  expect(stored(id)).toEqual(['hello', 'leaving it by the door']);
  expect(ann.device.dialogs.filter((d) => d.title === 'Message not sent')).toEqual([]);
});

test('a chat opened with no signal, back after hours: it opens by itself with what was written meanwhile', async () => {
  const { ann, bo } = await annAndBo();
  await takenGig(ann, bo, 'Quiet chat');
  await openMyGig(ann, 'Quiet chat');
  network.cut();
  await ann.tap('Chat with Bo');
  await ann.sees("Couldn't open this chat");
  await openMyGig(bo, 'Quiet chat', 'Helping');
  await bo.tap('Chat with Ann');
  await chat(bo, 'Are you still coming?');
  await bo.sees('Are you still coming?');
  phoneClock(3);
  network.restore();
  await back(ann, 'Are you still coming?');
  await ann.sees('Are you still coming?');
  await chat(ann, 'Yes, sorry');
  await bo.sees('Yes, sorry');
});

// ── Comes and goes ──────────────────────────────────────────────────

test('the signal goes and comes ten times while both write: each message once, in order, on both', async () => {
  const { ann, bo } = await annAndBo();
  const id = await takenGig(ann, bo, 'Patchy lane');
  await openMyGig(ann, 'Patchy lane');
  await ann.tap('Chat with Bo');
  await chat(ann, 'start');
  await ann.sees('start');
  await openMyGig(bo, 'Patchy lane', 'Helping');
  await bo.tap('Chat with Ann');
  await bo.sees('start');

  const all = ['start'];
  for (let i = 1; i <= 10; i++) {
    network.cut();
    await chat(ann, `ann ${i}`);
    await chat(bo, `bo ${i}`);
    await awhile(ann, 0.3);
    network.restore();
    await until(bo, () => stored(id).includes(`ann ${i}`));
    all.push(`bo ${i}`, `ann ${i}`);
  }
  await until(ann, () => ann.reads('ann 10') && ann.reads('bo 10'));
  await until(bo, () => bo.reads('ann 10') && bo.reads('bo 10'));

  expect(stored(id)).toEqual(all);
  // A long chat only keeps the newest near the screen: flick back through it
  for (const phone of [ann, bo]) {
    expect((await phone.readThrough(/^(start|(ann|bo) \d+)$/)).reverse()).toEqual(all);
  }
});

test('ten blinks while the gig is finished from the other phone: the open page ends up right, and alive', async () => {
  const { ann, bo } = await annAndBo();
  const id = await takenGig(ann, bo, 'Blinking');
  await openMyGig(ann, 'Blinking');
  for (let i = 1; i <= 10; i++) {
    network.cut();
    await awhile(ann, 0.3);
    if (i === 5) await bo.call('post', `/orders/${id}/mark-done`);
    network.restore();
    await awhile(ann, 0.3);
  }
  await back(ann, 'Is the work done?');
  await ann.sees('Is the work done?');
  ann.putAway();
  await ann.goBack();
  await ann.tap('Nearby');
  await postGig(ann, 'After the blinking');
});

test('a gig nearby is accepted right after the signal returns: once, and both lists agree', async () => {
  const { ann, bo } = await annAndBo();
  await setUpPayouts(ann);
  await paidGig(bo, 'Snap it up');
  network.cut();
  await ann.tap('My gigs');
  await ann.sees("Couldn't load your gigs");
  phoneClock(2);
  network.restore();
  await openNearbyGig(ann, 'Snap it up');
  await accept(ann);
  await bo.tap('My gigs');
  await bo.sees('Ann is your helper');
  expect((await ann.myGigs()).map((g) => g.status)).toEqual(['ACCEPTED']);
});
