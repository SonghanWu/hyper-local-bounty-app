import { execFile } from 'child_process';
import path from 'path';
import { promisify } from 'util';
import { database, type Phone } from './support';
import {
  accept,
  chat,
  chatIsLive,
  doOneGig,
  fillInGig,
  neighbours,
  openMyGig,
  openNearbyGig,
  postGig,
} from './support/people';

const idOf = async (phone: Phone, title: string) =>
  (await phone.myGigs()).find((gig) => gig.title === title)!.id as string;

/** The team's script, run as they run it. */
const settle = (id: string, outcome: 'refund' | 'payout') =>
  promisify(execFile)('node', ['dist/scripts/resolve-dispute.js', id, outcome], {
    cwd: path.resolve(__dirname, '../../backend'),
    env: process.env,
  });

async function closedThenTapped(phone: Phone, what: Record<string, unknown>) {
  await phone.closeApp();
  phone.device.startedFrom = what;
  await phone.openApp();
}

const message = (orderId: string) => ({ type: 'CHAT_MESSAGE', orderId });
const update = (orderId: string) => ({ type: 'ORDER_UPDATE', orderId });

test('a message tapped after they blocked its sender: the gig opens and no word can pass', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await doOneGig(ann, ben, 'Fix the gate');
  const id = await idOf(ann, 'Fix the gate');
  await ann.goHome();
  await openMyGig(ann, 'Fix the gate');
  await ann.tap('Report or block');
  await ann.answer('Options', 'Block user');
  await ann.answer('Block Ben?', 'Block');
  await ann.answer('Blocked');

  await closedThenTapped(ann, message(id));
  await ann.sees('Requester');
  await ann.tap('Chat with Ben');
  await ann.sees('Two minutes away');
  await ann.rest();
  await chat(ann, 'Are you there?');
  expect((await ann.answer('Message not sent')).message).toBe('You cannot message this user');
  // The words are not lost
  await ann.sees('Are you there?');
  expect(database('SELECT 1 FROM chat_messages WHERE "message" = $1', ['Are you there?'])).toEqual([]);
  await ann.goHome();
});

test('a message tapped after its sender deleted their account: the gig opens, nothing promises an answer', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await doOneGig(ann, ben, 'Carry the sofa');
  const id = await idOf(ann, 'Carry the sofa');
  await ann.goHome();
  await ben.goHome();
  await ben.tap('Profile');
  await ben.tap('Delete account');
  await ben.answer('Delete account?', 'Delete');
  await ben.answer('Account deleted');

  await ann.goTo('background');
  await ann.goTo('active');
  ann.device.tapNotification(message(id));
  await ann.sees('Requester');
  await ann.doesNotSee('Ben');
  await ann.tap(/^Chat with /);
  await ann.sees('Two minutes away');
  await ann.doesNotSee('Ben');
  await chat(ann, 'Are you there?');
  expect((await ann.answer('Message not sent')).message).toMatch(/deleted their account/);
  await ann.goHome();
});

test('"Cancel gig?" is up, someone takes it and that news is tapped: what they are told is what happened', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Water the roses');
  const id = await idOf(ann, 'Water the roses');
  await openMyGig(ann, 'Water the roses');
  await ann.isLive();
  await ann.tap('Cancel gig');
  await openNearbyGig(ben, 'Water the roses');
  await accept(ben);
  await ann.sees('Gig updated');
  ann.device.tapNotification(update(id));
  await ann.rest();
  // The newer pop-up lies on top of the question
  await ann.answer('Gig updated');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ann.sees(/waiting for your helper/i);
  expect((await ann.myGigs())[0]).toMatchObject({ status: 'ACCEPTED' });
  expect(ann.hasButton('Cancel gig')).toBe(false);
});

test('a reported problem, settled by PinGig, then the old news starts the app: it shows how it ended', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Mow the lawn');
  const id = await idOf(ann, 'Mow the lawn');
  await openNearbyGig(ben, 'Mow the lawn');
  await accept(ben);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  await openMyGig(ann, 'Mow the lawn');
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ann.sees('Problem reported');
  await ben.closeApp();
  await settle(id, 'refund');

  await closedThenTapped(ben, update(id));
  await ben.sees('Requester');
  await ben.sees('Cancelled');
  expect(ben.hasButton('Mark as done')).toBe(false);
  expect(ben.hasButton('Agree to cancel')).toBe(false);
  await ben.goBack();
  await ben.sees('Gigs near you');
});

test('news tapped while "Log out?" is up: logging out still ends on the login page, with no gig left', async () => {
  const [ann] = await neighbours('Ann');
  await postGig(ann, 'Walk the dog');
  const id = await idOf(ann, 'Walk the dog');
  await ann.tap('Profile');
  await ann.tap('Log out');
  ann.device.tapNotification(update(id));
  await ann.rest();
  await ann.answer('Log out?', 'Log out');
  await ann.sees('New to PinGig?');
  await ann.rest();
  await ann.doesNotSee('Walk the dog');
  expect(ann.canGoBack()).toBe(false);
});

test('"Payout returned" tapped with a gig half written: the form keeps its words and closes to the Wallet', async () => {
  const [ann] = await neighbours('Ann');
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'Paint the shed');
  ann.device.tapNotification({ type: 'PAYOUT_RETURNED' });
  await ann.rest();
  await ann.sees('Paint the shed');
  await ann.tap('Close');
  await ann.sees('Wallet');
  await ann.doesNotSee('Gigs near you');
});

test('news tapped with the payment sheet open: the other gig shows, and the unpaid one is not called paid', async () => {
  const [ann] = await neighbours('Ann');
  await postGig(ann, 'First errand');
  const first = await idOf(ann, 'First errand');
  ann.device.card = 'wait';
  await fillInGig(ann, 'Second errand');
  await ann.until(() => ann.device.sheetsShown === 2, 'for the payment sheet');
  ann.device.tapNotification(update(first));
  await ann.sees('Requester');
  await ann.sees('First errand');
  await ann.doesNotSee(/^Pay \$/);
  await ann.goHome();
  await openMyGig(ann, 'Second errand');
  await ann.sees('Pay $20.00 to publish');
});

test('a new name saved while the other is in the chat: their next tapped message shows it', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Sweep the path');
  const id = await idOf(ann, 'Sweep the path');
  await openNearbyGig(ben, 'Sweep the path');
  await accept(ben);
  await openMyGig(ann, 'Sweep the path');
  await ann.tap('Chat with Ben');
  await chatIsLive(ann);
  await ben.goHome();
  await ben.tap('Profile');
  await ben.type('Name', 'Benjamin');
  await ben.tap('Save changes');
  await ben.answer('Changes saved');
  await openMyGig(ben, 'Sweep the path', 'Helping');
  await ben.tap('Chat with Ann');
  await chatIsLive(ben);

  await ann.goTo('background');
  await ann.goTo('active');
  ann.device.tapNotification(message(id));
  await ann.sees('Chat with Benjamin');
  await ann.doesNotSee('Ben');
});
