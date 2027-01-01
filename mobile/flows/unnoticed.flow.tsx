/**
 * Mistakes in the app's code that no other test noticed: each test here was
 * written against a change that broke the app and left the rest green.
 */
import { database, Network, phoneFor, ServerTrouble, stripeEvent, type Phone } from './support';
import { accept, chat, emailFor, logIn, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const servers: Array<{ stop(): void }> = [];
afterAll(() => servers.forEach((server) => server.stop()));

async function trouble() {
  const server = await ServerTrouble.start();
  servers.push(server);
  return server;
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(phone: Phone, check: () => boolean, what: string) {
  for (let i = 0; i < 300 && !check(); i++) await phone.rest();
  if (!check()) throw new Error(`Never happened: ${what}`);
}

/** Ann and Ben at one spot, Ben ready to be paid. Either can be behind a server with trouble. */
async function pair(networks: { ann?: { url: string }; ben?: { url: string } } = {}) {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', networks.ann), spot);
  const ben = await newcomer(phoneFor('Ben', networks.ben), spot);
  await setUpPayouts(ben);
  return [ann, ben] as const;
}

test('a gig the requester confirmed does not say it was completed automatically', async () => {
  const [ann, ben] = await pair();
  const id = await paidGig(ann, 'Mow the lawn');
  await ben.call('post', `/orders/${id}/accept`);
  await ben.call('post', `/orders/${id}/mark-done`);
  await ann.call('post', `/orders/${id}/complete`);
  await openMyGig(ann, 'Mow the lawn');
  await ann.sees('Completed');
  expect(ann.reads('Completed automatically')).toBe(false);
});

test("while the bank has a finished gig's payment, neither side is told of a deadline to confirm", async () => {
  const [ann, ben] = await pair();
  const id = await paidGig(ann, 'Fix the fence');
  await ben.call('post', `/orders/${id}/accept`);
  await ben.call('post', `/orders/${id}/mark-done`);
  const [{ paymentIntentId }] = await ann.myGigs();
  await stripeEvent('charge.dispute.created', { id: `dp_${id}`, payment_intent: paymentIntentId });
  await openMyGig(ann, 'Fix the fence');
  await ann.sees('Payment on hold');
  await openMyGig(ben, 'Fix the fence', 'Helping');
  await ben.sees('Payment on hold');
  expect([ann.reads('Is the work done?'), ben.reads('Waiting for confirmation')]).toEqual([false, false]);
});

test('the form closed while the phone is still finding itself: nothing is posted', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'Carry a sofa');
  await ann.type('Reward in dollars', '20');
  ann.device.gpsMs = 2000;
  await ann.tap('Continue to payment');
  await ann.tap('Close');
  await sleep(3500);
  await ann.rest();
  expect(await ann.myGigs()).toEqual([]);
});

test('location taken away in Settings: "Share my location" is off on coming back', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  // Android's switch calls its value `on`
  const isSharing = () => {
    const props = ann.elements().find((n) => n.props.accessibilityLabel === 'Share my location' && n.props.onChange)?.props;
    return props?.value ?? props?.on;
  };
  await ann.toggle('Share my location');
  await until(ann, () => isSharing() === true, 'the switch to go on');
  await ann.goTo('background');
  ann.device.locationAllowed = false;
  await ann.goTo('active');
  await until(ann, () => isSharing() !== true, 'the switch to go off');
});

test('a gig posted while the app was away is in the list on coming back', async () => {
  const [ann, ben] = await pair();
  await ben.sees(/No gigs within/);
  await ben.goTo('background');
  await paidGig(ann, 'Water the plants');
  await ben.goTo('active');
  await ben.sees('Water the plants');
});

test('a cancelled gig is no longer listed as having a helper', async () => {
  const [ann, ben] = await pair();
  const id = await paidGig(ann, 'Sweep the yard');
  await ben.call('post', `/orders/${id}/accept`);
  await ann.call('post', `/orders/${id}/cancel`);
  await ben.call('post', `/orders/${id}/cancel-request/approve`);
  await ann.tap('My gigs');
  await ann.sees('Sweep the yard');
  await ann.sees('Cancelled');
  expect(ann.reads('Ben is your helper')).toBe(false);
});

