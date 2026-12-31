/**
 * Found while building `model-days`. Each test says what should happen.
 */
import { phoneFor, pushedTo, type Phone } from './support';
import { Faulty } from './support/faults';
import { accept, emailFor, logIn, logOut, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';

let link: Faulty;
beforeEach(async () => {
  link = await Faulty.start();
});
afterEach(() => link.stop());

/** Bo, whose connection can fail, helps Ann with a gig. */
async function annAndBo(title: string) {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const bo = await newcomer(phoneFor('Bo', link), location);
  await postGig(ann, title);
  await openNearbyGig(bo, title);
  await accept(bo);
  return [ann, bo] as const;
}

/** The signal is gone just as they say yes. Returns what they are told. */
async function answerOffline(phone: Phone, dialog: string, button: string) {
  link.cut();
  await phone.answer(dialog, button);
  await phone.sees(/Can't reach PinGig/);
  // Long enough for whatever the app does next
  for (let i = 0; i < 10; i++) await phone.rest();
  link.restore();
  return phone.device.dialogs.splice(0).map((d) => d.title);
}

// Confirm, accept and cancel keep the gig on screen when this happens; these three don't

test('marking as done without a signal leaves the helper on the gig, ready to try again', async () => {
  const [, bo] = await annAndBo('Rake the yard');
  await bo.tap('Mark as done');
  const told = await answerOffline(bo, 'Work finished?', 'Mark as done');

  expect(bo.hasButton('Mark as done')).toBe(true);
  expect(told).toHaveLength(1);
});

test('agreeing to cancel without a signal leaves the helper on the gig, ready to try again', async () => {
  const [ann, bo] = await annAndBo('Sweep the steps');
  await openMyGig(ann, 'Sweep the steps');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await bo.answer('Gig updated');
  await bo.tap('Agree to cancel');
  const told = await answerOffline(bo, 'Agree to cancel?', 'Agree');

  expect(bo.hasButton('Agree to cancel')).toBe(true);
  expect(told).toHaveLength(1);
});

test('reporting a problem without a signal leaves the requester on the gig, ready to try again', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const bo = await newcomer(phoneFor('Bo', link), location);
  await postGig(bo, 'Fix the latch');
  await openNearbyGig(ann, 'Fix the latch');
  await accept(ann);
  await ann.tap('Mark as done');
  await ann.answer('Work finished?', 'Mark as done');
  await ann.sees('Waiting for confirmation');
  await openMyGig(bo, 'Fix the latch');
  await bo.tap('Report a problem');
  const told = await answerOffline(bo, 'Report a problem?', 'Report problem');

  expect(bo.hasButton('Report a problem')).toBe(true);
  expect(told).toHaveLength(1);
});

// The other phone shows the gig as it was, and nothing tells it about your own taps

test('confirming again on a second phone says what happened in plain words', async () => {
  const location = somewhere();
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann'), location, email);
  const bo = await newcomer(phoneFor('Bo'), location);
  await postGig(ann, 'Stack the chairs');
  await openNearbyGig(bo, 'Stack the chairs');
  await accept(bo);

  const tablet = phoneFor('Ann');
  tablet.device.location = { ...location };
  await tablet.openApp();
  await logIn(tablet, email);
  await openMyGig(tablet, 'Stack the chairs');
  await openMyGig(ann, 'Stack the chairs');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');

  await tablet.tap("Confirm it's done");
  await tablet.answer('Is the work done?', 'Complete');
  const told = await tablet.answer('Could not complete this gig');

  await tablet.sees('Completed');
  expect(told.message).toBe('This gig is already completed.');
});

/** Ann, signed in on a second phone too. It can get notifications if given an address. */
async function twoPhonesOfAnn(pushToken: string | null = null) {
  const location = somewhere();
  const email = emailFor('Ann');
  const old = await newcomer(phoneFor('Ann'), location, email);
  const current = phoneFor('Ann');
  current.device.location = { ...location };
  current.device.pushToken = pushToken;
  await current.openApp();
  await logIn(current, email);
  await current.sees('Gigs near you');
  return [old, current] as const;
}

// The next two were found while adding names, passwords and logins to the random days

test('logging out on an old phone leaves notifications on for the phone in use', async () => {
  const token = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
  const [old, current] = await twoPhonesOfAnn(token);
  for (let i = 0; i < 30 && !pushedTo(token).length; i++) await current.rest();
  expect(pushedTo(token)).toEqual(['Ann']);

  await logOut(old);
  for (let i = 0; i < 10; i++) await old.rest();

  expect(pushedTo(token)).toEqual(['Ann']);
});

test('saving on a phone that showed the old name does not put that name back', async () => {
  const [tablet, phone] = await twoPhonesOfAnn();
  // The tablet has its Profile screen open from earlier
  await tablet.tap('Profile');
  await tablet.sees('Save changes');
  await tablet.tap('Nearby');

  await phone.tap('Profile');
  await phone.type('Name', 'Annie');
  await phone.tap('Save changes');
  await phone.answer('Changes saved');

  // Later they only change how far away they hear about gigs
  await tablet.tap('Profile');
  await tablet.tap('5 km');
  await tablet.tap('Save changes');
  await tablet.answer('Changes saved');

  expect((await phone.call('get', '/users/me')).user.name).toBe('Annie');
});
