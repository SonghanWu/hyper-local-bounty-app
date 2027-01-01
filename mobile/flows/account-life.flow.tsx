import { mailedCode, phoneFor, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  logIn,
  logOut,
  neighbours,
  newcomer,
  openMyGig,
  openNearbyGig,
  postGig,
  signUp,
  somewhere,
} from './support/people';

/** The same account on a second phone, at the same spot. */
async function secondPhone(first: Phone, email: string) {
  const phone = phoneFor(first.owner);
  phone.device.location = { ...first.device.location };
  await phone.openApp();
  await logIn(phone, email);
  await phone.sees('Gigs near you');
  return phone;
}

test('forgotten password: reset on a new phone, and the old phone has to log in again', async () => {
  const email = emailFor('Ann');
  const old = await newcomer(phoneFor('Ann'), somewhere(), email);
  await postGig(old, 'Before the reset');

  const phone = phoneFor('Ann');
  phone.device.location = { ...old.device.location };
  await phone.openApp();
  await phone.type('Email or phone', email);
  await phone.tap('Forgot password?');
  await phone.tap('Send code');
  const code = await mailedCode(email, 8);
  await phone.type('8-digit code', code === '00000000' ? '11111111' : '00000000');
  await phone.type('New password', 'Rainy456day');
  await phone.tap('Change password');
  await phone.sees(/wrong or has expired/);
  await phone.type('8-digit code', code);
  await phone.tap('Change password');
  await phone.answer('Password changed');

  await logIn(phone, email);
  await phone.sees('Wrong email, phone number or password.');
  await logIn(phone, email, 'Rainy456day');
  await openMyGig(phone, 'Before the reset');

  // It may have noticed by itself by now
  if (!old.device.dialogs.length) await old.tap('My gigs');
  await old.answer('Please log in again');
  await old.sees('New to PinGig?');
});

test('the password changes elsewhere while this phone is halfway through posting', async () => {
  const email = emailFor('Ann');
  const mine = await newcomer(phoneFor('Ann'), somewhere(), email);
  const other = await secondPhone(mine, email);
  await other.tap('Post a gig');
  await other.type('What do you need done?', 'Half typed');
  await other.type('Reward in dollars', '20');

  await mine.tap('Profile');
  await mine.tap('Change password');
  await mine.type('Current password', 'Sunny123day');
  await mine.type('New password', 'Rainy456day');
  await mine.type('Confirm new password', 'Rainy456day');
  await mine.tap('Save changes');
  await mine.answer('Changes saved');

  await other.tap('Continue to payment');
  await other.sees('Please log in again');
  for (let i = 0; i < 5; i++) await other.rest();
  // One clear explanation, not also a bare "Unauthorized" on top of it
  expect(other.device.dialogs.map((d) => `${d.title}: ${d.message}`)).toEqual([
    'Please log in again: Your login has expired.',
  ]);
});

test('blocking the requester in the middle of a gig still leaves a way out', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Awkward gig');
  await openNearbyGig(ben, 'Awkward gig');
  await accept(ben);
  await openMyGig(ann, 'Awkward gig');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ann, 'Hurry up');
  await ben.sees('Hurry up');
  await ben.tap('Report or block');
  await ben.answer('Options', 'Block user');
  await ben.answer('Block Ann?', 'Block');
  await ben.answer('Blocked');
  await ben.sees('In progress');

  await chat(ann, 'Are you there?');
  await ann.answer('Message not sent');
  await ann.goBack();

  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  for (let i = 0; i < 10; i++) await ben.rest();
  // It worked, so no error on top of saying so
  expect(ben.device.dialogs.map((dialog) => dialog.title)).toEqual([]);
  await ann.answer('Gig updated');
  await ann.sees('Open');
  // Back on the list, the blocked person's reopened gig isn't offered again
  await ben.goHome();
  await ben.pullToRefresh();
  await ben.sees(/^No gigs within/);
});

test('a helper deletes their account, and the next person on the phone starts clean', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'First job');
  await openNearbyGig(ben, 'First job');
  await accept(ben);
  await ben.goBack();

  await ben.tap('Profile');
  await ben.tap('Delete account');
  await ben.answer('Delete account?', 'Delete');
  await ben.answer('Could not delete account');

  await openMyGig(ann, 'First job');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ann.goBack();

  await ben.tap('Profile');
  await ben.tap('Delete account');
  // Gigs and messages stay with the other person, so neither box may promise that all of it goes
  const asked = await ben.answer('Delete account?', 'Delete');
  expect(asked.message).toContain('Gigs, messages and payments are kept without your name');
  expect(asked.message).toContain('Money you have earned still goes to your bank account on the 1st');
  const done = await ben.answer('Account deleted');
  expect(done.message).toBe('Your account and personal details have been deleted.');
  await signUp(ben, emailFor('Cy'));
  await ben.tap('My gigs');
  await ben.sees('Helping (0)');
  await ben.tap('Wallet');
  await ben.sees('No payments yet');
  await ben.tap('Profile');
  await ben.sees('Log out');
  await logOut(ben);

  await ann.tap('Wallet');
  await ann.tap(/Paid: First job/);
  await ann.sees('Deleted user');
  await ann.sees('Completed');
});
