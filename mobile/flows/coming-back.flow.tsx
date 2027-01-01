/**
 * Someone puts the phone away in the middle of something, without signal, the
 * world moves on, and they come back and tap straight away.
 */
import { Network, phoneFor, type Phone } from './support';
import { accept, chat, emailFor, logIn, logOut, newcomer, openMyGig, openNearbyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Long enough for the pauses between tries to reconnect to reach their longest. */
const A_WHILE_MS = 9000;

let network: Network;
beforeEach(async () => {
  network = await Network.start();
});
afterEach(() => network.stop());

/** Ann's paid gig, Ben ready to take it. Ann or Ben has the signal that comes and goes. */
async function annAndBen(title: string, away: 'Ann' | 'Ben') {
  const location = somewhere();
  const email = emailFor(away);
  const ann = await newcomer(phoneFor('Ann', away === 'Ann' ? network : undefined), location, away === 'Ann' ? email : undefined);
  const ben = await newcomer(phoneFor('Ben', away === 'Ben' ? network : undefined), location);
  await setUpPayouts(ben);
  await paidGig(ann, title);
  return { ann, ben, email, location };
}

async function leave(phone: Phone) {
  await phone.isLive();
  await phone.goTo('background');
  network.cut();
}

async function comeBack(phone: Phone) {
  network.restore();
  await phone.goTo('active');
}

const titles = (phone: Phone) => phone.device.dialogs.map((d) => d.title);
const times = (phone: Phone, text: string) => phone.lines().filter((line) => line === text).length;

test('back on the gig page, the requester is told at once about what happens next', async () => {
  const { ann, ben } = await annAndBen('Mow the lawn', 'Ann');
  await openNearbyGig(ben, 'Mow the lawn');
  await openMyGig(ann, 'Mow the lawn');

  await leave(ann);
  await accept(ben);
  await sleep(A_WHILE_MS);
  await comeBack(ann);
  await ann.sees('Chat with Ben');
  expect(titles(ann)).toEqual([]);

  // A moment later the helper is done: news, not something to find out by looking
  await sleep(200);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.answer('Gig updated');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ben.sees('Completed');
  expect(titles(ann)).toEqual([]);
});

test('back in the chat and typing at once: every message once, on both phones', async () => {
  const { ann, ben } = await annAndBen('Carry a sofa', 'Ann');
  await openNearbyGig(ben, 'Carry a sofa');
  await accept(ben);
  await openMyGig(ann, 'Carry a sofa');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ann, 'Hello Ben');
  await ben.sees('Hello Ben');

  await leave(ann);
  await chat(ben, 'I am at the door');
  await ben.sees('I am at the door');
  await sleep(A_WHILE_MS);
  await comeBack(ann);
  await chat(ann, 'Coming down');

  await ben.sees('Coming down');
  await ann.sees('I am at the door');
  await chat(ben, 'No rush');
  await ann.sees('No rush');
  await sleep(1500);
  for (const phone of [ann, ben]) {
    for (const said of ['Hello Ben', 'I am at the door', 'Coming down', 'No rush']) expect(times(phone, said)).toBe(1);
    expect(titles(phone)).toEqual([]);
  }
});

test('the connection died unnoticed in a pocket: a message typed on return gets through', async () => {
  const { ann, ben } = await annAndBen('Feed the cat', 'Ann');
  await openNearbyGig(ben, 'Feed the cat');
  await accept(ben);
  await openMyGig(ann, 'Feed the cat');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ann, 'Hello Ben');
  await ben.sees('Hello Ben');

  await ann.goTo('background');
  network.forget();
  await sleep(31_000);
  await ann.goTo('active');
  await sleep(1000);
  await chat(ann, 'Are you there?');
  await ben.sees('Are you there?');
  await chat(ben, 'Right here');
  await ann.sees('Right here');
  await sleep(11_000); // longer than the app waits for a receipt
  expect(times(ann, 'Are you there?')).toBe(1);
  expect(titles(ann)).toEqual([]);
});

test('the same in a chat that was opened before, left and opened again', async () => {
  const { ann, ben } = await annAndBen('Water the plants', 'Ann');
  await openNearbyGig(ben, 'Water the plants');
  await accept(ben);
  await openMyGig(ann, 'Water the plants');
  await ann.tap('Chat with Ben');
  await chat(ann, 'First visit');
  await ann.goBack();
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ann, 'Second visit');
  await ben.sees('Second visit');

  await ann.goTo('background');
  network.forget();
  await sleep(31_000);
  await ann.goTo('active');
  await sleep(1000);
  await chat(ann, 'Are you there?');
  await ben.sees('Are you there?');
  await chat(ben, 'Right here');
  await ann.sees('Right here');
  await sleep(11_000);
  expect(times(ann, 'Are you there?')).toBe(1);
  expect(titles(ann)).toEqual([]);
});

