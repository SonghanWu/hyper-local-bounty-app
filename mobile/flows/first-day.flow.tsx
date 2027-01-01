import { database, mailedCode, mailsTo, phoneFor, type Phone } from './support';
import {
  accept,
  emailFor,
  logIn,
  logOut,
  openMyGig,
  openNearbyGig,
  postGig,
  somewhere,
} from './support/people';

const PASSWORD = 'Sunny123day';

async function fresh(name: string, location = somewhere()) {
  const phone = phoneFor(name);
  phone.device.location = { ...location };
  await phone.openApp();
  return phone;
}

async function fillInAccount(phone: Phone, email: string, name = phone.owner) {
  await phone.type('Name', name);
  await phone.type('Email', email);
  await phone.type('Password', PASSWORD);
  await phone.type('Confirm password', PASSWORD);
}

/** A new account whose email still needs the mailed code. */
async function unverified(phone: Phone, email: string) {
  await phone.tap('Create account');
  await fillInAccount(phone, email);
  await phone.tap('Create account');
  await phone.sees('Check your email');
}

async function enterCode(phone: Phone, code: string) {
  await phone.type('6-digit code', code);
  await phone.tap('Verify email');
}

/** As if this account's mailed codes were sent a day ago. */
function aDayPasses(email: string) {
  database(
    `UPDATE users SET "emailVerificationSentAt" = "emailVerificationSentAt" - interval '1 day',
       "emailVerificationExpiresAt" = "emailVerificationExpiresAt" - interval '1 day',
       "passwordResetSentAt" = "passwordResetSentAt" - interval '1 day' WHERE email = $1`,
    [email],
  );
}

const wrong = (code: string) => (code[0] === '1' ? '2' : '1') + code.slice(1);

async function newerMail(email: string, than: number) {
  for (let i = 0; i < 50 && mailsTo(email) <= than; i++) await new Promise((r) => setTimeout(r, 100));
  return mailsTo(email) > than;
}

test('a clumsy sign-up: each mistake is explained, then autofill with spaces works', async () => {
  const taken = emailFor('Amy', 'example.com');
  const first = await fresh('Amy');
  await unverified(first, taken);

  const phone = await fresh('Bo');
  await phone.tap('Create account');
  await phone.tap('Create account');
  await phone.sees('Enter your name, email and a password.');
  await fillInAccount(phone, 'bo@gmail,com');
  await phone.tap('Create account');
  await phone.sees(/^Check your email address/);

  await phone.type('Email', emailFor('Bo', 'example.com'));
  await phone.type('Password', 'sunnyday');
  await phone.type('Confirm password', 'sunnyday');
  await phone.tap('Create account');
  await phone.sees('Your password needs an uppercase letter, a lowercase letter and a number.');
  await phone.type('Confirm password', 'sunnydya');
  await phone.tap('Create account');
  await phone.sees("The two passwords don't match.");

  // Someone else's address, typed with capitals and a space after it
  await fillInAccount(phone, ` ${taken.toUpperCase()} `);
  await phone.type('Password', 'Another456day');
  await phone.type('Confirm password', 'Another456day');
  await phone.tap('Create account');
  await phone.sees(/^Email already registered/);

  const email = emailFor('Bo', 'example.com');
  await fillInAccount(phone, `${email} `, 'Bo ');
  await phone.tap('Create account');
  await phone.sees(new RegExp(`We sent a 6-digit code to ${email}\\.`));
  await enterCode(phone, await mailedCode(email));
  await phone.answer('Email verified');
  await phone.sees('Gigs near you');

  await logOut(phone);
  await logIn(phone, ` ${email.toUpperCase()} `);
  await phone.sees('Gigs near you');
});

