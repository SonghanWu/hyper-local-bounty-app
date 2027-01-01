/**
 * Nearby, My gigs, Wallet and Profile with something still on its way, a
 * question on screen, or an odd title. Each test says what should happen.
 */
import { Network, phoneFor, type Phone } from './support';
import { emailFor, logIn, logOut, neighbours, newcomer, openMyGig, postGig, somewhere } from './support/people';
import { paidGig } from './support/seed';

async function rests(phone: Phone, times: number) {
  for (let i = 0; i < times; i++) await phone.rest();
}

test('logged out while a change was still being saved, and in again: an ended login is still noticed', async () => {
  const network = await Network.start();
  const spot = somewhere();
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann', network), spot, email);

  await ann.tap('Profile');
  await ann.type('Name', 'Annabel');
  network.delayMs = 1500;
  await ann.tap('Save changes');
  await ann.tap('Log out');
  await ann.answer('Log out?', 'Log out');
  await ann.sees('New to PinGig?');
  // The answer about the name arrives, for nobody
  await rests(ann, 50);
  network.delayMs = 0;
  ann.putAway();
  await logIn(ann, email);
  await ann.sees('Gigs near you');

  // The password is changed on another phone, which ends this login
  const other = phoneFor('Ann');
  other.device.location = { ...spot };
  await other.openApp();
  await logIn(other, email);
  await other.sees('Gigs near you');
  await other.tap('Profile');
  await other.tap('Change password');
  await other.type('Current password', 'Sunny123day');
  await other.type('New password', 'Rainy456day');
  await other.type('Confirm new password', 'Rainy456day');
  await other.tap('Save changes');
  await other.answer('Changes saved');

  await ann.tap('My gigs');
  await ann.answer('Please log in again');
  await ann.sees('New to PinGig?');
  network.stop();
});

test('a gig with a sum of money in its title: the wallet shows what was really paid', async () => {
  const [ann] = await neighbours('Ann');
  await paidGig(ann, 'Transfer: $5 to my cousin', 20);
  await ann.goHome();
  await ann.tap('Wallet');
  await ann.sees('Paid: Transfer: $5 to my cousin');
  await ann.sees('−$20.00');
});

test('a notification tapped while "Log out?" is asked: the gig opens, and the answer still logs out', async () => {
  const [ann] = await neighbours('Ann');
  await postGig(ann, 'Water the plants');
  const { id } = (await ann.myGigs())[0];
  await ann.goHome();
  await ann.tap('Profile');
  await ann.tap('Log out');
  ann.device.tapNotification(id);
  await rests(ann, 10);
  await ann.answer('Log out?', 'Log out');
  await ann.sees('New to PinGig?');
  await rests(ann, 10);
  expect(ann.reads('Water the plants')).toBe(false);
});
