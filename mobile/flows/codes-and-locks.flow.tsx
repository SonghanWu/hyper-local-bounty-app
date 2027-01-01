/**
 * Codes that ran out, too many wrong passwords, too many code mails, and a new
 * password set on one phone while the other is in the middle of something.
 */
import { database, mailedCode, mailsTo, phoneFor, ServerTrouble, type Phone } from './support';
import { emailFor, logIn, logOut, openNearbyGig, newcomer, PASSWORD, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const NEW_PASSWORD = 'Rainy456day';

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
  // A household of its own: reset mails are limited per address, for every file together
  server.from = `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250)).join('.')}`;
});
afterEach(() => server.stop());

async function freshPhone(owner: string, location = somewhere()) {
  const phone = phoneFor(owner, server);
  phone.device.location = { ...location };
  await phone.openApp();
  return phone;
}

/** A new account whose address still needs the mailed code, left on the code screen. */
async function unverified(name: string, location = somewhere()) {
  const email = emailFor(name, 'example.com');
  const phone = await freshPhone(name, location);
  await phone.tap('Create account');
  await phone.type('Name', name);
  await phone.type('Email', email);
  await phone.type('Password', PASSWORD);
  await phone.type('Confirm password', PASSWORD);
  await phone.tap('Create account');
  await phone.sees('Check your email');
  return { phone, email };
}

/** "Forgot password?" from the login screen, up to being told it is changed. */
async function resetPassword(phone: Phone, email: string) {
  await phone.tap('Forgot password?');
  await phone.type('Email', email);
  await phone.tap('Send code');
  await phone.sees('8-digit code');
  await phone.type('8-digit code', await mailedCode(email, 8));
  await phone.type('New password', NEW_PASSWORD);
  await phone.tap('Change password');
  await phone.answer('Password changed');
}

const account = (email: string) =>
  database('SELECT id, "emailVerified" AS verified FROM users WHERE email = $1', [email.toLowerCase()]);

test('locked out by wrong passwords, typed in capitals and with spaces: a new password lets them in at once', async () => {
  const email = emailFor('Lou');
  const phone = await newcomer(phoneFor('Lou', server), somewhere(), email);
  await logOut(phone);

  const typed = [email, ` ${email.toUpperCase()} `];
  for (let i = 0; i < 10; i++) {
    await logIn(phone, typed[i % 2], `Wrong${i}pass`);
    await phone.sees('Wrong email, phone number or password.');
  }
  // The right one has to wait too, and they are told for how long
  await logIn(phone, typed[1]);
  await phone.sees('Too many attempts. Try again in 15 minutes.');

  await resetPassword(phone, email);
  await phone.type('Password', NEW_PASSWORD);
  await phone.tap('Log in');
  await phone.sees('Gigs near you');
  expect((await phone.call('get', '/users/me')).user.id).toBe(account(email)[0].id);
});

test('locked out of a login by phone number: a new password lets that in too, and the old complaint is gone', async () => {
  const email = emailFor('Pia');
  const phone = await newcomer(phoneFor('Pia', server), somewhere(), email);
  const number = `212555${String(Math.floor(Math.random() * 10_000)).padStart(4, '0')}`;
  database('UPDATE users SET phone = $1 WHERE email = $2', [number, email.toLowerCase()]);
  await logOut(phone);

  for (let i = 0; i < 10; i++) {
    await logIn(phone, number, `Wrong${i}pass`);
    await phone.sees('Wrong email, phone number or password.');
  }
  await logIn(phone, number);
  await phone.sees('Too many attempts. Try again in 15 minutes.');

  await resetPassword(phone, email);
  await phone.sees('Forgot password?');
  expect(phone.reads(/Too many attempts/)).toBe(false);
  // The wrong password went with the complaint about it
  await phone.tap('Log in');
  await phone.sees('Enter your email or phone and your password.');
  await logIn(phone, number, NEW_PASSWORD);
  await phone.sees('Gigs near you');
});