test('a name being typed is not overwritten when the app comes back', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await ann.tap('Profile');
  await ann.type('Name', 'Ann Arbor');
  await ann.leaveAndReturn();
  await sleep(1000);
  await ann.rest();
  expect(ann.reads('Ann Arbor')).toBe(true);
});

test('a slow old answer does not take a newer gig out of the nearby list', async () => {
  const slow = await trouble();
  const [ann, ben] = await pair({ ben: slow });
  await ben.sees(/No gigs within/);
  const release = slow.hold(/GET \/orders\/nearby/);
  await ben.pullToRefresh();
  await until(ben, () => slow.hits === 1, 'the list to be asked for');
  await sleep(1000);
  await paidGig(ann, 'Trim the hedge');
  await ben.pullToRefresh();
  await ben.sees('Trim the hedge');
  release();
  await sleep(1000);
  await ben.rest();
  expect(ben.reads('Trim the hedge')).toBe(true);
});

test('a slow old answer does not take a newer gig out of My gigs', async () => {
  const slow = await trouble();
  const [ann] = await pair({ ann: slow });
  await ann.tap('My gigs');
  await ann.sees("You haven't posted a gig yet");
  const release = slow.hold(/GET \/orders\/my-orders/);
  await ann.pullToRefresh();
  await until(ann, () => slow.hits === 1, 'the gigs to be asked for');
  await sleep(1000);
  await paidGig(ann, 'Clear the gutter');
  await ann.pullToRefresh();
  await ann.sees('Clear the gutter');
  release();
  await sleep(1000);
  await ann.rest();
  expect(ann.reads('Clear the gutter')).toBe(true);
});

test('a slow old answer does not take a newer payment out of the wallet', async () => {
  const slow = await trouble();
  const [ann] = await pair({ ann: slow });
  await ann.tap('Wallet');
  await ann.sees('No payments yet');
  const release = slow.hold(/GET \/orders\/my-orders/);
  await ann.pullToRefresh();
  await until(ann, () => slow.hits === 1, 'the payments to be asked for');
  await sleep(1000);
  await paidGig(ann, 'Wash the windows');
  await ann.pullToRefresh();
  await ann.sees('Paid: Wash the windows');
  release();
  await sleep(1000);
  await ann.rest();
  expect(ann.reads('Paid: Wash the windows')).toBe(true);
});

test('a slow answer for the old distance does not change the map', async () => {
  const slow = await trouble();
  const [ann, ben] = await pair({ ben: slow });
  await paidGig(ann, 'Stack the wood');
  // About 1.1 km north of the gig
  await ben.walkTo({ latitude: ben.device.location.latitude + 0.01, longitude: ben.device.location.longitude });
  await ben.tap('Map');
  await ben.sees('1 gig within 2 km');
  const release = slow.hold(/GET \/orders\/nearby.*radius=5000/);
  await ben.tap('5 km');
  await until(ben, () => slow.hits === 1, 'the map to ask');
  await ben.tap('500 m');
  await ben.sees('0 gigs within 500 m');
  release();
  await sleep(1000);
  await ben.rest();
  expect(ben.reads('0 gigs within 500 m')).toBe(true);
});

test('a list on screen stays when a refresh nobody asked for fails', async () => {
  const flaky = await trouble();
  const [ann, ben] = await pair({ ben: flaky });
  await paidGig(ann, 'Feed the cat');
  await ben.pullToRefresh();
  await ben.sees('Feed the cat');
  // The server is replaced by a new one, and the first thing asked of that goes wrong
  flaky.on(/GET \/orders\/nearby/, { status: 502 });
  await flaky.restart(500);
  await until(ben, () => flaky.hits === 1, 'the list to be asked for on the new connection');
  await sleep(1000);
  await ben.rest();
  expect(ben.reads('Feed the cat')).toBe(true);
});

