/** Ways out of every screen: back, swipe, Android back, tabs, notifications and cold starts. */
import { phoneFor, type Phone } from './support';
import {
  accept,
  emailFor,
  logIn,
  newcomer,
  openMyGig,
  openNearbyGig,
  PASSWORD,
  postGig,
  somewhere,
} from './support/people';
import { paidGig, setUpPayouts } from './support/seed';
import { PIN } from './support/pin';

const android = (name: string) => phoneFor(name, undefined, 'android');

/** The back button leaves the app from here. */
async function backLeaves(phone: Phone) {
  const before = phone.device.exits;
  await phone.back();
  expect(phone.device.exits).toBe(before + 1);
}

async function annAndBen(os: 'ios' | 'android' = 'android') {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann', undefined, os), location);
  const ben = await newcomer(phoneFor('Ben', undefined, os), location);
  await setUpPayouts(ben);
  return [ann, ben] as const;
}

/** Ben has taken Ann's gig and is in its chat. */
async function inChat(title: string) {
  const [ann, ben] = await annAndBen('ios');
  const id = await paidGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await ben.tap('Chat with Ann');
  return { ann, ben, id };
}

async function typed(phone: Phone) {
  const field = () => phone.elements().find((n) => n.props.placeholder === 'Type a message');
  for (let i = 0; i < 100 && !field(); i++) await phone.rest();
  // It could still be emptied a moment later
  for (let i = 0; i < 5; i++) await phone.rest();
  return field()?.props.value;
}

test('a half-written chat message survives going back to read the gig', async () => {
  const { ben } = await inChat('Carry a table');
  await ben.type('Type a message', 'I can be there at six, is the side door open?');
  await ben.goBack();
  await ben.sees('Requester');
  await ben.tap('Chat with Ann');
  expect(await typed(ben)).toBe('I can be there at six, is the side door open?');
});

test('a half-written chat message survives tapping a notification about the same gig', async () => {
  const { ben, id } = await inChat('Carry a chair');
  await ben.type('Type a message', 'On the second floor now');
  ben.device.tapNotification(id);
  await ben.sees('Requester');
  await ben.tap('Chat with Ann');
  expect(await typed(ben)).toBe('On the second floor now');
});

test('a tapped notification over each tab: back returns to that tab, with what was typed', async () => {
  const [ann, ben] = await annAndBen();
  const open = await paidGig(ben, 'Still open');
  const gone = await paidGig(ben, 'Already gone');
  await ben.call('post', `/orders/${gone}/cancel`);

  await ann.tap('Profile');
  await ann.type('Name', 'Ann Half Typed');
  for (const [tab, shows] of [
    ['Profile', 'Delete account'],
    ['Wallet', 'No payments yet'],
    ['My gigs', "You haven't posted a gig yet"],
    ['Map', '1 gig within 2 km'],
  ]) {
    await ann.tap(tab);
    await ann.sees(shows);
    ann.device.tapNotification(open);
    await ann.sees('Still open');
    await ann.sees('Requester');
    await ann.back();
    await ann.sees(shows);
    ann.device.tapNotification(gone);
    await ann.answer("Couldn't load this gig");
    await ann.sees(shows);
    expect(ann.device.exits).toBe(0);
  }
  await ann.tap('Profile');
  await ann.sees('Ann Half Typed');
});

test('a cold start from news of a gig that is gone lands on the list, and back leaves', async () => {
  const [ann, ben] = await annAndBen();
  const gone = await paidGig(ben, 'Taken before you looked');
  await ben.call('post', `/orders/${gone}/cancel`);
  await ann.closeApp();
  ann.device.startedFrom = gone;
  await ann.openApp();
  await ann.answer("Couldn't load this gig");
  await ann.sees('Gigs near you');
  await ann.doesNotSee('Taken before you looked');
  await backLeaves(ann);
});

test('a gig taken while open from the map or the list: back lands where it no longer shows', async () => {
  const [ann, ben] = await annAndBen();
  const cat = await newcomer(android('Cat'), ann.device.location);
  await setUpPayouts(cat);
  const first = await paidGig(ann, 'First to go');
  await ben.tap('Map');
  await ben.sees('1 gig within 2 km');
  await ben.tap(PIN);
  await ben.tap('First to go');
  await ben.sees('Requester');
  await cat.call('post', `/orders/${first}/accept`);
  await ben.back();
  await ben.sees('0 gigs within 2 km');
  await ben.doesNotSee('First to go');

  const second = await paidGig(ann, 'Second to go');
  await ben.tap('Nearby');
  await openNearbyGig(ben, 'Second to go');
  await cat.call('post', `/orders/${second}/accept`);
  await ben.back();
  await ben.sees(/^No gigs within/);
  await ben.doesNotSee('Second to go');
});

test('the login ends while deep inside a gig: the login screen, and nothing behind it', async () => {
  const location = somewhere();
  const email = emailFor('Ann');
  const ann = await newcomer(android('Ann'), location, email);
  const ben = await newcomer(android('Ben'), location);
  await setUpPayouts(ben);
  await postGig(ann, 'Deep inside');
  await openNearbyGig(ben, 'Deep inside');
  await accept(ben);
  await openMyGig(ann, 'Deep inside');
  await ann.tap('Chat with Ben');

  const other = android('Ann');
  other.device.location = location;
  await other.openApp();
  await logIn(other, email);
  await other.tap('Profile');
  await other.tap('Change password');
  await other.type('Current password', PASSWORD);
  await other.type('New password', 'Rainy456day');
  await other.type('Confirm new password', 'Rainy456day');
  await other.tap('Save changes');
  await other.answer('Changes saved');

  await ann.answer('Please log in again');
  await ann.sees('New to PinGig?');
  await backLeaves(ann);
  await logIn(ann, email, 'Rainy456day');
  await ann.sees('Gigs near you');
  await backLeaves(ann);
});

test('sign up, "I already have an account", then back: not the sign-up form again', async () => {
  const ann = android('Ann');
  await ann.openApp();
  await ann.tap('Create account');
  await ann.tap('I already have an account');
  await ann.sees('New to PinGig?');
  const before = ann.device.exits;
  await ann.back();
  expect({ leftTheApp: ann.device.exits > before, sawSignUp: ann.reads('Create your account') }).toEqual({
    leftTheApp: true,
    sawSignUp: false,
  });
});
