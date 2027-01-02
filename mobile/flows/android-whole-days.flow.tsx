import { phoneFor, type Phone } from './support';
import { database, pushedTo } from './support/backend';
import { accept, chat, fillInGig, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';

const android = (name: string) => phoneFor(name, undefined, 'android');

async function annAndBen() {
  const location = somewhere();
  return { ann: await newcomer(android('Ann'), location), ben: await newcomer(android('Ben'), location) };
}

/** The gig as the server has it, e.g. "ACCEPTED PAID done". */
function statusOf(id: string) {
  const [gig] = database('SELECT status, "paymentStatus" AS paid, "doneAt" AS done FROM orders WHERE id = $1', [id]);
  return `${gig.status} ${gig.paid}${gig.done && gig.status === 'ACCEPTED' ? ' done' : ''}`;
}

async function backLeaves(phone: Phone) {
  const before = phone.device.exits;
  await phone.back();
  expect(phone.device.exits).toBe(before + 1);
}

test('a whole gig life, with back pressed at every step', async () => {
  const { ann, ben } = await annAndBen();

  // The card sheet is closed, then back: the gig waits unpaid, nothing else is lost
  ann.device.card = 'cancel';
  await fillInGig(ann, 'Paint a fence');
  await ann.answer('Payment needed');
  const [{ id }] = await ann.myGigs();
  expect(statusOf(id)).toBe('PENDING REQUIRES_PAYMENT');
  await ann.back();
  await ann.sees('Gigs near you');
  await openMyGig(ann, 'Paint a fence');
  ann.device.card = 'pay';
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.sees('Open');
  expect(statusOf(id)).toBe('PENDING PAID');

  await openNearbyGig(ben, 'Paint a fence');
  await ben.tap(/^Accept for \$/);
  await ben.back(); // says no to the question, and stays on the gig
  await ben.doesNotSee('Accept this gig?');
  await ben.sees('Paint a fence');
  expect(statusOf(id)).toBe('PENDING PAID');
  await accept(ben);
  expect(statusOf(id)).toBe('ACCEPTED PAID');
  await ann.answer('Gig updated');
  await ann.sees('In progress');

  await ben.tap('Chat with Ann');
  await ben.type('Type a message', 'Bringing a brush');
  await ben.back();
  await ben.sees('Requester');
  await ben.tap('Chat with Ann');
  await ben.sees('Bringing a brush');
  await ben.tap('send');
  await ben.sees('Bringing a brush');
  await ann.tap('Chat with Ben');
  await ann.sees('Bringing a brush');
  await ann.back();
  await ben.back();

  await ben.tap('Mark as done');
  await ben.back();
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  expect(statusOf(id)).toBe('ACCEPTED PAID done');
  await ann.answer('Gig updated');
  await ann.tap("Confirm it's done");
  await ann.back();
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ann.sees('Completed');
  expect(statusOf(id)).toBe('COMPLETED PAID_OUT');
  await ben.answer('Gig updated');
  await ben.sees('Completed');

  for (const [phone, line] of [[ann, 'Paid: Paint a fence'], [ben, 'Earned: Paint a fence']] as const) {
    await phone.back();
    await phone.tap('Wallet');
    await phone.sees(line);
    await phone.back();
    await phone.sees('Gigs near you');
    await backLeaves(phone);
  }
});

test('news arriving over an open question waits its turn, and the gig is still right', async () => {
  const { ann, ben } = await annAndBen();
  await postGig(ann, 'Water plants');
  const [{ id }] = await ann.myGigs();
  await openNearbyGig(ben, 'Water plants');
  await openMyGig(ann, 'Water plants');
  await ann.tap('Cancel gig');
  await ann.sees('Cancel this gig?');

  await accept(ben);
  await ann.sees('In progress');
  expect(ann.device.dialogs.map((d) => d.title)).toEqual(['Cancel this gig?']);
  await ann.answer('Cancel this gig?', 'Keep it');
  await ann.answer('Gig updated');
  expect(statusOf(id)).toBe('ACCEPTED PAID');

  // Asked again, with what is true now
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Keep it');
  expect(statusOf(id)).toBe('ACCEPTED PAID');
});

test('a half-filled gig, the app away and back pressed: the words wait, nothing is posted', async () => {
  const ann = await newcomer(android('Ann'));
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'Fix a gate');
  await ann.type('Reward in dollars', '15');
  await ann.leaveAndReturn();
  await ann.sees('Fix a gate');
  await ann.back();
  await ann.doesNotSee('What do you need done?');
  expect(await ann.myGigs()).toHaveLength(0);
  await ann.tap('Post a gig');
  await ann.sees('Fix a gate');
  await ann.sees('15');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  expect((await ann.myGigs()).map((g) => [g.title, g.status])).toEqual([['Fix a gate', 'PENDING']]);
});

test('a notification tapped with the app killed opens that gig; back goes to the list, then out', async () => {
  const { ann, ben } = await annAndBen();
  await postGig(ann, 'Walk a dog');
  const [{ id }] = await ann.myGigs();
  await ann.closeApp();
  await openNearbyGig(ben, 'Walk a dog');
  await accept(ben);
  ann.device.startedFrom = id;
  await ann.openApp();
  await ann.sees('In progress');
  await ann.sees('Chat with Ben');
  await ann.back();
  await ann.sees('Gigs near you');
  await backLeaves(ann);
});

test('notifications refused, then allowed in Settings: the phone is registered on coming back', async () => {
  const location = somewhere();
  const ann = android('Ann');
  const token = `ExponentPushToken[days-${Date.now()}]`;
  ann.device.pushToken = token;
  ann.device.notificationsAllowed = false;
  await newcomer(ann, location);
  await postGig(ann, 'Sweep a yard');
  const [{ id }] = await ann.myGigs();
  const saved = () => pushedTo(token).length;
  expect(saved()).toBe(0);
  // The channel comes first: Android 13 asks nothing without one
  expect(ann.device.channels).toContain('default');

  await ann.goTo('background');
  ann.device.notificationsAllowed = true;
  await ann.goTo('active');
  await ann.until(() => saved() === 1, 'for the phone to be registered');

  const ben = await newcomer(android('Ben'), location);
  await openNearbyGig(ben, 'Sweep a yard');
  await accept(ben);
  expect(statusOf(id)).toBe('ACCEPTED PAID');
});