test('code late, wrong and expired, app killed half way, then a first gig up to being paid', async () => {
  const location = somewhere();
  const email = emailFor('Ben', 'example.com');
  const ann = await fresh('Ann', location);
  await unverified(ann, emailFor('Ann'));
  await ann.tap("I'll do this later");
  const ben = await fresh('Ben', location);
  await unverified(ben, email);

  // Off to the mail app and back: the screen is still there
  await ben.leaveAndReturn();
  await ben.sees('Check your email');
  await ben.tap('Verify email');
  await ben.sees('Enter the 6-digit code from the email.');
  await ben.tap('Send a new code');
  await ben.answer('Could not resend');
  await enterCode(ben, wrong(await mailedCode(email)));
  await ben.sees('That code is wrong. Check that it is from the newest email.');

  // The next day
  aDayPasses(email);
  await enterCode(ben, await mailedCode(email));
  await ben.sees('This code has expired. Request a new one.');

  // Killed before getting a new one
  await ben.closeApp();
  await ben.openApp();
  await ben.sees('Gigs near you');

  await postGig(ann, 'First job');
  await openNearbyGig(ben, 'First job');
  await ben.tap(/^Accept for \$/);
  expect((await ben.answer('Accept this gig?', 'Accept')).message).toMatch(/^You receive \$\d+\.\d\d after PinGig's 15% fee\. The requester is told/);
  const sent = mailsTo(email);
  await ben.answer('Verify your email first', 'Send code');
  await ben.sees('Check your email');
  expect(await newerMail(email, sent)).toBe(true);
  await enterCode(ben, await mailedCode(email));
  await ben.answer('Email verified');

  // Back on the gig, not on the home screen
  await accept(ben);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  await openMyGig(ann, 'First job');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ben.answer('Gig updated');
  await ben.sees('Completed');
  await ben.goBack();
  await ben.tap('Wallet');
  await ben.sees('Earned: First job');
  await ben.sees('+$17.00');
});

test('the code pasted from the mail with a space in front of it still verifies', async () => {
  const email = emailFor('Cy', 'example.com');
  const phone = await fresh('Cy');
  await unverified(phone, email);
  await phone.paste('6-digit code', ` ${await mailedCode(email)}`);
  await phone.tap('Verify email');
  await phone.answer('Email verified');
});

test('logging in the next day: the code the screen says it sent really arrives', async () => {
  const email = emailFor('Dee', 'example.com');
  const phone = await fresh('Dee');
  await unverified(phone, email);
  await phone.tap("I'll do this later");
  await logOut(phone);
  aDayPasses(email);
  const before = mailsTo(email);

  await logIn(phone, email);
  await phone.sees('Check your email');
  await phone.sees(new RegExp(`We sent a 6-digit code to ${email}`));
  // Waits for that mail, then types the newest code from the inbox
  await newerMail(email, before);
  await enterCode(phone, await mailedCode(email));
  await phone.answer('Email verified');
});

test('forgot password: wrong code, weak password, an old code after a newer one', async () => {
  const email = emailFor('Eve');
  const phone = await fresh('Eve');
  await unverified(phone, email);
  await phone.tap("I'll do this later");
  await logOut(phone);

  await phone.type('Email or phone', ` ${email} `);
  await phone.tap('Forgot password?');
  await phone.tap('Send code');
  await phone.sees(/we sent it an 8-digit code/);
  const old = await mailedCode(email, 8);
  aDayPasses(email);
  await phone.tap("Didn't get a code?");
  const before = mailsTo(email);
  await phone.tap('Send code');
  expect(await newerMail(email, before)).toBe(true);
  const code = await mailedCode(email, 8);

  await phone.type('New password', 'Rainy456day');
  await phone.type('8-digit code', old);
  await phone.tap('Change password');
  await phone.sees(/wrong or has expired/);
  await phone.type('8-digit code', code.slice(0, 7));
  await phone.tap('Change password');
  await phone.sees('Enter the 8-digit code from the email.');
  await phone.type('8-digit code', code);
  await phone.type('New password', 'rainyday');
  await phone.tap('Change password');
  await phone.sees(/uppercase letter, one lowercase letter/);
  await phone.leaveAndReturn();
  await phone.type('New password', 'Rainy456day');
  await phone.tap('Change password');
  await phone.answer('Password changed');
  await logIn(phone, email, 'Rainy456day');
  await phone.sees('Gigs near you');
});
