/**
 * The signal, a request or the login gives out while two people are in the middle
 * of accepting, finishing or talking. Each does what a real person would next.
 */
import { mailsTo, Network, phoneFor, ServerTrouble, type Phone } from './support';
import { holdGig } from './support/deploys';
import { Faulty } from './support/faults';
import { accept, chat, emailFor, logIn, newcomer, openMyGig, openNearbyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const jwt = require('../../backend/node_modules/jsonwebtoken');
const PASSWORD = 'Sunny123day';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than the longest pause between two attempts to get the live connection back. */
const RECONNECTED_MS = 9000;
/** The app gives up on an answer after 15 seconds. */
const GAVE_UP_MS = 15_500;
const JARGON = /status code|timeout of \d|Network Error|<html|Internal server error|undefined|\[object/;

let network: Network;
let server: ServerTrouble;
let link: Faulty;
let holds: Array<Awaited<ReturnType<typeof holdGig>>> = [];
beforeEach(async () => {
  network = await Network.start();
  server = await ServerTrouble.start();
  link = await Faulty.start();
});
afterEach(async () => {
  for (const hold of holds.splice(0)) await hold.release();
  network.stop();
  server.stop();
  link.stop();
});

async function hold(orderId: string) {
  const held = await holdGig(orderId);
  holds.push(held);
  return held;
}

/** Ann's paid gig, and Ben ready to be paid for helping. Ann's connection is the bad one, if any. */
async function annAndBen(title: string, via?: { url: string }) {
  const location = somewhere();
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann', via), location, email);
  const ben = await newcomer(phoneFor('Ben'), location);
  await setUpPayouts(ben);
  const id = await paidGig(ann, title);
  return { ann, ben, id, email, location };
}

async function talking(title: string, via?: { url: string }) {
  const gig = await annAndBen(title, via);
  const { ann, ben } = gig;
  await openNearbyGig(ben, title);
  await accept(ben);
  await openMyGig(ann, title);
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ann, 'Hello Ben');
  await ben.sees('Hello Ben');
  await chat(ben, 'Hello Ann');
  await ann.sees('Hello Ann');
  return gig;
}

const updates = (phone: Phone) => phone.device.dialogs.filter((d) => d.title === 'Gig updated');
/** The messages on screen, oldest first. */
const bubbles = (phone: Phone, said: string[]) => phone.lines().filter((line) => said.includes(line)).reverse();

// ── Talking ───────────────────────────────────────────────────────────

test('both write across a long outage: same order on both phones, none twice, none missing', async () => {
  const { ann, ben } = await talking('Carry a sofa', network);
  network.cut();
  await sleep(1500);
  await chat(ben, 'I am at the door');
  await chat(ben, 'The blue one');
  await chat(ann, 'Which door?');
  await ann.answer('Message not sent');
  await ann.sees('Which door?'); // still in the field
  await chat(ben, 'Ring twice if you can hear me');
  await ben.sees('Ring twice if you can hear me');
  network.restore();

  await ann.sees('Ring twice if you can hear me');
  await ann.tap('send');
  await ben.sees('Which door?');
  await chat(ben, 'Found you');
  await ann.sees('Found you');
  const said = [
    'Hello Ben',
    'Hello Ann',
    'I am at the door',
    'The blue one',
    'Ring twice if you can hear me',
    'Which door?',
    'Found you',
  ];
  for (const phone of [ann, ben]) {
    await phone.sees('Found you');
    await phone.sees('Which door?');
    expect(bubbles(phone, said)).toEqual(said);
  }
});

test('three quick messages in a dead zone: none of them just disappears', async () => {
  const { ann, ben } = await talking('Feed the cat', network);
  const said = ['The food is in the cupboard', 'Top shelf, on the left', 'Only half a tin please'];
  network.cut();
  await sleep(1500);
  for (const message of said) await chat(ann, message);
  await ann.answer('Message not sent');
  await ann.answer('Message not sent');
  await ann.answer('Message not sent');
  network.restore();

  // Not sent, so each must still be somewhere to send again: in the field or in the chat
  const screen = ann.lines().join('\n');
  for (const message of said) expect(ben.reads(message)).toBe(false);
  expect(said.filter((message) => !screen.includes(message))).toEqual([]);
});

test('the catch-up after a deploy meets a 502 once: what was written meanwhile still shows up', async () => {
  const { ann, ben } = await talking('Fix the gate', server);
  // Ann's side is rolled over; her live connection comes back before the history does
  server.on(/^GET \/chat\//, { status: 502 });
  const back = server.restart(3000);
  await chat(ben, 'The gate code changed, it is 7788');
  await back;
  for (let i = 0; i < 100 && !server.hits; i++) await sleep(100);
  expect(server.hits).toBe(1);

  // Ben carries on, and Ann reads it, none the wiser
  await chat(ben, 'See you there');
  await ann.sees('See you there');
  await sleep(RECONNECTED_MS);
  const said = ['Hello Ben', 'Hello Ann', 'The gate code changed, it is 7788', 'See you there'];
  expect(bubbles(ann, said)).toEqual(said);
});

test('the helper drops out while the requester is offline: the next one starts with an empty chat', async () => {
  const { ann, ben, location } = await talking('Water the garden', network);
  await chat(ann, 'The alarm code is 2468');
  await ben.sees('The alarm code is 2468');
  await ann.sees('The alarm code is 2468');
  network.cut();
  await ben.goBack();
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  const cat = await newcomer(phoneFor('Cat'), location);
  await setUpPayouts(cat);
  await openNearbyGig(cat, 'Water the garden');
  await accept(cat);
  await cat.tap('Chat with Ann');
  await chat(cat, 'I can do it instead');
  await cat.sees('I can do it instead');
  network.restore();

  await ann.sees('I can do it instead');
  await chat(ann, 'Great, the hose is out');
  await cat.sees('Great, the hose is out');
  for (const earlier of ['Hello Ben', 'Hello Ann', 'The alarm code is 2468']) {
    expect(cat.reads(earlier)).toBe(false);
  }
  await cat.goBack();
  await cat.tap('Chat with Ann');
  await cat.sees('Great, the hose is out');
  expect(cat.reads('The alarm code is 2468')).toBe(false);
  expect(ben.reads(/I can do it instead|hose/)).toBe(false);
});

test('no receipt comes back for a message, and the helper changes before the signal does', async () => {
  const { ann, ben, id, location } = await talking('Look after the plants', link);
  const cat = await newcomer(phoneFor('Cat'), location);
  await setUpPayouts(cat);

  // Ann's phone can still send, but hears nothing back
  link.deafen();
  await chat(ann, 'The spare key is in the blue box');
  await ben.sees('The spare key is in the blue box');
  await ben.call('post', `/orders/${id}/cancel`);
  await cat.call('post', `/orders/${id}/accept`);
  await openMyGig(cat, 'Look after the plants', 'Helping');
  await cat.tap('Chat with Ann');
  await chat(cat, 'I am taking over');
  await cat.sees('I am taking over');
  // Now Ann's phone notices, and connects again
  link.cut();
  link.restore();

  await ann.sees('I am taking over');
  await chat(ann, 'Thank you, Cat');
  await cat.sees('Thank you, Cat');
  expect(cat.reads('The spare key is in the blue box')).toBe(false);
});

test('the requester cancels while the helper is typing: the helper agrees, and the chat closes at once', async () => {
  const { ann, ben } = await talking('Rake the leaves');
  await ben.type('Type a message', 'I will bring my own rake');
  await ann.goBack();
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ben.answer('Gig updated');
  await ben.sees('I will bring my own rake');
  await ben.goBack();
  await ben.tap('Agree to cancel');
  await ann.tap('Chat with Ben');
  await ann.type('Type a message', 'Sorry about this');
  await ben.answer('Agree to cancel?', 'Agree');
  await ben.sees('Cancelled');
  await ann.answer('Gig updated');

  await ann.sees('This gig was cancelled, so nobody can write here anymore.');
  expect(ann.hasButton('send')).toBe(false);
  // What was typed can still be taken along
  await ann.tap('Not sent: Sorry about this');
  expect(ann.device.shared).toContain('Sorry about this');
  expect(ben.hasButton(/^Chat with/)).toBe(false);
  expect(updates(ann)).toHaveLength(0);
});

test('the password is changed on another phone while this one is offline with a message to send', async () => {
  const { ann, ben, email, location } = await talking('Move a piano', network);
  const other = phoneFor('Ann');
  other.device.location = { ...location };
  await other.openApp();
  await logIn(other, email);
  await other.sees('Gigs near you');

  network.cut();
  await sleep(1000);
  await other.tap('Profile');
  await other.tap('Change password');
  await other.type('Current password', PASSWORD);
  await other.type('New password', 'Rainy456day');
  await other.type('Confirm new password', 'Rainy456day');
  await other.tap('Save changes');
  await other.answer('Changes saved');
  await chat(ann, 'Is noon still fine?');
  network.restore();

  const titles = () => ann.news().map((d) => d.title);
  /** Either way of saying that the message may not have gone. */
  const aboutIt = /^(Message not sent|Slow connection)$/;
  for (let i = 0; i < 150 && titles().length < 2; i++) await sleep(100);
  expect(titles()).toHaveLength(2);
  expect(titles()).toContain('Please log in again');
  expect(titles().filter((title) => aboutIt.test(title!))).toHaveLength(1);
  ann.putAway();
  await ann.sees('New to PinGig?');
  await chat(ben, 'Noon it is?');

  await logIn(ann, email, 'Rainy456day');
  await openMyGig(ann, 'Move a piano');
  await ann.tap('Chat with Ben');
  await ann.sees('Noon it is?');
  await chat(ann, 'Yes, noon');
  await ben.sees('Yes, noon');
  expect(ben.reads('Is noon still fine?')).toBe(false);
  const said = ['Hello Ben', 'Hello Ann', 'Noon it is?', 'Yes, noon'];
  expect(bubbles(ben, said)).toEqual(said);
});

test('a message never left, the app was closed, the login expired, and the app was closed once more: it is still there', async () => {
  const { ann, ben, email } = await talking('Water the plants', network);
  network.cut();
  await sleep(500);
  await chat(ann, 'The key is under the mat');
  const stored = async () => (await ann.device.storage.getItem('unsent_messages')) ?? '';
  for (let i = 0; i < 50 && !(await stored()).includes('under the mat'); i++) await sleep(50);
  await ann.closeApp();

  const { iat, exp, ...claims } = jwt.decode(ann.device.keychain.get('token')) as Record<string, unknown>;
  const longAgo = Math.floor(Date.now() / 1000) - 30 * 86400;
  ann.device.keychain.set('token', jwt.sign({ ...claims, iat: longAgo, exp: longAgo + 7 * 86400 }, 'flow-secret'));
  network.restore();
  await ann.openApp();
  await ann.sees('New to PinGig?');
  // Off to look up the password
  await ann.closeApp();
  await ann.openApp();
  await ann.sees('New to PinGig?');

  await logIn(ann, email);
  await openMyGig(ann, 'Water the plants');
  await ann.tap('Chat with Ben');
  await ann.until(() => ann.typedIn('Type a message') === 'The key is under the mat', 'to find the words again');
  ann.putAway();
  await ann.tap('send');
  await ben.sees('The key is under the mat');
  expect(await ann.device.storage.getItem('unsent_messages')).toBeNull();
});

// ── The gig page ──────────────────────────────────────────────────────

test('the signal drops while the requester looks at the gig, and the work gets done: the page catches up', async () => {
  const { ann, ben } = await annAndBen('Mow the lawn', network);
  await openNearbyGig(ben, 'Mow the lawn');
  await accept(ben);
  await openMyGig(ann, 'Mow the lawn');

  network.cut();
  await sleep(1000);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  network.restore();
  await sleep(RECONNECTED_MS);

  // The app never left the screen, and this page can't be pulled to refresh
  await ann.sees('Is the work done?');
});

test('news arrives but reading the gig meets a 502: the requester is not thrown off the page', async () => {
  const { ann, ben } = await annAndBen('Trim the hedge', server);
  await openNearbyGig(ben, 'Trim the hedge');
  await accept(ben);
  await openMyGig(ann, 'Trim the hedge');

  server.on(/^GET \/orders\/[0-9a-f-]{36}$/, { status: 502 });
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.sees('Gig updated');
  for (let i = 0; i < 10; i++) await ann.rest();
  expect(server.hits).toBe(1);
  ann.putAway();

  expect(ann.reads('Requester')).toBe(true);
});

// ── Requests that hang once, and are tried again ──────────────────────

test('Accept hangs, the helper taps it again: one helper, and the requester is told once', async () => {
  const { ann, ben, id } = await annAndBen('Hang a shelf');
  await openNearbyGig(ben, 'Hang a shelf');
  await openMyGig(ann, 'Hang a shelf');

  const slow = await hold(id);
  await ben.tap(/^Accept for \$/);
  await ben.answer('Accept this gig?', 'Accept');
  await sleep(GAVE_UP_MS);
  const told = await ben.answer('Could not accept this gig');
  expect(told.message).not.toMatch(JARGON);
  await ben.tap(/^Accept for \$/);
  await ben.answer('Accept this gig?', 'Accept');
  await sleep(1000);
  await slow.release();

  await ben.answer('Gig accepted');
  await ben.sees('In progress');
  await ann.sees('Chat with Ben');
  await sleep(1500);
  expect(updates(ann)).toHaveLength(1);
  ann.putAway();
  expect(ben.device.dialogs).toEqual([]);
  expect((await ben.myGigs()).map((gig) => gig.title)).toEqual(['Hang a shelf']);

  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ben, 'Got it in the end');
  await ann.sees('Got it in the end');
});

test('"Cancel gig", "Mark as done" and "Confirm" each hang once and are tapped again', async () => {
  const { ann, ben, id, email } = await annAndBen('Clean the windows');
  await openNearbyGig(ben, 'Clean the windows');
  await accept(ben);
  await openMyGig(ann, 'Clean the windows');

  // The helper finishes. The requester is mailed about it once
  const mails = mailsTo(email);
  let slow = await hold(id);
  const markDone = async () => {
    await ben.tap('Mark as done');
    await ben.answer('Work finished?', 'Mark as done');
  };
  await markDone();
  await sleep(GAVE_UP_MS);
  await ben.answer('Could not mark this gig as done');
  await markDone();
  await sleep(1000);
  await slow.release();
  await ben.sees('Waiting for confirmation');
  await ann.sees('Is the work done?');
  await sleep(1500);
  // The second tap may be answered "already marked"; that is all it may say
  expect(ben.device.dialogs.map((d) => d.message).join()).toMatch(/^$|already marked/);
  ben.putAway();
  expect(updates(ann)).toHaveLength(1);
  ann.putAway();
  expect(mailsTo(email)).toBe(mails + 1);

  slow = await hold(id);
  const confirm = async () => {
    await ann.tap("Confirm it's done");
    await ann.answer('Is the work done?', 'Complete');
  };
  await confirm();
  await sleep(GAVE_UP_MS);
  await ann.answer('Could not complete this gig');
  await confirm();
  await sleep(1000);
  await slow.release();
  await ann.sees('Completed');
  await ben.sees('Completed');
  await sleep(1500);
  expect(updates(ben)).toHaveLength(1);
  expect(ann.device.dialogs.map((d) => d.message).join()).not.toMatch(JARGON);
  ann.putAway();
  ben.putAway();
  await ann.goBack();
  await ben.goBack();
  await ben.tap('Wallet');
  await ben.sees('Earned: Clean the windows');
  expect(ben.lines().filter((line) => line === 'Earned: Clean the windows')).toHaveLength(1);
});

test('a cancel request hangs and is asked again: the helper is asked once', async () => {
  const { ann, ben, id } = await annAndBen('Wash the car');
  await openNearbyGig(ben, 'Wash the car');
  await accept(ben);
  await openMyGig(ann, 'Wash the car');

  const slow = await hold(id);
  const cancel = async () => {
    await ann.tap('Cancel gig');
    await ann.answer('Cancel this gig?', 'Cancel gig');
  };
  await cancel();
  await sleep(GAVE_UP_MS);
  await ann.answer('Could not cancel this gig');
  await cancel();
  await sleep(1000);
  await slow.release();

  await ann.sees('Cancellation requested');
  await ben.sees('Agree to cancel');
  await sleep(1500);
  expect(updates(ben)).toHaveLength(1);
  expect(ann.device.dialogs.map((d) => d.message).join()).toMatch(/already asked|48 hours/);
  expect(ann.hasButton('Cancel gig')).toBe(false);
});
