/**
 * The backend is really stopped and started while two people are busy with a gig.
 * Neither of them closes the app.
 */
import { phoneFor, type Phone } from './support';
import { Deployment, holdGig } from './support/deploys';
import { accept, chat, newcomer, openMyGig, openNearbyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than the longest pause between two attempts to get the live connection back. */
const RECONNECTED_MS = 9000;
const JARGON = /status code|timeout of \d|Network Error|<html|Internal server error|undefined|\[object/;

let cloud: Deployment;
let holds: Array<Awaited<ReturnType<typeof holdGig>>> = [];
beforeAll(async () => {
  cloud = await Deployment.start();
}, 120_000);
afterEach(async () => {
  for (const hold of holds.splice(0)) await hold.release();
});
afterAll(() => cloud.stop());

async function hold(orderId: string) {
  const held = await holdGig(orderId);
  holds.push(held);
  return held;
}

/** Ann's paid gig, and Ben ready to be paid for helping. */
async function annAndBen(title: string) {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann', cloud), location);
  const ben = await newcomer(phoneFor('Ben', cloud), location);
  await setUpPayouts(ben);
  const id = await paidGig(ann, title);
  return { ann, ben, id };
}

const updates = (phone: Phone) => phone.device.dialogs.filter((d) => d.title === 'Gig updated');
/** The messages on screen, oldest first. */
const bubbles = (phone: Phone, said: string[]) => phone.lines().filter((line) => said.includes(line)).reverse();

async function talking(title: string) {
  const { ann, ben, id } = await annAndBen(title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await openMyGig(ann, title);
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ann, 'Hello Ben');
  await ben.sees('Hello Ben');
  await chat(ben, 'Hello Ann');
  await ann.sees('Hello Ann');
  // Ben's phone knows it too, so nothing of his is on its way when the server goes
  await ben.sees('Hello Ann');
  return { ann, ben, id };
}

test('a new version takes over while a message is on its way: it arrives by itself, once', async () => {
  const { ann, ben, id } = await talking('Bring a ladder');
  // The old server has the message and is busy storing it when it is replaced
  const takeOver = await cloud.prepare();
  const slow = await hold(id);
  await chat(ben, 'I am outside');
  await slow.caught();
  await takeOver();
  await slow.release();

  await ann.sees('I am outside');
  await ben.sees('I am outside');
  await chat(ann, 'Coming down');
  await ben.sees('Coming down');
  await ann.sees('Coming down');
  const said = ['Hello Ben', 'Hello Ann', 'I am outside', 'Coming down'];
  for (const phone of [ann, ben]) {
    expect(bubbles(phone, said)).toEqual(said);
    expect(phone.lines().join(' | ')).not.toMatch(JARGON);
  }
});

test('the server is gone for a while mid-chat: both are told, both send again, same order on both', async () => {
  const { ann, ben } = await talking('Water the plants');
  await cloud.down();
  await sleep(1000);
  await chat(ann, 'The key is under the pot');
  await chat(ben, 'Which pot?');
  await ann.answer('Message not sent');
  await ben.answer('Message not sent');
  await ann.sees('The key is under the pot'); // still in the field
  await ben.sees('Which pot?');
  await cloud.up();
  await sleep(RECONNECTED_MS);

  await ann.tap('send');
  await ben.sees('The key is under the pot');
  await ben.tap('send');
  await ann.sees('Which pot?');
  const said = ['Hello Ben', 'Hello Ann', 'The key is under the pot', 'Which pot?'];
  for (const phone of [ann, ben]) {
    await phone.sees('Which pot?');
    await phone.sees('The key is under the pot');
    expect(bubbles(phone, said)).toEqual(said);
    await phone.goBack();
    await phone.tap(/^Chat with/);
    await phone.sees('Which pot?');
    expect(bubbles(phone, said)).toEqual(said);
  }
});

test('the server is replaced while Accept is being answered: the second tap takes the gig, told once', async () => {
  const { ann, ben, id } = await annAndBen('Walk the dog');
  await openNearbyGig(ben, 'Walk the dog');
  await openMyGig(ann, 'Walk the dog');

  const takeOver = await cloud.prepare();
  const slow = await hold(id);
  await ben.tap(/^Accept for \$/);
  await ben.answer('Accept this gig?', 'Accept');
  await slow.caught();
  await takeOver();
  await slow.release();

  const told = await ben.answer('Could not accept this gig');
  expect(told.message).not.toMatch(JARGON);
  await sleep(RECONNECTED_MS);
  await ben.sees(/^Accept for \$/);
  await accept(ben);

  await ann.sees('Gig updated');
  await ann.sees('Chat with Ben');
  await sleep(1000);
  expect(updates(ann).map((d) => d.message)).toEqual(['Ben accepted "Walk the dog".']);
  ann.device.dialogs.length = 0;
  await ben.goBack();
  await ben.tap('My gigs');
  await ben.sees('Helping (1)');
});

test('a cancel request is waiting across a deploy, and another deploy eats the answer', async () => {
  const { ann, ben, id } = await annAndBen('Move a desk');
  await openNearbyGig(ben, 'Move a desk');
  await accept(ben);
  await openMyGig(ann, 'Move a desk');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ben.answer('Gig updated');
  await ben.sees('Agree to cancel');

  await cloud.replace();
  await sleep(RECONNECTED_MS);
  await ben.sees('Agree to cancel');
  await ann.sees('Cancellation requested');

  const takeOver = await cloud.prepare();
  const slow = await hold(id);
  await ben.tap('Agree to cancel');
  await ben.answer('Agree to cancel?', 'Agree');
  await slow.caught();
  await takeOver();
  await slow.release();
  await ben.answer('Could not cancel this gig');
  await sleep(RECONNECTED_MS);
  await ben.sees('Agree to cancel');
  await ben.tap('Agree to cancel');
  await ben.answer('Agree to cancel?', 'Agree');
  await ben.sees('Cancelled');

  await ann.sees('Gig updated');
  await ann.sees('Cancelled');
  await sleep(1000);
  expect(updates(ann)).toHaveLength(1);
  ann.device.dialogs.length = 0;
  for (const phone of [ann, ben]) {
    for (const gone of ['Agree to cancel', 'Cancel gig', "Confirm it's done", 'Mark as done']) {
      expect(phone.hasButton(gone)).toBe(false);
    }
  }
});

test('"Mark as done" and then "Confirm" are each cut off by a deploy: done once, paid once', async () => {
  const { ann, ben, id } = await annAndBen('Paint the fence');
  await openNearbyGig(ben, 'Paint the fence');
  await accept(ben);
  await openMyGig(ann, 'Paint the fence');

  let takeOver = await cloud.prepare();
  let slow = await hold(id);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await slow.caught();
  await takeOver();
  await slow.release();
  await ben.answer('Could not mark this gig as done');
  await sleep(RECONNECTED_MS);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  await ann.sees('Gig updated');
  await ann.sees('Is the work done?');
  await sleep(1000);
  expect(updates(ann)).toHaveLength(1);
  ann.device.dialogs.length = 0;

  takeOver = await cloud.prepare();
  slow = await hold(id);
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await slow.caught();
  await takeOver();
  await slow.release();
  await ann.answer('Could not complete this gig');
  await sleep(RECONNECTED_MS);
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ann.sees('Completed');
  await ben.sees('Gig updated');
  await ben.sees('Completed');
  await sleep(1000);
  expect(updates(ben)).toHaveLength(1);
  ben.device.dialogs.length = 0;

  await ann.goBack();
  await ben.goBack();
  await ann.tap('Wallet');
  await ann.sees('Paid: Paint the fence');
  await ben.tap('Wallet');
  await ben.sees('Earned: Paint the fence');
  for (const [phone, line] of [[ann, 'Paid: Paint the fence'], [ben, 'Earned: Paint the fence']] as const) {
    expect(phone.lines().filter((text) => text === line)).toHaveLength(1);
  }
});
