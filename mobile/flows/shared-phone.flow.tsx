/** One phone passed around a household, also while it is still waiting for an answer. */
import { database, phoneFor, pushedTo, ServerTrouble, type Phone } from './support';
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
} from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Long enough for an answer that was let go to be acted on, also on a slow machine. */
const AFTERMATH_MS = 4000;

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

/** An account made on a phone of its own, which is then put away. */
async function account(name: string, location: ReturnType<typeof somewhere>) {
  const email = emailFor(name);
  const phone = await newcomer(phoneFor(name), location, email);
  await phone.closeApp();
  return email;
}

/** The household's phone, on the login screen. It reaches the server through `server`. */
async function familyPhone(location: ReturnType<typeof somewhere>) {
  const phone = phoneFor('Family', server);
  phone.device.location = { ...location };
  phone.device.pushToken = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
  await phone.openApp();
  return phone;
}

async function signIn(phone: Phone, email: string) {
  await logIn(phone, email);
  await phone.sees('Gigs near you');
}

/** The server has had the request that is being held back. */
async function reached(hits = 1) {
  for (let i = 0; i < 200 && server.hits < hits; i++) await sleep(50);
  expect(server.hits).toBe(hits);
}

const userId = (email: string) => database('SELECT id FROM users WHERE email = $1', [email])[0]?.id as string;

/** Which of the distances is picked. */
const distance = (phone: Phone) =>
  phone
    .elements()
    .filter((node) => node.props.accessibilityState?.checked && node.props.accessibilityRole === 'radio')
    .map((node) => node.findAll((t) => (t.type as string) === 'Text')[0]?.children.join(''));

/** Both lists, once loaded: the counts alone read 0 before the server has answered. */
async function noGigs(phone: Phone) {
  await phone.tap('My gigs');
  await phone.tap('Posted (0)');
  await phone.sees("You haven't posted a gig yet");
  await phone.tap('Helping (0)');
  await phone.sees("You're not helping with a gig yet");
}

const messageField = (phone: Phone) =>
  phone.elements().find((n) => n.props.placeholder === 'Type a message')!.props.value ?? '';