test('a chat that cannot catch up after a server error tries again', async () => {
  const flaky = await trouble();
  const [ann, ben] = await pair({ ann: flaky });
  const id = await paidGig(ann, 'Hang a shelf');
  await ben.call('post', `/orders/${id}/accept`);
  await openMyGig(ann, 'Hang a shelf');
  await ann.tap('Chat with Ben');
  await openMyGig(ben, 'Hang a shelf', 'Helping');
  await ben.tap('Chat with Ann');
  await chat(ben, 'first');
  await ann.sees('first');
  flaky.on(/GET \/chat\/[^/]+\/messages/, { status: 500 });
  const restarted = flaky.restart(3000);
  await chat(ben, 'sent while you were away');
  await restarted;
  await until(ann, () => flaky.hits === 1, 'the chat to catch up');
  await ann.sees('sent while you were away');
});

test("a message that fails after logging out is not left in the next person's chat field", async () => {
  const network = await Network.start();
  servers.push(network);
  const spot = somewhere();
  const [annEmail, benEmail] = [emailFor('Ann'), emailFor('Ben')];
  const shared = await newcomer(phoneFor('Ann', network), spot, annEmail);
  const ben = await newcomer(phoneFor('Ben'), spot, benEmail);
  await setUpPayouts(ben);
  const id = await paidGig(shared, 'Move the boxes');
  await ben.call('post', `/orders/${id}/accept`);
  await openMyGig(shared, 'Move the boxes');
  await shared.tap('Chat with Ben');
  await chat(shared, 'hello');
  await shared.sees('hello');
  network.cut();
  await chat(shared, 'the key is under the mat');
  await shared.goBack();
  await shared.goBack();
  await shared.tap('Profile');
  await shared.answer("Couldn't load your profile");
  await shared.tap('Log out');
  await shared.answer('Log out?', 'Log out');
  await shared.sees('New to PinGig?');
  // The app gives up on the message after eight seconds
  await shared.answer('Message not sent');
  network.restore();
  await logIn(shared, benEmail);
  await shared.sees('Gigs near you');
  await openMyGig(shared, 'Move the boxes', 'Helping');
  await shared.tap('Chat with Ann');
  await shared.sees('hello');
  expect(shared.reads('the key is under the mat')).toBe(false);
});

test('a position from a while ago is not sent to the server as where they are', async () => {
  const email = emailFor('Ben');
  const spot = somewhere();
  const ben = await newcomer(phoneFor('Ben'), spot, email);
  const stored = () => Number(database('SELECT "lastLatitude" FROM users WHERE email = $1', [email])[0].lastLatitude);
  await until(ben, () => Math.abs(stored() - spot.latitude) < 0.001, 'the first position to arrive');
  await ben.closeApp();
  // Somewhere else by now, and GPS takes a while to notice
  ben.device.location = { latitude: spot.latitude + 0.1, longitude: spot.longitude };
  ben.device.lastKnown = { latitude: spot.latitude - 0.1, longitude: spot.longitude };
  ben.device.gpsMs = 8000;
  await ben.openApp();
  await ben.sees(/No gigs within/);
  await sleep(1000);
  await ben.pullToRefresh();
  await sleep(1000);
  expect(stored()).toBeGreaterThan(spot.latitude - 0.05);
});

test('a message refused while another chat is open: the alert says which gig it was for', async () => {
  const network = await Network.start();
  servers.push(network);
  const [ann, ben] = await pair({ ann: network });
  for (const title of ['Rake leaves', 'Shovel snow']) {
    const id = await paidGig(ann, title);
    await ben.call('post', `/orders/${id}/accept`);
  }
  await openMyGig(ann, 'Rake leaves');
  await ann.tap('Chat with Ben');
  await chat(ann, 'hello');
  await ann.sees('hello');
  // Only this message is slow to get there
  network.delayMs = 5000;
  await chat(ann, 'and bring cocaine');
  network.delayMs = 0;
  await ann.goBack();
  await ann.goBack();
  await openMyGig(ann, 'Shovel snow');
  await ann.tap('Chat with Ben');
  const { message } = await ann.answer('Message not sent');
  expect(message).toContain('Rake leaves');
});