test('the connection dies unnoticed while she looks at the chat: after one failed try the next gets through', async () => {
  const { ann, ben } = await annAndBen('Walk the dog', 'Ann');
  await openNearbyGig(ben, 'Walk the dog');
  await accept(ben);
  await openMyGig(ann, 'Walk the dog');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ann, 'Hello Ben');
  await ben.sees('Hello Ben');

  network.forget();
  await chat(ann, 'Are you there?');
  await sleep(11_000);
  expect(titles(ann)).toEqual(['Slow connection']);
  await ann.answer('Slow connection');
  await sleep(2000);
  await chat(ben, 'Right here');
  await ann.sees('Right here');
  await chat(ann, 'Good');
  await ben.sees('Good');
  await sleep(1500);
  expect(times(ben, 'Good')).toBe(1);
  expect(titles(ann)).toEqual([]);
});

test('the gig is cancelled while the helper is away: the old Accept button is refused in plain words', async () => {
  const { ann, ben } = await annAndBen('Trim the hedge', 'Ben');
  await openNearbyGig(ben, 'Trim the hedge');
  await openMyGig(ann, 'Trim the hedge');

  await leave(ben);
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');
  await sleep(2000);
  network.restore();
  // The finger is faster than the reload
  const returning = ben.goTo('active');
  await ben.tapNow(/^Accept for \$/);
  await returning;
  await sleep(2000);

  // Told that it is gone, and answered if their tap still got through: neither twice, whichever is on top
  const told: string[] = [];
  while (titles(ben).length) {
    const title = titles(ben).at(-1)!;
    if (title === 'Accept this gig?') {
      await ben.answer(title, 'Accept');
      await sleep(2000);
    } else {
      told.push(title);
      await ben.answer(title);
    }
  }
  expect(told).toContain('No longer available');
  expect(told.filter((title) => title !== 'No longer available').join()).toMatch(/^(Could not accept this gig)?$/);
  expect(told.length).toBeLessThanOrEqual(2);
  await ben.sees('Gigs near you');
  await ben.doesNotSee('Trim the hedge');
});

test('paid while the helper has the Wallet open and the app away: listed once on return', async () => {
  const { ann, ben } = await annAndBen('Wash the car', 'Ben');
  await openNearbyGig(ben, 'Wash the car');
  await accept(ben);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  await ben.goBack();
  await ben.tap('Wallet');
  await ben.sees('No payments yet');
  await openMyGig(ann, 'Wash the car');

  await leave(ben);
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await sleep(2000);
  await comeBack(ben);

  await ben.sees('Earned: Wash the car');
  await sleep(1500);
  expect(times(ben, 'Earned: Wash the car')).toBe(1);
  expect(titles(ben)).toEqual([]);
  await ben.tap('My gigs');
  await ben.tap(/^Helping \(/);
  await ben.tap('Wash the car');
  await ben.sees('Completed');
  expect(ben.hasButton('Mark as done')).toBe(false);
});

test('the password is changed elsewhere while away: one request to log in, and nothing else pops up', async () => {
  const { ann, email, location } = await annAndBen('Move a piano', 'Ann');
  await openMyGig(ann, 'Move a piano');
  const other = phoneFor('Ann');
  other.device.location = { ...location };
  await other.openApp();
  await logIn(other, email);
  await other.sees('Gigs near you');

  await leave(ann);
  await other.tap('Profile');
  await other.tap('Change password');
  await other.type('Current password', 'Sunny123day');
  await other.type('New password', 'Rainy456day');
  await other.type('Confirm new password', 'Rainy456day');
  await other.tap('Save changes');
  await other.answer('Changes saved');
  await comeBack(ann);

  await ann.sees('Please log in again');
  await sleep(3000);
  expect(titles(ann)).toEqual(['Please log in again']);
  ann.putAway();
  await ann.goTo('background');
  await ann.goTo('active');
  await sleep(2000);
  expect(titles(ann)).toEqual([]);
  await ann.sees('New to PinGig?');
});

test('logged out, then away and back: nothing connects and nothing pops up', async () => {
  const ann = await newcomer(phoneFor('Ann', network));
  await ann.isLive();
  await logOut(ann);
  await ann.goTo('background');
  await ann.goTo('active');
  await sleep(2000);
  expect(titles(ann)).toEqual([]);
  await ann.sees('New to PinGig?');
});
