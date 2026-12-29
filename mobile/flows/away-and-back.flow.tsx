/** The app is left for a long while, and the world changes in the meantime. */
import { Network, phoneFor, type Phone } from './support';
import { accept, chat, emailFor, logIn, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const PASSWORD = 'Sunny123day';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let network: Network;
beforeEach(async () => {
  network = await Network.start();
});
afterEach(() => network.stop());

/**
 * The phone sleeps: its connections die, so live updates sent meanwhile are lost.
 * Later it is back on the network and the app comes to the front.
 */
async function awayWhile(phone: Phone, happens: () => Promise<unknown>) {
  network.cut();
  await sleep(1000);
  await happens();
  network.restore();
  await sleep(6000); // the longest pause between two reconnection attempts
  await phone.leaveAndReturn();
  for (let i = 0; i < 10; i++) await phone.rest();
}

/** Ann's phone is the one that gets left alone. */
async function annAndBen() {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann', network), location);
  const ben = await newcomer(phoneFor('Ben'), location);
  return [ann, ben] as const;
}

async function acceptAndFinish(helper: Phone, title: string) {
  await openNearbyGig(helper, title);
  await accept(helper);
  await helper.tap('Mark as done');
  await helper.answer('Work finished?', 'Mark as done');
  await helper.sees('Waiting for confirmation');
}

test('left on my gig: coming back shows that the work is waiting to be confirmed', async () => {
  const [ann, ben] = await annAndBen();
  await postGig(ann, 'Mow the lawn');
  await openMyGig(ann, 'Mow the lawn');

  await awayWhile(ann, () => acceptAndFinish(ben, 'Mow the lawn'));

  // Money goes out by itself after 72 hours, and this screen can't be pulled to refresh
  await ann.sees('Is the work done?');
});

test('left on my gig: tapping the notification about it shows what happened', async () => {
  const [ann, ben] = await annAndBen();
  await postGig(ann, 'Rake leaves');
  await openMyGig(ann, 'Rake leaves');
  const [{ id }] = await ann.myGigs();

  await awayWhile(ann, () => acceptAndFinish(ben, 'Rake leaves'));
  ann.device.tapNotification(id);
  for (let i = 0; i < 10; i++) await ann.rest();

  await ann.sees('Is the work done?');
});

test('left on a gig that someone else took: coming back says so and shows the list', async () => {
  const [ann, ben] = await annAndBen();
  const cy = await newcomer(phoneFor('Cy'), ben.device.location);
  await setUpPayouts(ann);
  await postGig(ben, 'Carry a sofa');
  await openNearbyGig(ann, 'Carry a sofa');

  await awayWhile(ann, async () => {
    await openNearbyGig(cy, 'Carry a sofa');
    await accept(cy);
  });
  await ann.answer('No longer available');
  await ann.sees(/^No gigs within/);
});

test('blocked while away in the chat: the next message is refused, explained and kept', async () => {
  const [ann, ben] = await annAndBen();
  await postGig(ben, 'Water the plants');
  await openNearbyGig(ann, 'Water the plants');
  await accept(ann);
  await ann.tap('Chat with Ben');
  await chat(ann, 'See you soon');
  await ann.sees('See you soon');
  const [gig] = await ben.myGigs();

  await awayWhile(ann, () => ben.call('post', `/users/${gig.helper.id}/block`));
  await chat(ann, 'Are you home?');
  const told = await ann.answer('Message not sent');
  expect(told.message).not.toMatch(/No connection/);
  await ann.sees('Are you home?');
});

test('left on the wallet while a gig is confirmed: the money is there on return', async () => {
  const [ann, ben] = await annAndBen();
  await setUpPayouts(ann);
  const id = await paidGig(ben, 'Fix the gate');
  await ann.call('post', `/orders/${id}/accept`);
  await ann.call('post', `/orders/${id}/mark-done`);
  await ann.tap('Wallet');
  await ann.sees('No payments yet');

  await awayWhile(ann, () => ben.call('post', `/orders/${id}/complete`));
  await ann.sees('Earned: Fix the gate');
  await ann.tap('Earned: Fix the gate');
  await ann.sees('Completed');
});

test('login ended while away on an unpaid gig: no payment sheet, and one payment after logging in', async () => {
  const email = emailFor('Ann');
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann', network), location, email);
  const other = phoneFor('Ann');
  other.device.location = location;
  await other.openApp();
  await logIn(other, email);
  await other.sees('Gigs near you');

  ann.device.card = 'cancel';
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'Paint a door');
  await ann.type('Reward in dollars', '20');
  await ann.tap('Continue to payment');
  await ann.answer('Payment needed');
  await openMyGig(ann, 'Paint a door');

  await awayWhile(ann, async () => {
    await other.tap('Profile');
    await other.tap('Change password');
    await other.type('Current password', PASSWORD);
    await other.type('New password', 'Rainy456day');
    await other.type('Confirm new password', 'Rainy456day');
    await other.tap('Save changes');
    await other.answer('Changes saved');
  });
  ann.device.card = 'pay';
  if (ann.hasButton(/^Pay /)) await ann.tap(/^Pay /);
  await ann.answer('Please log in again');
  await ann.sees('New to PinGig?');
  expect(ann.device.sheetsShown).toBe(1);

  await logIn(ann, email, 'Rainy456day');
  await openMyGig(ann, 'Paint a door');
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.sees('Open');
  expect(ann.device.sheetsShown).toBe(2);
});
