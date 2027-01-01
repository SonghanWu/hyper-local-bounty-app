import { phoneFor, pushedTo, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  logIn,
  logOut,
  newcomer,
  openMyGig,
  openNearbyGig,
  postGig,
  signUp,
  somewhere,
} from './support/people';

const PASSWORD = 'Sunny123day';
const pushAddress = () => `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;

/** A phone that can get notifications, at the given spot, not signed in yet. */
async function realPhone(owner: string, location = somewhere()) {
  const phone = phoneFor(owner);
  phone.device.location = { ...location };
  phone.device.pushToken = pushAddress();
  await phone.openApp();
  return phone;
}

async function signIn(phone: Phone, email: string) {
  await logIn(phone, email);
  await phone.sees('Gigs near you');
}

/** The server hears about the push address a moment after the screen changes. */
async function settled(token: string, names: string[]) {
  for (let i = 0; i < 30 && pushedTo(token).join() !== names.join(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return pushedTo(token);
}

async function secondPhone(owner: string, location: ReturnType<typeof somewhere>, email: string) {
  const phone = phoneFor(owner);
  phone.device.location = { ...location };
  await phone.openApp();
  await signIn(phone, email);
  return phone;
}

async function changePassword(phone: Phone) {
  await phone.tap('Profile');
  await phone.tap('Change password');
  await phone.type('Current password', PASSWORD);
  await phone.type('New password', 'Rainy456day');
  await phone.type('Confirm new password', 'Rainy456day');
  await phone.tap('Save changes');
  await phone.answer('Changes saved');
}

test('a second person signs up on the same phone: notifications move to them', async () => {
  const phone = await realPhone('Ann');
  const token = phone.device.pushToken!;
  const email = emailFor('Ann');
  await newcomer(phoneFor('Ann'), phone.device.location, email);
  await signIn(phone, email);
  expect(await settled(token, ['Ann'])).toEqual(['Ann']);

  await logOut(phone);
  expect(await settled(token, [])).toEqual([]);

  await phone.tap('Create account');
  await phone.type('Name', 'Cy');
  await phone.type('Email', emailFor('Cy'));
  await phone.type('Password', PASSWORD);
  await phone.type('Confirm password', PASSWORD);
  await phone.tap('Create account');
  await phone.tap("I'll do this later");
  await phone.sees('Gigs near you');
  // Cy allowed notifications, and expects to hear about their gigs
  expect(await settled(token, ['Cy'])).toEqual(['Cy']);
});

test('a new password shuts out a lost phone: its notifications stop too', async () => {
  const email = emailFor('Ann');
  const mine = await newcomer(phoneFor('Ann'), somewhere(), email);
  const lost = await realPhone('Ann', mine.device.location);
  const token = lost.device.pushToken!;
  await signIn(lost, email);
  expect(await settled(token, ['Ann'])).toEqual(['Ann']);

  await changePassword(mine);
  await lost.tap('My gigs');
  await lost.answer('Please log in again');
  await lost.sees('New to PinGig?');

  expect(await settled(token, [])).toEqual([]);
});

test('the password changes while the other phone is in a chat: it says to log in', async () => {
  const email = emailFor('Ann');
  const location = somewhere();
  const mine = await newcomer(phoneFor('Ann'), location, email);
  const ben = await newcomer(phoneFor('Ben'), location);
  await postGig(mine, 'Move a piano');
  await openNearbyGig(ben, 'Move a piano');
  await accept(ben);

  const other = await secondPhone('Ann', location, email);
  await openMyGig(other, 'Move a piano');
  await other.tap('Chat with Ben');
  await chat(other, 'See you at noon');
  await other.sees('See you at noon');

  await changePassword(mine);
  // Not "no connection": the connection is fine, this login has ended
  await other.sees(/log in/i);
});

test('the account is deleted while the other phone is writing a gig: nothing is posted', async () => {
  const email = emailFor('Ann');
  const location = somewhere();
  const mine = await newcomer(phoneFor('Ann'), location, email);
  const ben = await newcomer(phoneFor('Ben'), location);
  const other = await secondPhone('Ann', location, email);
  await other.tap('Post a gig');
  await other.type('What do you need done?', 'Never to be seen');
  await other.type('Reward in dollars', '20');

  await mine.tap('Profile');
  await mine.tap('Delete account');
  await mine.answer('Delete account?', 'Delete');
  await mine.answer('Account deleted');

  await other.tap('Continue to payment');
  await other.answer('Please log in again');
  await other.sees('New to PinGig?');
  expect(other.device.dialogs).toEqual([]);
  expect(other.device.sheetsShown).toBe(0);
  await logIn(other, email);
  await other.sees('Wrong email, phone number or password.');

  await ben.pullToRefresh();
  await ben.sees(/^No gigs within/);


  // The next person on that phone starts with an empty form
  await other.tap('Create account');
  await signUp(other, emailFor('Cy'));
  await other.tap('Post a gig');
  expect(other.reads('Never to be seen')).toBe(false);
});