test('a household passes one phone back and forth: each finds their own things, and only those', async () => {
  const home = somewhere();
  const [amyEmail, boEmail] = [await account('Amy', home), await account('Bo', home)];
  const nora = await newcomer(phoneFor('Nora'), home);
  await postGig(nora, "Walk Nora's dog", '18');

  const phone = await familyPhone(home);
  const token = phone.device.pushToken!;

  // Amy: a paid gig, one she has not paid for, one she helps with, and things half done
  await signIn(phone, amyEmail);
  await setUpPayouts(phone);
  await postGig(phone, "Carry Amy's parcel", '30');
  phone.device.card = 'cancel';
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', "Move Amy's sofa");
  await phone.type('Reward in dollars', '40');
  await phone.tap('Continue to payment');
  await phone.answer('Payment needed');
  phone.device.card = 'pay';
  const amys = await phone.myGigs();
  const [parcel, sofa] = ["Carry Amy's parcel", "Move Amy's sofa"].map((t) => amys.find((g) => g.title === t)!.id);
  await openNearbyGig(phone, "Walk Nora's dog");
  await accept(phone);
  const dog = (await phone.myGigs()).find((g) => g.title === "Walk Nora's dog")!.id;
  await phone.tap('Chat with Nora');
  await chat(phone, 'Amy here, the gate code is 2580');
  await phone.sees('Amy here, the gate code is 2580');
  await phone.type('Type a message', "Amy's unsent words");
  await phone.goBack();
  await phone.goBack();
  await phone.tap('Nearby');
  await phone.tap('10 km');
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', "Amy's surprise party");
  await phone.type('Details (optional)', 'Do not tell Bo');
  await phone.type('Reward in dollars', '77');
  await phone.tap('Close');
  await phone.tap('Map');
  await phone.tap('5 km');
  await phone.sees(/within 5 km$/);
  await logOut(phone);

  // Bo takes the phone
  await signIn(phone, boEmail);
  expect(distance(phone)).toEqual(['1 km']);
  await phone.tap('Post a gig');
  expect(phone.lines().join('\n')).not.toMatch(/surprise|Do not tell|77/);
  await phone.tap('Close');
  await phone.tap('Map');
  expect(distance(phone)).toEqual(['2 km']);
  await noGigs(phone);
  await phone.tap('Wallet');
  await phone.sees('No payments yet');
  await phone.sees('Not set up yet');
  await phone.tap('Profile');
  await phone.sees('Profile');
  expect(phone.lines().join('\n')).not.toMatch(/Amy/);
  for (let i = 0; i < 40 && pushedTo(token).join() !== 'Bo'; i++) await sleep(100);
  expect(pushedTo(token)).toEqual(['Bo']);

  // News about Amy's work arrives while Bo holds the phone: none of it shows
  phone.device.notified.length = 0;
  await openMyGig(nora, "Walk Nora's dog");
  await nora.tap('Chat with Amy');
  await nora.sees('Amy here, the gate code is 2580');
  await chat(nora, 'Thanks Amy, come at six');
  await nora.sees('Thanks Amy, come at six');
  await nora.goBack();
  await sleep(1500);
  expect(phone.device.dialogs).toEqual([]);
  expect(phone.device.notified).toEqual([]);
  expect(phone.lines().join('\n')).not.toMatch(/come at six|2580/);

  // Old notifications for Amy are still on the phone
  await phone.tap('Nearby');
  for (const hidden of [dog, sofa]) {
    phone.device.tapNotification(hidden);
    await phone.answer("Couldn't load this gig");
    await phone.sees('Gigs near you');
  }
  // Amy's paid gig is open to any neighbour, Bo included, who takes it on
  phone.device.tapNotification(parcel);
  await phone.sees('Requester');
  await phone.sees("Carry Amy's parcel");
  await setUpPayouts(phone);
  await accept(phone);
  await phone.tap('Chat with Amy');
  await chat(phone, 'Bo: parcel is by the door');
  await phone.sees('Bo: parcel is by the door');
  await phone.type('Type a message', "Bo's unsent words");
  await phone.goBack();
  await phone.goBack();
  await logOut(phone);

  // Amy again
  await signIn(phone, amyEmail);
  await phone.tap('My gigs');
  await phone.sees('Posted (2)');
  await phone.sees('Helping (1)');
  await phone.sees('Bo is your helper');
  await phone.sees('Payment needed');
  await phone.tap("Carry Amy's parcel");
  await phone.tap('Chat with Bo');
  await phone.sees('Bo: parcel is by the door');
  expect(messageField(phone)).toBe('');
  await chat(phone, 'Amy: got it, thank you');
  await phone.sees('Amy: got it, thank you');
  await phone.goBack();
  await phone.goBack();
  await openMyGig(phone, "Walk Nora's dog", 'Helping');
  await phone.tap('Chat with Nora');
  await phone.sees('Thanks Amy, come at six');
  expect(phone.reads('Bo: parcel is by the door')).toBe(false);
  await phone.goBack();
  await phone.goBack();
  await phone.tap('Wallet');
  await phone.sees("Paid: Carry Amy's parcel");
  expect(phone.reads("Paid: Move Amy's sofa")).toBe(false);
  await logOut(phone);

  // The parcel is done and paid for, again on the same phone
  await signIn(phone, boEmail);
  await openMyGig(phone, "Carry Amy's parcel", 'Helping');
  await phone.tap('Chat with Amy');
  await phone.sees('Amy: got it, thank you');
  await phone.goBack();
  await phone.tap('Mark as done');
  await phone.answer('Work finished?', 'Mark as done');
  await phone.sees('Waiting for confirmation');
  await phone.goBack();
  await logOut(phone);
  await signIn(phone, amyEmail);
  await openMyGig(phone, "Carry Amy's parcel");
  await phone.tap("Confirm it's done");
  await phone.answer('Is the work done?', 'Complete');
  await phone.answer('Gig completed');
  await phone.sees('Completed');
  await phone.goBack();
  await logOut(phone);
  await signIn(phone, boEmail);
  await phone.tap('Wallet');
  await phone.sees("Earned: Carry Amy's parcel");
  await phone.sees('+$25.50');
  expect(phone.lines().join('\n')).not.toMatch(/Paid: /);
});

