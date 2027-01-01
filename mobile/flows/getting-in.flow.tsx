/**
 * Getting into an account: answers that are slow and arrive after the person has
 * gone on to something else, a forgotten password with the usual detours, the
 * address verified late or on another phone, and a login that ends mid-task.
 */
import { database, mailedCode, mailsTo, phoneFor, pushedTo, ServerTrouble, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  logIn,
  logOut,
  newcomer,
  openMyGig,
  openNearbyGig,
  PASSWORD,
  postGig,
  signUp,
  somewhere,
  fillInGig,
} from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Long enough for an answer that was let go to be acted on, also on a slow machine. */
const AFTERMATH_MS = 4000;
const NEW_PASSWORD = 'Rainy456day';

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
  // A household of its own: reset mails are limited per address, for every file together
  server.from = `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250)).join('.')}`;
});
afterEach(() => server.stop());

const pushAddress = () => `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;

/** A phone on the login screen that reaches the server through `server`. */
async function slowPhone(owner: string, location = somewhere()) {
  const phone = phoneFor(owner, server);
  phone.device.location = { ...location };
  phone.device.pushToken = pushAddress();
  await phone.openApp();
  return phone;
}

/** An account made on a phone of its own, which is then put away. */
async function account(name: string, location: ReturnType<typeof somewhere>, domain = 'test.com') {
  const email = emailFor(name, domain);
  const phone = await newcomer(phoneFor(name), location, email);
  await phone.closeApp();
  return email;
}

/** A new account on a phone of its own whose address still needs the mailed code. */
async function unverified(name: string, location = somewhere()) {
  const email = emailFor(name, 'example.com');
  const phone = phoneFor(name);
  phone.device.location = { ...location };
  await phone.openApp();
  await phone.tap('Create account');
  await fillInAccount(phone, name, email);
  await phone.tap('Create account');
  await phone.sees('Check your email');
  return { phone, email };
}

async function fillInAccount(phone: Phone, name: string, email: string) {
  await phone.type('Name', name);
  await phone.type('Email', email);
  await phone.type('Password', PASSWORD);
  await phone.type('Confirm password', PASSWORD);
}

/** The same person signs in on another phone and types the code from the mail there. */
async function verifyOnAnotherPhone(name: string, email: string) {
  const phone = phoneFor(name);
  phone.device.location = somewhere();
  await phone.openApp();
  await logIn(phone, email);
  await phone.sees('Check your email');
  await phone.type('6-digit code', await mailedCode(email));
  await phone.tap('Verify email');
  await phone.answer('Email verified');
  await phone.closeApp();
}

/** The password is changed somewhere else, which ends every login made before. */
async function changePasswordElsewhere(email: string) {
  const ask = async (method: string, url: string, body: object, token?: string) => {
    const response = await fetch(`${process.env.FLOW_URL}${url}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${url} answered ${response.status}`);
    return response.json() as Promise<{ token: string }>;
  };
  const { token } = await ask('POST', '/auth/login', { identifier: email, password: PASSWORD });
  await ask('PATCH', '/users/me', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, token);
}

/** The server has had the requests that are being held back. */
async function reached(hits = 1) {
  for (let i = 0; i < 200 && server.hits < hits; i++) await sleep(50);
  expect(server.hits).toBe(hits);
}

const userId = (email: string) => database('SELECT id FROM users WHERE email = $1', [email])[0]?.id as string;
const nameAt = (email: string) => database('SELECT name FROM users WHERE email = $1', [email])[0]?.name as string;

async function pushSettles(token: string, names: string[]) {
  for (let i = 0; i < 100 && pushedTo(token).join() !== names.join(); i++) await sleep(100);
  expect(pushedTo(token)).toEqual(names);
}

/** Every tab says it is this person's account. */
async function isSignedInAs(phone: Phone, email: string, gigs: string[]) {
  await phone.tap('Profile');
  await phone.sees(email);
  await phone.sees(nameAt(email));
  await phone.tap('My gigs');
  await phone.sees(`Posted (${gigs.length})`);
  for (const gig of gigs) await phone.sees(gig);
  await phone.tap('Wallet');
  if (gigs.length) for (const gig of gigs) await phone.sees(`Paid: ${gig}`);
  else await phone.sees('No payments yet');
  expect((await phone.call('get', '/users/me')).user.id).toBe(userId(email));
  await pushSettles(phone.device.pushToken!, [nameAt(email)]);
}

/** Someone takes a gig of this account: the phone hears of it by itself, once. */
async function hearsAbout(phone: Phone, helper: Phone, title: string) {
  await openMyGig(phone, title);
  await openNearbyGig(helper, title);
  await setUpPayouts(helper);
  await accept(helper);
  await phone.answer('Gig updated');
  await phone.sees(`Chat with ${helper.owner}`);
  await sleep(500);
  expect(phone.device.dialogs).toEqual([]);
}

// ── Slow logins ───────────────────────────────────────────────────────

test('login hangs, they sign up as someone else, then the first answer arrives: the phone stays the new account', async () => {
  const home = somewhere();
  const amy = await account('Amy', home);
  const nora = await newcomer(phoneFor('Nora'), home);
  const phone = await slowPhone('Bo', home);

  const release = server.hold(/^POST \/auth\/login$/);
  await logIn(phone, amy);
  await reached();
  // Tired of the spinner, Bo makes an account instead
  const bo = emailFor('Bo');
  await signUp(phone, bo);
  await phone.sees('Gigs near you');
  await postGig(phone, "Bo's bike repair", '25');
  release();
  await sleep(AFTERMATH_MS);

  expect(phone.device.dialogs).toEqual([]);
  await isSignedInAs(phone, bo, ["Bo's bike repair"]);
  await hearsAbout(phone, nora, "Bo's bike repair");
});

test('the first login answers while the sign-up is still on its way: one account, everywhere', async () => {
  const home = somewhere();
  const amy = await account('Amy', home);
  const nora = await newcomer(phoneFor('Nora'), home);
  const phone = await slowPhone('Amy', home);

  const login = server.hold(/^POST \/auth\/login$/);
  await logIn(phone, amy);
  await reached(1);
  await phone.tap('Create account');
  const bo = emailFor('Bo');
  await fillInAccount(phone, 'Bo', bo);
  const register = server.hold(/^POST \/auth\/register$/);
  await phone.tap('Create account');
  await reached(2);

  login();
  await phone.sees('Gigs near you');
  register();
  await sleep(AFTERMATH_MS);

  expect(phone.device.dialogs).toEqual([]);
  expect(phone.reads('Check your email')).toBe(false);
  await postGig(phone, "Amy's window boxes", '30');
  await isSignedInAs(phone, amy, ["Amy's window boxes"]);
  await hearsAbout(phone, nora, "Amy's window boxes");
});

test('while a login hangs they type another account: a late refusal leaves it typed, and it logs in', async () => {
  const home = somewhere();
  const amy = await account('Amy', home);
  const bo = await account('Bo', home);
  const phone = await slowPhone('Bo', home);

  const release = server.hold(/^POST \/auth\/login$/);
  await logIn(phone, amy, 'Wrong123pass');
  await reached();
  await phone.tap('Forgot password?');
  await phone.sees('Reset your password');
  await phone.goBack();
  await phone.type('Email or phone', bo);
  await phone.type('Password', PASSWORD);
  release();
  await phone.sees('Wrong email, phone number or password.');
  await phone.sees(bo);
  await phone.tap('Log in');
  await phone.sees('Gigs near you');
  await isSignedInAs(phone, bo, []);
});

test('unverified login waiting for its new code, they sign up someone else: no code screen for the first one', async () => {
  const home = somewhere();
  const { phone: first, email: uma } = await unverified('Uma', home);
  await first.closeApp();
  const nora = await newcomer(phoneFor('Nora'), home);
  const phone = await slowPhone('Bo', home);

  const release = server.hold(/resend-verification$/);
  await logIn(phone, uma);
  await reached();
  const bo = emailFor('Bo');
  await signUp(phone, bo);
  await phone.sees('Gigs near you');
  release();
  await sleep(AFTERMATH_MS);

  expect(phone.reads('Check your email')).toBe(false);
  expect(phone.device.dialogs).toEqual([]);
  await postGig(phone, "Bo's parcel", '22');
  await isSignedInAs(phone, bo, ["Bo's parcel"]);
  await hearsAbout(phone, nora, "Bo's parcel");
});

// ── Forgotten password ────────────────────────────────────────────────

test('forgot password with every detour, and the other phone of this person afterwards', async () => {
  const home = somewhere();
  const amy = emailFor('Amy');
  const tablet = await slowPhone('Amy', home);
  await signUp(tablet, amy);
  await tablet.sees('Gigs near you');
  await postGig(tablet, 'Feed the fish');
  await pushSettles(tablet.device.pushToken!, ['Amy']);

  const phone = await slowPhone('Amy', home);
  await logIn(phone, amy, 'Forgotten1pw');
  await phone.sees('Wrong email, phone number or password.');
  await phone.tap('Forgot password?');
  await phone.sees(amy);
  await phone.tap('Send code');
  await phone.sees(/we sent it an 8-digit code/);
  const first = await mailedCode(amy, 8);

  // Off to the mail app and back
  await phone.leaveAndReturn();
  await phone.sees('8-digit code');
  await phone.type('8-digit code', first === '00000000' ? '11111111' : '00000000');
  await phone.type('New password', NEW_PASSWORD);
  await phone.tap('Change password');
  await phone.sees(/wrong or has expired/);

  // Read on the tablet an hour later
  database(`UPDATE users SET "passwordResetSentAt" = "passwordResetSentAt" - interval '1 hour' WHERE email = $1`, [amy]);
  await phone.type('8-digit code', first);
  await phone.tap('Change password');
  await phone.sees(/wrong or has expired/);

  const before = mailsTo(amy);
  await phone.tap("Didn't get a code?");
  await phone.tap('Send code');
  await phone.sees('8-digit code');
  for (let i = 0; i < 100 && mailsTo(amy) === before; i++) await sleep(100);
  const second = await mailedCode(amy, 8);
  await phone.type('8-digit code', second);
  await phone.tap('Change password');
  await phone.answer('Password changed');

  // The old password is gone from the field, and so is what was said about it
  expect(phone.reads('Wrong email, phone number or password.')).toBe(false);
  await phone.tap('Log in');
  await phone.sees('Enter your email or phone and your password.');
  await phone.type('Password', NEW_PASSWORD);
  await phone.tap('Log in');
  await phone.sees('Gigs near you');
  await isSignedInAs(phone, amy, ['Feed the fish']);

  // It may have noticed by itself by now
  if (!tablet.device.dialogs.length) await tablet.tap('My gigs');
  await tablet.answer('Please log in again');
  await tablet.sees('New to PinGig?');
  await pushSettles(phone.device.pushToken!, ['Amy']);
  expect(pushedTo(tablet.device.pushToken!)).toEqual([]);
  await logIn(tablet, amy, NEW_PASSWORD);
  await openMyGig(tablet, 'Feed the fish');
});

test('"Change password" is slow, they go back and start a sign-up: its answer leaves the form alone', async () => {
  const amy = await account('Amy', somewhere());
  const phone = await slowPhone('Amy');
  await phone.tap('Forgot password?');
  await phone.type('Email', amy);
  await phone.tap('Send code');
  await phone.type('8-digit code', await mailedCode(amy, 8));
  await phone.type('New password', NEW_PASSWORD);
  const release = server.hold(/reset-password$/);
  await phone.tap('Change password');
  await reached();
  await phone.goBack();
  await phone.tap('Create account');
  await phone.type('Name', 'Ben');
  release();
  await phone.answer('Password changed');
  await sleep(1000);

  // The news is welcome. Losing the screen they are typing on is not
  expect(phone.reads('Create your account')).toBe(true);
  expect(phone.reads('Ben')).toBe(true);
});

// ── Verifying late ────────────────────────────────────────────────────

test('"Verify email" is slow, they skip and open a gig: its answer leaves them on the gig', async () => {
  const home = somewhere();
  const nora = await newcomer(phoneFor('Nora'), home);
  await paidGig(nora, 'Rake the leaves');
  const phone = await slowPhone('Val', home);
  const val = emailFor('Val', 'example.com');
  await phone.tap('Create account');
  await fillInAccount(phone, 'Val', val);
  await phone.tap('Create account');
  await phone.sees('Check your email');
  await phone.type('6-digit code', await mailedCode(val));
  const release = server.hold(/verify-email$/);
  await phone.tap('Verify email');
  await reached();
  await phone.tap("I'll do this later");
  await openNearbyGig(phone, 'Rake the leaves');
  release();
  await phone.answer('Email verified');
  await sleep(1000);

  expect(phone.reads('Requester')).toBe(true);
});

test('verified on another phone: this one posts, takes a gig and can still use the code screen, without a restart', async () => {
  const home = somewhere();
  const nora = await newcomer(phoneFor('Nora'), home);
  await paidGig(nora, 'Carry a mattress');

  const { phone, email } = await unverified('Val', home);
  await phone.tap("I'll do this later");
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', 'Fix my gate');
  await phone.type('Reward in dollars', '20');
  await phone.tap('Continue to payment');
  await phone.answer('Verify your email first', 'Not now');

  await verifyOnAnotherPhone('Val', email);

  await phone.tap('Post a gig');
  await phone.sees('Fix my gate');
  await phone.tap('Continue to payment');
  await phone.answer('Gig posted');
  await openNearbyGig(phone, 'Carry a mattress');
  await setUpPayouts(phone);
  await accept(phone);

  // A second account, sitting on the code screen while the code is typed elsewhere
  const { phone: other, email: wes } = await unverified('Wes', home);
  await verifyOnAnotherPhone('Wes', wes);
  await other.tap('Send a new code');
  expect((await other.answer('Could not resend')).message).toMatch(/already verified/);
  await other.type('6-digit code', await mailedCode(wes));
  await other.tap('Verify email');
  await other.answer('Email verified');
  await other.sees('Gigs near you');
  await postGig(other, 'Water the plants');
});

test('verified elsewhere while "Verify your email first" is up: no promise of a code that was not sent', async () => {
  const home = somewhere();
  const { phone, email } = await unverified('Xia', home);
  await phone.tap("I'll do this later");
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', 'Paint a fence');
  await phone.type('Reward in dollars', '20');
  await phone.tap('Continue to payment');
  await phone.sees('Verify your email first');
  await verifyOnAnotherPhone('Xia', email);

  const mails = mailsTo(email);
  await phone.answer('Verify your email first', 'Send code');
  for (let i = 0; i < 50 && !phone.reads('Check your email') && !phone.device.dialogs.length; i++) await phone.rest();
  await sleep(500);
  expect(mailsTo(email)).toBe(mails);
  expect(phone.reads(new RegExp(`We sent a 6-digit code to ${email}`))).toBe(false);
});

// ── A login that ends in the middle of something ──────────────────────

test('the login ends with a gig half typed: nothing is posted, and the next person finds an empty form', async () => {
  const home = somewhere();
  const amy = emailFor('Amy');
  const phone = await slowPhone('Amy', home);
  await signUp(phone, amy);
  await phone.sees('Gigs near you');
  await postGig(phone, "Amy's first gig");
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', 'Surprise for Bo');
  await phone.type('Details (optional)', 'Keys are under the pot');
  await phone.type('Reward in dollars', '45');

  await changePasswordElsewhere(amy);
  await phone.tap('Continue to payment');
  await phone.answer('Please log in again');
  await phone.sees('New to PinGig?');
  expect(phone.device.dialogs).toEqual([]);

  const bo = await account('Bo', home);
  await logIn(phone, bo);
  await phone.sees('Gigs near you');
  await phone.tap('Post a gig');
  expect(phone.lines().join('\n')).not.toMatch(/Surprise|under the pot|45/);
  await phone.tap('Close');
  await isSignedInAs(phone, bo, []);
  await logOut(phone);

  await logIn(phone, amy, NEW_PASSWORD);
  await phone.sees('Gigs near you');
  await isSignedInAs(phone, amy, ["Amy's first gig"]);
});

test('the login ends while they pay for a new gig: back in, the form is empty, as that gig is posted', async () => {
  const home = somewhere();
  const amy = emailFor('Amy');
  const phone = await slowPhone('Amy', home);
  await signUp(phone, amy);
  await phone.sees('Gigs near you');
  phone.device.card = 'wait';
  await fillInGig(phone, 'Carry a mattress', '45');
  await phone.until(() => phone.device.sheetsShown === 1, 'for the payment sheet');
  await changePasswordElsewhere(amy);
  await phone.answer('Please log in again');
  phone.device.closeSheet!();

  await logIn(phone, amy, NEW_PASSWORD);
  await phone.sees('Gigs near you');
  await phone.tap('Post a gig');
  const typed = phone.elements().map((n) => n.props.value).filter((value) => typeof value === 'string');
  expect(typed.filter(Boolean)).toEqual([]);
  await phone.tap('Close');
  await phone.answer('Payment needed');
  await phone.tap('My gigs');
  await phone.sees('Payment needed');
  expect((await phone.myGigs()).map((gig) => gig.title)).toEqual(['Carry a mattress']);
});

test('the login ends with a gig half typed: back in, they find their words in the form', async () => {
  const home = somewhere();
  const amy = emailFor('Amy');
  const phone = await slowPhone('Amy', home);
  await signUp(phone, amy);
  await phone.sees('Gigs near you');
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', 'Carry a wardrobe');
  await phone.type('Details (optional)', 'Third floor, no lift');
  await phone.type('Reward in dollars', '45');
  await changePasswordElsewhere(amy);
  await phone.tap('Continue to payment');
  await phone.answer('Please log in again');

  await logIn(phone, amy, NEW_PASSWORD);
  await phone.sees('Gigs near you');
  await phone.tap('Post a gig');
  const typed = () => phone.elements().map((n) => n.props.value).filter((value) => typeof value === 'string');
  expect(typed()).toEqual(expect.arrayContaining(['Carry a wardrobe', 'Third floor, no lift', '45']));
  await phone.tap('Continue to payment');
  await phone.answer('Gig posted');
  await isSignedInAs(phone, amy, ['Carry a wardrobe']);

  // Posted, so the next one starts empty, and logging out leaves nothing behind
  await phone.tap('Nearby');
  await phone.tap('Post a gig');
  expect(typed()).not.toContain('Carry a wardrobe');
  await phone.type('What do you need done?', 'Half a thought');
  await phone.tap('Close');
  await logOut(phone);
  await logIn(phone, amy, NEW_PASSWORD);
  await phone.sees('Gigs near you');
  await phone.tap('Post a gig');
  expect(typed()).not.toContain('Half a thought');
});

test('the login ends as the payment sheet opens: paid once, and there after logging in again', async () => {
  const home = somewhere();
  const amy = emailFor('Amy');
  const phone = await slowPhone('Amy', home);
  await signUp(phone, amy);
  await phone.sees('Gigs near you');

  const release = server.hold(/payment-sheet$/);
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', 'Move the piano');
  await phone.type('Reward in dollars', '60');
  await phone.tap('Continue to payment');
  await reached();
  await changePasswordElsewhere(amy);
  release();
  await phone.sees('Please log in again');
  await phone.sees('New to PinGig?');
  await sleep(AFTERMATH_MS * 2);
  phone.putAway();
  expect(phone.device.sheetsShown).toBe(1);

  await logIn(phone, amy, NEW_PASSWORD);
  await phone.answer('Gig posted');
  await openMyGig(phone, 'Move the piano');
  await phone.sees('Open');
  expect(phone.hasButton(/^Pay \$/)).toBe(false);
  await phone.goBack();
  await isSignedInAs(phone, amy, ['Move the piano']);
  expect(phone.device.sheetsShown).toBe(1);
});

test('the login ends in an open chat: it says so by itself, and only the same person finds the talk again', async () => {
  const home = somewhere();
  const amy = emailFor('Amy');
  const phone = await slowPhone('Amy', home);
  await signUp(phone, amy);
  await phone.sees('Gigs near you');
  const nora = await newcomer(phoneFor('Nora'), home);
  await setUpPayouts(nora);
  await postGig(phone, 'Walk the dog');
  await openNearbyGig(nora, 'Walk the dog');
  await accept(nora);
  const id = (await phone.myGigs())[0].id as string;
  await openMyGig(phone, 'Walk the dog');
  await phone.tap('Chat with Nora');
  await nora.tap('Chat with Amy');
  await chat(nora, 'The gate code is 2580?');
  await phone.sees('The gate code is 2580?');
  await phone.type('Type a message', 'Yes, and the key is');

  await changePasswordElsewhere(amy);
  await phone.answer('Please log in again');
  await phone.sees('New to PinGig?');
  await chat(nora, 'Hello? Still there?');
  await nora.sees('Hello? Still there?');

  const bo = await account('Bo', home);
  await logIn(phone, bo);
  await phone.sees('Gigs near you');
  phone.device.tapNotification(id);
  await phone.sees(/Requester|Couldn't load this gig/);
  expect(phone.lines().join('\n')).not.toMatch(/2580|key is|Still there/);
  expect(phone.hasButton(/^Chat with/)).toBe(false);
  phone.putAway();
  await phone.goHome();
  await logOut(phone);

  await logIn(phone, amy, NEW_PASSWORD);
  await openMyGig(phone, 'Walk the dog');
  await phone.tap('Chat with Nora');
  await phone.sees('The gate code is 2580?');
  await phone.sees('Hello? Still there?');
  await chat(phone, 'Back now');
  await nora.sees('Back now');
});