test('the code ran out while it was being typed: after a new one, the old complaint is gone', async () => {
  const { phone, email } = await unverified('Eve');
  const first = await mailedCode(email);
  database(
    `UPDATE users SET "emailVerificationExpiresAt" = "emailVerificationExpiresAt" - interval '1 hour',
      "emailVerificationSentAt" = "emailVerificationSentAt" - interval '1 hour' WHERE email = $1`,
    [email],
  );
  await phone.type('6-digit code', first);
  await phone.tap('Verify email');
  await phone.sees(/code has expired/);

  const mails = mailsTo(email);
  await phone.tap('Send a new code');
  await phone.answer('Code sent');
  expect(phone.reads(/code has expired/)).toBe(false);

  // And its digits are not in the way of the new ones
  await phone.tap('Verify email');
  await phone.sees(/6-digit code from/);
  for (let i = 0; i < 50 && mailsTo(email) === mails; i++) await phone.rest();
  await phone.type('6-digit code', await mailedCode(email));
  await phone.tap('Verify email');
  await phone.answer('Email verified');
  expect(account(email)[0].verified).toBe(true);
});

test('no more code mails today: neither logging in nor "Send code" claims that one was sent', async () => {
  const { phone, email } = await unverified('Max');
  const anHourAgo = () =>
    database(
      `UPDATE users SET "emailVerificationExpiresAt" = "emailVerificationExpiresAt" - interval '1 hour',
        "emailVerificationSentAt" = "emailVerificationSentAt" - interval '1 hour' WHERE email = $1`,
      [email],
    );
  // The sign-up mail and nine more
  for (let i = 0; i < 9; i++) {
    anHourAgo();
    await phone.call('post', '/auth/resend-verification');
  }
  anHourAgo();
  await phone.tap("I'll do this later");
  await logOut(phone);

  const mails = mailsTo(email);
  await logIn(phone, email);
  await phone.sees('Check your email');
  expect(phone.reads(/We sent a 6-digit code/)).toBe(false);
  await phone.tap('Send a new code');
  expect((await phone.answer('Could not resend')).message).toMatch(/try again tomorrow/);

  await phone.tap("I'll do this later");
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', 'Walk the dog');
  await phone.type('Reward in dollars', '20');
  await phone.tap('Continue to payment');
  await phone.answer('Verify your email first', 'Send code');
  await phone.sees('Check your email');
  expect(phone.reads(/We sent a 6-digit code/)).toBe(false);
  expect(mailsTo(email)).toBe(mails);
});

test('a new password set on a second phone verifies them while the first waits on the code screen', async () => {
  const { phone, email } = await unverified('Ida');
  const code = await mailedCode(email);
  const second = await freshPhone('Ida');
  await resetPassword(second, email);
  await second.closeApp();

  await phone.type('6-digit code', code);
  await phone.tap('Verify email');
  await phone.answer('Please log in again');
  await logIn(phone, email, NEW_PASSWORD);
  // Verified by the reset: no code screen again
  await phone.sees('Gigs near you');
  expect(account(email)[0].verified).toBe(true);
});

test('a new password set elsewhere while "Accept this gig?" is up: not taken, and taken after logging in', async () => {
  const home = somewhere();
  const nora = await newcomer(phoneFor('Nora'), home);
  await paidGig(nora, 'Sweep the porch');
  const email = emailFor('Han');
  const phone = await newcomer(phoneFor('Han', server), home, email);
  await setUpPayouts(phone);
  await openNearbyGig(phone, 'Sweep the porch');
  await phone.tap(/^Accept for \$/);
  await phone.sees('Accept this gig?');

  const second = await freshPhone('Han', home);
  await resetPassword(second, email);
  await second.closeApp();

  const gig = () =>
    database(
      `SELECT o.status, o."helperId" AS helper FROM orders o JOIN users u ON u.id = o."requesterId"
       WHERE o.title = 'Sweep the porch' AND u.id = $1`,
      [noraId],
    )[0];
  const noraId = (await nora.call('get', '/users/me')).user.id;
  await phone.answer('Accept this gig?', 'Accept');
  await phone.answer('Please log in again');
  await phone.sees('New to PinGig?');
  expect(phone.device.dialogs).toEqual([]);
  expect(gig()).toEqual({ status: 'PENDING', helper: null });

  await logIn(phone, email, NEW_PASSWORD);
  await openNearbyGig(phone, 'Sweep the porch');
  await phone.tap(/^Accept for \$/);
  await phone.answer('Accept this gig?', 'Accept');
  await phone.answer('Gig accepted');
  await phone.sees('In progress');
  expect(gig()).toEqual({ status: 'ACCEPTED', helper: account(email)[0].id });
});