test('deleting the account and registering again with the same address starts from nothing', async () => {
  const home = somewhere();
  const nora = await newcomer(phoneFor('Nora'), home);
  await postGig(nora, "Water Nora's roses");
  const phone = await familyPhone(home);
  const token = phone.device.pushToken!;
  const email = emailFor('Family');
  await signUp(phone, email);
  const first = userId(email);
  await postGig(phone, 'Short lived');
  await openMyGig(phone, 'Short lived');
  await phone.tap('Cancel gig');
  await phone.answer('Cancel this gig?', 'Cancel gig');
  await phone.answer('Gig cancelled');
  await phone.goBack();
  await openNearbyGig(phone, "Water Nora's roses");
  await setUpPayouts(phone);
  await accept(phone);
  await phone.tap('Chat with Nora');
  await chat(phone, 'On my way');
  await phone.sees('On my way');
  await phone.type('Type a message', 'Never sent');
  await phone.goBack();
  await phone.tap('Cancel gig');
  await phone.answer('Drop out of this gig?', 'Drop out');
  await phone.answer('You dropped out');
  await phone.sees('Open');
  await phone.goBack();

  await phone.tap('Profile');
  await phone.tap('Delete account');
  await phone.answer('Delete account?', 'Delete');
  await phone.answer('Account deleted');
  await phone.sees('New to PinGig?');
  for (let i = 0; i < 40 && pushedTo(token).length; i++) await sleep(100);
  expect(pushedTo(token)).toEqual([]);

  await signUp(phone, email);
  await phone.sees('Gigs near you');
  expect(userId(email)).not.toBe(first);
  await noGigs(phone);
  await phone.tap('Wallet');
  await phone.sees('No payments yet');
  await phone.sees('Not set up yet');
  // The same gig again, and nothing of the earlier talk comes with it
  await setUpPayouts(phone);
  await openNearbyGig(phone, "Water Nora's roses");
  await accept(phone);
  await phone.tap('Chat with Nora');
  await chat(phone, 'Hello, I am new here');
  await phone.sees('Hello, I am new here');
  expect(phone.reads('On my way')).toBe(false);
  expect(messageField(phone)).toBe('');
});

test('logging out takes their news off the lock screen', async () => {
  const phone = phoneFor('Ann');
  await newcomer(phone);
  phone.device.tray.push('Ben: I am at the side door, apartment 4');
  await logOut(phone);
  await phone.until(() => !phone.device.tray.length, 'the lock screen to be cleared');
});

test('logging out after paying: Stripe\'s sheet forgets who used it', async () => {
  const spot = somewhere();
  const [ann, ben] = [await account('Ann', spot), await account('Ben', spot)];
  const phone = await familyPhone(spot);
  await signIn(phone, ann);
  await postGig(phone, 'Fetch the parcel');
  expect(phone.device.payerKnown).toBe(true);
  await logOut(phone);
  expect(phone.device.payerKnown).toBe(false);
  await signIn(phone, ben);
});


test('answers about the last person arrive after the next one is in: no page of theirs shows up', async () => {
  const home = somewhere();
  const amyEmail = await account('Amy', home);
  const boEmail = await account('Bo', home);
  const phone = await familyPhone(home);
  await signIn(phone, amyEmail);
  await postGig(phone, "Amy's private errand");

  const releases = [server.hold(/^GET \/orders\/my-orders$/)];
  await phone.tap('My gigs');
  await reached(1);
  releases.push(server.hold(/^GET \/users\/me$/));
  await phone.tap('Profile');
  await reached(2);
  releases.push(server.hold(/^GET \/wallet\/balance$/));
  await phone.tap('Wallet');
  await reached(3);
  // The profile is still loading, so there is no button to log out yet
  releases[1]();
  await logOut(phone);
  await signIn(phone, boEmail);
  releases.forEach((release) => release());
  await sleep(AFTERMATH_MS);

  expect(phone.device.dialogs).toEqual([]);
  await noGigs(phone);
  await phone.tap('Wallet');
  await phone.sees('No payments yet');
  await phone.tap('Profile');
  await phone.sees('Profile');
  expect(phone.lines().join('\n')).not.toMatch(/Amy/);
});

