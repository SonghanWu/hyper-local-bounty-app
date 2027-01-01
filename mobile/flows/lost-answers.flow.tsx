/**
 * Buttons that change something, when the server did it but the answer got lost,
 * came back as a 502 page, or took 20 seconds. Each test says what should happen.
 */
import { database, mailedCode, mailsTo, phoneFor, pushedTo, ServerTrouble, type Phone } from './support';
import { Faulty } from './support/faults';
import {
  accept,
  emailFor,
  finishPayoutSetup,
  logIn,
  logOut,
  newcomer,
  openMyGig,
  openNearbyGig,
  PASSWORD,
  postGig,
  somewhere,
} from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

let link: Faulty;
let server: ServerTrouble;
beforeEach(async () => {
  link = await Faulty.start();
  server = await ServerTrouble.start();
});
afterEach(() => {
  link.stop();
  server.stop();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Give the app time to react, and close whatever it says. */
async function settle(phone: Phone) {
  for (let i = 0; i < 10; i++) await phone.rest();
  return phone.device.dialogs.splice(0).map((d) => `${d.title}: ${d.message ?? ''}`);
}
const accounts = (email: string) => database('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]).length;

async function fresh(name: string, via?: { url: string }) {
  const phone = phoneFor(name, via);
  phone.device.location = somewhere();
  await phone.openApp();
  return phone;
}

async function fillInAccount(phone: Phone, email: string) {
  await phone.tap('Create account');
  await phone.type('Name', phone.owner);
  await phone.type('Email', email);
  await phone.type('Password', PASSWORD);
  await phone.type('Confirm password', PASSWORD);
}

test('sign up, answer lost: pressing Create account again gets them into their new account', async () => {
  const email = emailFor('Sue', 'example.com');
  const sue = await fresh('Sue', link);
  await fillInAccount(sue, email);
  link.next = 'lost';
  await sue.tap('Create account');
  await sue.sees(/Can't reach PinGig/);
  await sue.tap('Create account');
  for (let i = 0; i < 30 && !sue.reads('Check your email') && !sue.reads(/^Email already registered/); i++) await sue.rest();
  expect(accounts(email)).toBe(1);
  // They made this account a moment ago with this very password
  expect(sue.reads(/^Email already registered/)).toBe(false);
});

test('sign up, answer lost, and the typing mistakes put right before trying again: the account has the new words', async () => {
  const email = emailFor('Sam', 'example.com');
  const digits = `5${String(Date.now()).slice(-6)}`;
  const sam = await fresh('Sam', link);
  await fillInAccount(sam, email);
  await sam.type('Name', 'Smm');
  await sam.type(/^Phone/, `212${digits}`);
  link.next = 'lost';
  await sam.tap('Create account');
  await sam.sees(/Can't reach PinGig/);
  await sam.type('Name', 'Sam');
  await sam.type(/^Phone/, `646${digits}`);
  await sam.tap('Create account');
  await sam.sees('Check your email');
  const [account] = database('SELECT name, phone FROM users WHERE email = $1', [email]);
  expect(account.name).toBe('Sam');
  expect(account.phone).toContain(`646${digits}`);
});

test('log in that takes 20 seconds, then a 502: nothing sticks and the next try works', async () => {
  const email = emailFor('Lou');
  const lou = await newcomer(phoneFor('Lou', server), somewhere(), email);
  await logOut(lou);
  server.on(/\/auth\/login$/, { delayMs: 20_000 });
  await logIn(lou, email);
  await sleep(15_500);
  await lou.sees(/Can't reach PinGig/);
  server.on(/\/auth\/login$/, { status: 502 });
  await lou.tap('Log in');
  await lou.sees(/PinGig has a problem right now/);
  await lou.tap('Log in');
  await lou.sees('Gigs near you');
});

test('logging in unverified while the new code fails: the screen does not claim a code was sent', async () => {
  const email = emailFor('Una', 'example.com');
  const una = await fresh('Una', server);
  await fillInAccount(una, email);
  await una.tap('Create account');
  await una.sees('Check your email');
  await una.tap("I'll do this later");
  await logOut(una);
  // The next day, so the first code is no good any more
  database(
    `UPDATE users SET "emailVerificationSentAt" = now() - interval '1 day',
       "emailVerificationExpiresAt" = now() - interval '1 day' WHERE email = $1`,
    [email],
  );
  const before = mailsTo(email);
  server.on(/resend-verification$/, { status: 502 });
  await logIn(una, email);
  await una.sees('Check your email');
  await sleep(300);
  expect(mailsTo(email)).toBe(before);
  expect(una.reads(new RegExp(`We sent a 6-digit code to ${email}`))).toBe(false);
});

test('new code and verify, answers lost: the newest code works and the account ends up verified', async () => {
  const email = emailFor('Vic', 'example.com');
  const vic = await fresh('Vic', link);
  await fillInAccount(vic, email);
  await vic.tap('Create account');
  await vic.sees('Check your email');
  database(`UPDATE users SET "emailVerificationSentAt" = now() - interval '2 minutes' WHERE email = $1`, [email]);
  const before = mailsTo(email);

  link.next = 'lost';
  await vic.tap('Send a new code');
  await vic.answer('Could not resend');
  expect(mailsTo(email)).toBe(before + 1);
  await vic.tap('Send a new code');
  expect((await vic.answer('Could not resend')).message).toMatch(/wait a minute/);

  await vic.type('6-digit code', await mailedCode(email));
  link.next = 'lost';
  await vic.tap('Verify email');
  await vic.sees(/Can't reach PinGig/);
  await vic.tap('Verify email');
  await vic.answer('Email verified');
  await vic.sees('Gigs near you');
});

async function atResetCode(phone: Phone, email: string) {
  await phone.type('Email or phone', email);
  await phone.tap('Forgot password?');
  link.next = 'lost';
  await phone.tap('Send code');
  await phone.sees(/Can't reach PinGig/);
  await phone.tap('Send code');
  await phone.sees(/we sent it an 8-digit code/);
  await phone.type('8-digit code', await mailedCode(email, 8));
  await phone.type('New password', 'Rainy456day');
}

test('new password, answer lost: trying again does not call the code wrong after it worked', async () => {
  const email = emailFor('Rex');
  const rex = await newcomer(phoneFor('Rex', link), somewhere(), email);
  await logOut(rex);
  await atResetCode(rex, email);

  link.next = 'lost';
  await rex.tap('Change password');
  await rex.sees(/Can't reach PinGig/);
  await rex.tap('Change password');
  for (let i = 0; i < 30 && !rex.reads(/wrong or has expired/) && !rex.device.dialogs.length; i++) await rex.rest();
  // The password is changed, so "request a new one" sends them round in circles
  expect(rex.reads(/wrong or has expired/)).toBe(false);
});

test('name and distance, answer lost or a 502: saving again works', async () => {
  const nia = await newcomer(phoneFor('Nia', link));
  await nia.tap('Profile');
  for (const [fault, name, radius] of [['lost', 'Nia Bell', '5 km'], ['502', 'Nia Cole', '1 km']] as const) {
    await nia.type('Name', name);
    await nia.tap(radius);
    link.next = fault;
    await nia.tap('Save changes');
    await nia.answer('Could not save your changes');
    await nia.tap('Save changes');
    await nia.answer('Changes saved');
    const { user } = await nia.call('get', '/users/me');
    expect([user.name, user.notificationRadius]).toEqual([name, radius === '5 km' ? 5000 : 1000]);
  }
});

test('a name change that seemed to fail can be undone by typing the old name and saving', async () => {
  const ola = await newcomer(phoneFor('Ola', link));
  await ola.tap('Profile');
  await ola.type('Name', 'Ola Nickname');
  link.next = 'lost';
  await ola.tap('Save changes');
  await ola.answer('Could not save your changes');
  // On second thoughts, the old name
  await ola.type('Name', 'Ola');
  await ola.tap('Save changes');
  await ola.answer('Changes saved');
  expect((await ola.call('get', '/users/me')).user.name).toBe('Ola');
});

test('new password from Profile, answer lost: they are told the new password is the one to use', async () => {
  const email = emailFor('Pia');
  const pia = await newcomer(phoneFor('Pia', link), somewhere(), email);
  await pia.tap('Profile');
  await pia.tap('Change password');
  await pia.type('Current password', PASSWORD);
  await pia.type('New password', 'Rainy456day');
  await pia.type('Confirm new password', 'Rainy456day');
  link.next = 'lost';
  await pia.tap('Save changes');
  const told = await settle(pia);
  if (pia.hasButton('Save changes')) await pia.tap('Save changes');
  told.push(...(await settle(pia)));
  // Signed out or not, something has to say which password works now
  expect(told.join(' | ')).toMatch(/new password|password (was|has been|may have been) changed/i);
});

async function askToDelete(phone: Phone) {
  await phone.tap('Delete account');
  await phone.answer('Delete account?', 'Delete');
}

test('delete account, a 502 before anything happened: the next try deletes it', async () => {
  const email = emailFor('Dot');
  const dot = await newcomer(phoneFor('Dot', link), somewhere(), email);
  await dot.tap('Profile');
  link.next = '502';
  await askToDelete(dot);
  await dot.answer('Could not delete account');
  await askToDelete(dot);
  await dot.answer('Account deleted');
  await dot.sees('New to PinGig?');
  expect(accounts(email)).toBe(0);
});

test('delete account, answer lost: in the end they are told the account is gone', async () => {
  const email = emailFor('Del');
  const del = await newcomer(phoneFor('Del', link), somewhere(), email);
  await del.tap('Profile');
  link.next = 'lost';
  await askToDelete(del);
  const told = await settle(del);
  expect(accounts(email)).toBe(0);
  if (del.hasButton('Delete account')) {
    await askToDelete(del);
    told.push(...(await settle(del)));
  }
  await del.sees('New to PinGig?');
  expect(told.join(' | ')).toMatch(/Account deleted|has been deleted/);
});

/** Ann and Ben, with Ben's gig open on Ann's phone. */
async function annAtBensGig(title: string) {
  const location = somewhere();
  const ben = await newcomer(phoneFor('Ben'), location);
  const ann = await newcomer(phoneFor('Ann', link), location);
  await postGig(ben, title);
  await openNearbyGig(ann, title);
  return [ann, ben] as const;
}
/** Rows of this person. */
async function count(table: string, column: string, phone: Phone) {
  const { user } = await phone.call('get', '/users/me');
  return database(`SELECT 1 FROM ${table} WHERE "${column}" = $1`, [user.id]).length;
}

test('block and unblock, answers lost: said honestly, done once, and undone', async () => {
  const [ann] = await annAtBensGig('Block me');
  const block = async () => {
    await ann.tap('Report or block');
    await ann.answer('Options', 'Block user');
    await ann.answer('Block Ben?', 'Block');
  };
  link.next = 'lost';
  await block();
  await ann.answer('Could not block');
  await block();
  await ann.answer('Blocked');
  expect(await count('user_blocks', 'blockerId', ann)).toBe(1);

  await ann.sees('Gigs near you');
  await ann.tap('Profile');
  await ann.sees('Blocked people');
  link.next = 'lost';
  await ann.tap('Unblock Ben');
  await ann.answer('Unblock Ben?', 'Unblock');
  await ann.answer('Could not unblock');
  // The list is read again, so it shows what is true
  await ann.doesNotSee('Blocked people');
});

test('report, answer lost: sending it again does not file it twice', async () => {
  const [ann] = await annAtBensGig('Report me');
  const report = async () => {
    await ann.tap('Report or block');
    await ann.answer('Options', 'Report');
    // Android shows the reasons two at a time
    await ann.answer('Why are you reporting this?', 'Spam');
  };
  link.next = 'lost';
  await report();
  await ann.answer('Could not send report');
  await report();
  await ann.answer('Report sent');
  expect(await count('reports', 'reporterId', ann)).toBe(1);
});

test('drop out, mark done, report a problem, ask to cancel, decline, agree: the page shows what happened', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann', link), location);
  const bo = await newcomer(phoneFor('Bo', link), location);
  await setUpPayouts(bo);
  await postGig(ann, 'Many buttons');
  const take = async () => {
    await bo.goHome();
    await openNearbyGig(bo, 'Many buttons');
    await accept(bo);
    ann.putAway();
  };

  // Drop out: a 502 first changes nothing, then the answer is lost
  await take();
  const dropOut = async () => {
    await bo.tap('Cancel gig');
    await bo.answer('Drop out of this gig?', 'Drop out');
  };
  link.next = '502';
  await dropOut();
  await bo.answer('Could not cancel this gig');
  await bo.sees('In progress');
  link.next = 'lost';
  await dropOut();
  await bo.sees(/^Accept for/);
  expect(bo.hasButton('Cancel gig')).toBe(false);
  await settle(bo);

  await take();
  link.next = 'lost';
  await bo.tap('Mark as done');
  await bo.answer('Work finished?', 'Mark as done');
  await bo.sees('Waiting for confirmation');
  expect(bo.hasButton('Mark as done')).toBe(false);
  await settle(bo);

  await openMyGig(ann, 'Many buttons');
  link.next = 'lost';
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ann.sees('Problem reported');
  expect(ann.hasButton('Report a problem')).toBe(false);
  await settle(ann);

  // A second gig for the cancellation buttons
  await ann.goHome();
  await bo.goHome();
  await postGig(ann, 'More buttons');
  await openNearbyGig(bo, 'More buttons');
  await accept(bo);
  await settle(ann);
  await openMyGig(ann, 'More buttons');
  link.next = 'lost';
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.sees('Cancellation requested');
  expect(ann.hasButton('Cancel gig')).toBe(false);
  await settle(ann);

  await bo.sees('Cancellation requested');
  await settle(bo);
  link.next = '502';
  await bo.tap('Decline');
  await bo.answer('Decline cancellation?', 'Decline');
  await bo.answer('Could not decline');
  await bo.sees('Cancellation requested');
  link.next = 'lost';
  await bo.tap('Decline');
  await bo.answer('Decline cancellation?', 'Decline');
  await bo.sees('Cancellation declined');
  expect(bo.hasButton('Decline')).toBe(false);
  await settle(bo);

  // Agree, on a third gig
  await bo.goHome();
  await ann.goHome();
  await postGig(ann, 'Last buttons');
  await openNearbyGig(bo, 'Last buttons');
  await accept(bo);
  await settle(ann);
  await openMyGig(ann, 'Last buttons');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await bo.sees('Cancellation requested');
  await settle(bo);
  link.next = 'lost';
  await bo.tap('Agree to cancel');
  await bo.answer('Agree to cancel?', 'Agree');
  await bo.sees('Cancelled');
  expect(bo.hasButton('Agree to cancel')).toBe(false);
});

test('mark as done that takes 20 seconds: the page ends up right', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const bo = await newcomer(phoneFor('Bo', server), location);
  await setUpPayouts(bo);
  await paidGig(ann, 'Slow answer');
  await openNearbyGig(bo, 'Slow answer');
  await accept(bo);
  server.on(/mark-done$/, { delayMs: 20_000 });
  await bo.tap('Mark as done');
  await bo.answer('Work finished?', 'Mark as done');
  await sleep(15_500);
  await bo.sees('Waiting for confirmation');
  expect(bo.hasButton('Mark as done')).toBe(false);
});

test('set up payouts, answer lost: the second try opens the same Stripe account', async () => {
  const pam = await newcomer(phoneFor('Pam', link));
  await pam.tap('Wallet');
  await pam.sees('Not set up yet');
  link.next = 'lost';
  await pam.tap('Set up payouts');
  await pam.answer('Could not open payout setup');
  const before = (await pam.call('get', '/users/me')).user.stripeAccountId;
  await pam.tap('Set up payouts');
  await finishPayoutSetup(pam);
  expect(pam.device.openedLinks.at(-1)).toContain(before);
});

test('log out while the server only says 502: signed out at once, notifications stop soon after', async () => {
  const token = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
  const kim = phoneFor('Kim', link);
  kim.device.location = somewhere();
  kim.device.pushToken = token;
  await newcomer(kim, kim.device.location);
  for (let i = 0; i < 30 && !pushedTo(token).length; i++) await kim.rest();
  expect(pushedTo(token)).toEqual(['Kim']);
  link.next = '502';
  await logOut(kim);
  // Tried again after 15 seconds
  await sleep(17_000);
  expect(link.hits).toBe(1);
  expect(pushedTo(token)).toEqual([]);
});
