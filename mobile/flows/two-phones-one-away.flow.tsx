/** One account on two phones: one of them has no signal for a while, the other carries on. */
import { AccessibilityInfo } from 'react-native';
import { database, Network, phoneFor, type Phone } from './support';
import { Faulty } from './support/faults';
import { accept, chat, chatIsLive, emailFor, fillInGig, logIn, newcomer, openMyGig, openNearbyGig, PASSWORD, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const announced = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
const said = () => announced.mock.calls.map(([words]) => words);

let network: Network;
beforeEach(async () => {
  network = await Network.start();
});
afterEach(() => network.stop());

/** Ann on a phone whose signal comes and goes and on a tablet, and Ben who took the gig. */
async function twoPhonesAndBen(title: string, link: { url: string } = network) {
  const location = somewhere();
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann', link), location, email);
  const ben = await newcomer(phoneFor('Ben'), location);
  const tablet = phoneFor('Ann');
  tablet.device.location = { ...location };
  await tablet.openApp();
  await logIn(tablet, email);
  await tablet.sees('Gigs near you');
  await setUpPayouts(ben);
  const id = await paidGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  return { ann, tablet, ben, email, id };
}

async function openChat(phone: Phone, title: string, other: string) {
  await openMyGig(phone, title);
  await phone.tap(`Chat with ${other}`);
}

const times = (phone: Phone, text: string) => phone.lines().filter((line) => line === text).length;
const sent = (id: string): string[] =>
  database('SELECT message FROM chat_messages WHERE "orderId" = $1 ORDER BY "createdAt"', [id]).map((row: any) => row.message);

async function leave(phone: Phone) {
  await phone.isLive();
  await phone.goTo('background');
  network.cut();
}

async function comeBack(phone: Phone) {
  network.restore();
  await phone.goTo('active');
}

test('messages picked up after being away are read out together, once', async () => {
  const { ann, tablet, ben } = await twoPhonesAndBen('Walk the dog');
  await openChat(ann, 'Walk the dog', 'Ben');
  await chatIsLive(ann);
  await openChat(tablet, 'Walk the dog', 'Ben');
  await ben.tap('Chat with Ann');
  await chatIsLive(ben);
  // Ben's as well as her own, or it is a third one she missed
  await ann.until(() => times(ann, 'Hello') === 2, "Ben's Hello");

  await leave(ann);
  await chat(ben, 'At the door');
  await chat(ben, 'Nobody answers');
  await chat(tablet, 'Sent from the tablet');
  await ben.sees('Sent from the tablet');
  announced.mockClear();

  await comeBack(ann);
  await ann.sees('Sent from the tablet');
  await ann.sees('Nobody answers');
  await ann.until(() => said().includes('2 new messages from Ben'), 'the missed messages to be announced');
  await ann.leaveAndReturn();
  for (let i = 0; i < 10; i++) await ann.rest();
  expect(said().filter((words) => /new message|At the door|Nobody answers/.test(words))).toEqual(['2 new messages from Ben']);
  for (const text of ['At the door', 'Nobody answers', 'Sent from the tablet']) expect(times(ann, text)).toBe(1);
});

test('words that could not be sent wait while the gig is finished on the tablet, then go once and last', async () => {
  const { ann, tablet, ben, id } = await twoPhonesAndBen('Carry a sofa');
  await openChat(ann, 'Carry a sofa', 'Ben');
  await chatIsLive(ann);
  await ben.tap('Chat with Ann');
  await ben.sees('Hello');

  await ann.isLive();
  network.cut();
  await chat(ann, 'I left the key out');
  await ann.answer('Message not sent');

  await chat(ben, 'All carried');
  await ben.sees('All carried');
  await ben.goBack();
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  await openMyGig(tablet, 'Carry a sofa');
  await tablet.tap("Confirm it's done");
  await tablet.answer('Is the work done?', 'Complete');
  await tablet.answer('Gig completed');

  await comeBack(ann);
  await ann.sees('All carried');
  expect(ann.reads('I left the key out')).toBe(true);
  await ann.tap('send');
  await ann.until(() => sent(id).includes('I left the key out'), 'the message to get there');
  await ann.until(() => times(ann, 'I left the key out') === 1, 'it to show once');
  expect(sent(id)).toEqual(['Hello', 'All carried', 'I left the key out']);
});

test('cancelled on the tablet: the old "Cancel gig" button on the phone says so and the page catches up', async () => {
  const location = somewhere();
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann', network), location, email);
  const tablet = phoneFor('Ann');
  tablet.device.location = { ...location };
  await tablet.openApp();
  await logIn(tablet, email);
  await tablet.sees('Gigs near you');
  const id = await paidGig(ann, 'Rake leaves');
  await openMyGig(ann, 'Rake leaves');
  await ann.isLive();
  network.cut();

  await openMyGig(tablet, 'Rake leaves');
  await tablet.tap('Cancel gig');
  await tablet.answer('Cancel this gig?', 'Cancel gig');
  await tablet.until(() => !tablet.hasButton('Cancel gig'), 'the tablet to show it cancelled');

  network.restore();
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.until(() => ann.device.dialogs.length > 0 || !ann.hasButton('Cancel gig'), 'an answer');
  const words = ann.device.dialogs.splice(0).map((d) => `${d.title}: ${d.message}`);
  expect(words.join(' ')).not.toMatch(/Unauthorized|status code|Network Error|undefined/);
  await ann.until(() => !ann.hasButton('Cancel gig') && !ann.hasButton('Edit gig'), 'the page to catch up');
  expect(database('SELECT status FROM orders WHERE id = $1', [id])).toEqual([{ status: 'CANCELLED' }]);
});

test('posted, answer lost, paid on the tablet: trying the old form again charges nothing without a yes', async () => {
  const link = await Faulty.start();
  try {
    const location = somewhere();
    const email = emailFor('Ann');
    const ann = await newcomer(phoneFor('Ann', link), location, email);
    const tablet = phoneFor('Ann');
    tablet.device.location = { ...location };
    await tablet.openApp();
    await logIn(tablet, email);
    await tablet.sees('Gigs near you');
    const { user } = await ann.call('get', '/users/me');
    const gigs = () => database('SELECT status FROM orders WHERE "requesterId" = $1', [user.id]);

    ann.device.card = 'pay';
    link.next = 'lost';
    await fillInGig(ann, 'Water the plants');
    await ann.until(() => link.hits === 1 && ann.device.dialogs.length > 0, 'to hear that it may not have worked');
    ann.device.dialogs.length = 0;
    expect(gigs()).toHaveLength(1);

    tablet.device.card = 'pay';
    await openMyGig(tablet, 'Water the plants');
    await tablet.tap(/^Pay \$.* to publish$/);
    await tablet.answer('Payment received');

    // What was paid since is done with, so the form now means a new one: the card is asked for again
    ann.device.card = 'cancel';
    await ann.tap('Continue to payment');
    await ann.answer('Payment needed');
    const paid = database(`SELECT 1 FROM orders WHERE "requesterId" = $1 AND "paymentStatus" = 'PAID'`, [user.id]);
    expect(paid).toHaveLength(1);
  } finally {
    link.cut();
  }
});

test('password changed on the tablet while a message waits: it is not sent, and is theirs again after logging in', async () => {
  const { ann, tablet, email, id } = await twoPhonesAndBen('Fix a tap');
  await openChat(ann, 'Fix a tap', 'Ben');
  await chatIsLive(ann);
  await ann.isLive();
  network.cut();

  await tablet.tap('Profile');
  await tablet.tap('Change password');
  await tablet.type('Current password', PASSWORD);
  await tablet.type('New password', 'Rainy456day');
  await tablet.type('Confirm new password', 'Rainy456day');
  await tablet.tap('Save changes');
  await tablet.answer('Changes saved');

  await chat(ann, 'Gate code is 4411');
  network.restore();
  await ann.sees('New to PinGig?');
  for (let i = 0; i < 20; i++) await ann.rest();
  expect(sent(id)).toEqual(['Hello']);
  ann.device.dialogs.length = 0;

  await logIn(ann, email, 'Rainy456day');
  await ann.sees('Gigs near you');
  await openChat(ann, 'Fix a tap', 'Ben');
  await ann.sees('Gate code is 4411');
  expect(sent(id)).toEqual(['Hello']);
});