test('logging out while a new name is being saved: the next person still sees their own gigs', async () => {
  const home = somewhere();
  const amyEmail = await account('Amy', home);
  const boEmail = await account('Bo', home);
  const nora = await newcomer(phoneFor('Nora'), home);
  const phone = await familyPhone(home);
  await signIn(phone, boEmail);
  await postGig(phone, "Bo's own gig", '22');
  await logOut(phone);

  await signIn(phone, amyEmail);
  await phone.tap('Profile');
  await phone.type('Name', 'Amy Lee');
  const release = server.hold(/^PATCH \/users\/me$/);
  await phone.tap('Save changes');
  await reached();
  // It spins, so she gives up waiting and hands the phone over
  await logOut(phone);
  await signIn(phone, boEmail);
  release();
  await sleep(AFTERMATH_MS);
  phone.putAway();

  await phone.tap('My gigs');
  await phone.sees("Bo's own gig");
  await phone.sees('Posted (1)');
  await phone.tap('Wallet');
  await phone.sees("Paid: Bo's own gig");
  await phone.sees('−$22.00');
  await nora.pullToRefresh();
  await nora.sees("Bo's own gig");
});

test('saving a password, logging out before the answer, then opening the app again', async () => {
  const home = somewhere();
  const amyEmail = await account('Amy', home);
  const phone = await familyPhone(home);
  const token = phone.device.pushToken!;
  await signIn(phone, amyEmail);
  await phone.tap('Profile');
  await phone.tap('Change password');
  await phone.type('Current password', PASSWORD);
  await phone.type('New password', 'Rainy456day');
  await phone.type('Confirm new password', 'Rainy456day');
  const release = server.hold(/^PATCH \/users\/me$/);
  await phone.tap('Save changes');
  await reached();
  await logOut(phone);
  release();
  await sleep(AFTERMATH_MS);
  phone.putAway();

  await phone.closeApp();
  await phone.openApp();
  await phone.sees(/New to PinGig\?|Gigs near you/);
  expect(phone.reads('Gigs near you')).toBe(false);
  expect(pushedTo(token)).toEqual([]);
});

test('saving a password, logging out before the answer, then someone else logging in', async () => {
  const home = somewhere();
  const amyEmail = await account('Amy', home);
  const boEmail = await account('Bo', home);
  const phone = await familyPhone(home);
  await signIn(phone, amyEmail);
  await phone.tap('Profile');
  await phone.tap('Change password');
  await phone.type('Current password', PASSWORD);
  await phone.type('New password', 'Rainy456day');
  await phone.type('Confirm new password', 'Rainy456day');
  const release = server.hold(/^PATCH \/users\/me$/);
  await phone.tap('Save changes');
  await reached();
  await logOut(phone);
  await signIn(phone, boEmail);
  release();
  await sleep(AFTERMATH_MS);
  phone.putAway();

  expect((await phone.call('get', '/users/me')).user.email).toBe(boEmail);
});

test('logging out while the account is being deleted: the next person is not signed out by it', async () => {
  const home = somewhere();
  const amyEmail = await account('Amy', home);
  const boEmail = await account('Bo', home);
  const phone = await familyPhone(home);
  await signIn(phone, amyEmail);
  await phone.tap('Profile');
  const release = server.hold(/^DELETE \/users\/me$/);
  await phone.tap('Delete account');
  await phone.answer('Delete account?', 'Delete');
  await reached();
  await logOut(phone);
  await signIn(phone, boEmail);
  release();
  await sleep(AFTERMATH_MS);

  // Bo's account is fine, and the phone should neither say otherwise nor log him out
  expect(phone.news().map((d) => d.title)).not.toContain('Account deleted');
  await noGigs(phone);
  expect(phone.device.dialogs).toEqual([]);
});

test('Pay, back and log out before the answer, then someone else logging in', async () => {
  const home = somewhere();
  const amyEmail = await account('Amy', home);
  const boEmail = await account('Bo', home);
  const phone = await familyPhone(home);
  await signIn(phone, amyEmail);
  phone.device.card = 'cancel';
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', "Amy's unpaid gig");
  await phone.type('Reward in dollars', '60');
  await phone.tap('Continue to payment');
  await phone.answer('Payment needed');
  await openMyGig(phone, "Amy's unpaid gig");
  const sheets = phone.device.sheetsShown;
  const release = server.hold(/payment-sheet$/);
  await phone.tap(/^Pay \$/);
  await reached();
  await phone.goBack();
  await logOut(phone);
  await signIn(phone, boEmail);
  release();
  await sleep(AFTERMATH_MS);

  expect(phone.device.sheetsShown).toBe(sheets);
});

test('a gig still on its way at log out: no payment sheet or payment words for the next person', async () => {
  const home = somewhere();
  const amyEmail = await account('Amy', home);
  const boEmail = await account('Bo', home);
  const phone = await familyPhone(home);
  await signIn(phone, amyEmail);
  const release = server.hold(/^POST \/orders$/);
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', "Amy's slow gig");
  await phone.type('Reward in dollars', '35');
  await phone.tap('Continue to payment');
  await reached();
  await phone.tap('Close');
  await logOut(phone);
  await signIn(phone, boEmail);
  release();
  await sleep(AFTERMATH_MS);

  expect(phone.device.dialogs.map((d) => `${d.title}: ${d.message}`)).toEqual([]);
  expect(phone.device.sheetsShown).toBe(0);
});

test('"Set up payouts" and log out before the answer, then someone else logging in', async () => {
  const home = somewhere();
  const amyEmail = await account('Amy', home);
  const boEmail = await account('Bo', home);
  const phone = await familyPhone(home);
  await signIn(phone, amyEmail);
  await phone.tap('Wallet');
  await phone.sees('Not set up yet');
  const release = server.hold(/connect\/onboard$/);
  await phone.tap('Set up payouts');
  await reached();
  await logOut(phone);
  await signIn(phone, boEmail);
  release();
  await sleep(AFTERMATH_MS);

  expect(phone.device.openedLinks).toEqual([]);
});

test('logged out before "My gigs" answered: the next person gets no alerts about those gigs', async () => {
  const home = somewhere();
  const amyEmail = await account('Amy', home);
  const boEmail = await account('Bo', home);
  const phone = await familyPhone(home);
  await signIn(phone, amyEmail);
  await paidGig(phone, "Amy's spare key");
  const release = server.hold(/^GET \/orders\/my-orders$/);
  await phone.tap('My gigs');
  await reached();
  await logOut(phone);
  await signIn(phone, boEmail);
  release();
  await sleep(AFTERMATH_MS);

  // Bo shares his location from the shops, a kilometre away
  phone.device.notified.length = 0;
  phone.device.location = { latitude: home.latitude + 0.01, longitude: home.longitude };
  await phone.toggle('Share my location');
  for (let i = 0; i < 10; i++) await phone.rest();
  expect(phone.device.notified).toEqual([]);
  expect(phone.device.dialogs.map((d) => `${d.title}: ${d.message}`)).toEqual([]);
});

test('why a gig could not be accepted is only known after log out: the next person is not told to set up payouts', async () => {
  const home = somewhere();
  const amyEmail = await account('Amy', home);
  const boEmail = await account('Bo', home);
  const ann = await newcomer(phoneFor('Ann'), home);
  await paidGig(ann, 'Move a shelf');
  const phone = await familyPhone(home);
  await signIn(phone, amyEmail);
  const release = server.hold(/^GET \/payments\/connect\/status$/);
  await openNearbyGig(phone, 'Move a shelf');
  await phone.tap(/^Accept for/);
  await phone.answer('Accept this gig?', 'Accept');
  await reached();
  await phone.goBack();
  await logOut(phone);
  await signIn(phone, boEmail);
  release();
  await sleep(AFTERMATH_MS);

  expect(phone.device.dialogs.map((d) => `${d.title}: ${d.message}`)).toEqual([]);
});
