/**
 * A phone that has no position although nothing is wrong, a code mail that fails
 * late, words for a helper who has gone, and words kept over an expired login.
 */
import { database, mailedCode, Network, phoneFor, type Phone } from './support';
import { chat, chatIsLive, emailFor, logIn, logOut, newcomer, openMyGig, PASSWORD, postGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const field = (phone: Phone): string | undefined =>
  phone.elements().find((n) => n.props.placeholder === 'Type a message')?.props.value;

let network: Network;
beforeEach(async () => (network = await Network.start()));
afterEach(() => network.stop());

async function fillInAndContinue(phone: Phone) {
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', 'Water the plants');
  await phone.type('Reward in dollars', '20');
  await phone.tap('Continue to payment');
}

test('allowed, but the phone finds no position: neither Home nor posting sends them to Settings', async () => {
  const dan = await newcomer(phoneFor('Dan'), somewhere());
  await dan.closeApp();
  dan.device.gpsMs = Infinity;
  dan.device.lastKnown = null;
  await dan.openApp();
  await wait(21_000);
  await dan.sees("Can't find your location");
  await dan.doesNotSee('Turn on location');

  await fillInAndContinue(dan);
  await wait(20_000);
  const said = await dan.answer("Can't find your location");
  expect(said.message).not.toMatch(/Settings|Allow/);
  await dan.tap('Close');

  // The phone has found itself by now
  dan.device.gpsMs = 0;
  await dan.tap('Try again');
  await dan.sees(/^No gigs within/);
});

test("the phone's location switched off: posting says that, not that access is refused", async () => {
  const eve = await newcomer(phoneFor('Eve'), somewhere());
  await eve.closeApp();
  eve.device.locationOn = false;
  await eve.openApp();
  if (eve.device.os === 'android') await eve.answer('Turn on device location?', 'No thanks');
  await eve.sees('Turn on location');
  // PinGig's own page in Settings has nothing to turn on then
  expect(eve.hasButton('Open Settings')).toBe(false);
  await eve.sees(/Your phone's location is off/);
  if (eve.device.os === 'ios') {
    await eve.tap('Map');
    expect((await eve.answer('Turn on location')).message).toMatch(/Location Services in Settings, under Privacy & Security/);
    await eve.sees('Turn on location to see gigs');
    expect(eve.hasButton('Open Settings')).toBe(false);
    await eve.tap('Nearby');
  }
  await fillInAndContinue(eve);
  if (eve.device.os === 'android') await eve.answer('Turn on device location?', 'No thanks');
  expect((await eve.answer('Location is off')).message).not.toMatch(/Allow location access/);
  eve.device.locationOn = true;
  await eve.leaveAndReturn();
  await eve.tap('Close');
  await eve.sees(/^No gigs within/);
});

test('Android: location switched off as the map opens, then on again: the map follows without reopening', async () => {
  const spot = somewhere();
  const gus = await newcomer(phoneFor('Gus'), spot);
  await postGig(gus, 'Mow the lawn');
  const hal = await newcomer(phoneFor('Hal', undefined, 'android'), spot);
  await hal.sees('Mow the lawn');

  hal.device.locationOn = false;
  await hal.tap('Map');
  await hal.answer('Turn on device location?', 'No thanks');
  await hal.sees(/^1 gig within/);
  // From the quick settings, which the app doesn't hear of
  hal.device.locationOn = true;
  await wait(6_000);
  await hal.walkTo({ latitude: spot.latitude + 0.2, longitude: spot.longitude });
  await hal.sees(/^0 gigs within/);
});

test('the code mail fails after sign-up has answered: the screen says so, and a new one comes', async () => {
  const cat = phoneFor('Cat');
  cat.device.location = somewhere();
  await cat.openApp();
  const email = emailFor('slow-unlucky', 'example.org');
  await cat.tap('Create account');
  await cat.type('Name', 'Cat');
  await cat.type('Email', email);
  await cat.type('Password', PASSWORD);
  await cat.type('Confirm password', PASSWORD);
  await cat.tap('Create account');
  await cat.sees(/We sent a 6-digit code/);
  await cat.sees(/We couldn't send a code to/);

  await cat.tap('Send a new code');
  await cat.answer('Code sent');
  await cat.sees(/We sent a 6-digit code/);
  await cat.type('6-digit code', await mailedCode(email));
  await cat.tap('Verify email');
  await cat.answer('Email verified');
});

/** Ann's gig taken by Ben, with Ann in their chat; Cat stands by. */
async function inTheChat() {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', network), spot, emailFor('Ann'));
  const ben = await newcomer(phoneFor('Ben'), spot);
  const cat = await newcomer(phoneFor('Cat'), spot);
  for (const helper of [ben, cat]) await setUpPayouts(helper);
  const id = await paidGig(ann, 'Rake the leaves');
  await ben.call('post', `/orders/${id}/accept`);
  await openAnnsChat(ann, 'Ben');
  const stored = (words: string) =>
    database('SELECT id FROM chat_messages WHERE "orderId" = $1 AND message = $2', [id, words]).length;
  const catTakesOver = async () => {
    await ben.call('post', `/orders/${id}/cancel`);
    await cat.call('post', `/orders/${id}/accept`);
  };
  return { ann, ben, cat, id, stored, catTakesOver };
}

async function openAnnsChat(ann: Phone, other: string) {
  await ann.goHome();
  await openMyGig(ann, 'Rake the leaves', 'Posted');
  await ann.tap(`Chat with ${other}`);
  await ann.until(() => field(ann) !== undefined, 'the chat');
}

async function toldNotSent(phone: Phone) {
  const dialog = () => phone.device.dialogs.find((each) => each.title === 'Message not sent');
  for (let i = 0; i < 150 && !dialog(); i++) await phone.rest();
  return dialog()?.message;
}

test('a message still queued when the helper changes does not reach the new one', async () => {
  const { ann, stored, catTakesOver } = await inTheChat();
  network.cut();
  await chat(ann, 'Ben, the gate code is 1234');
  await catTakesOver();
  network.restore();

  expect(await toldNotSent(ann)).toContain('Ben, the gate code is 1234');
  expect(stored('Ben, the gate code is 1234')).toBe(0);
  ann.putAway();
  await ann.until(() => field(ann) === '', 'an empty field for Cat');
});

test('the app missed that another helper took over: the message is refused, then the chat is theirs', async () => {
  const { ann, stored, catTakesOver } = await inTheChat();
  await chatIsLive(ann);
  network.swallows = 'down';
  await catTakesOver();
  await wait(500);
  network.swallows = null;
  await chat(ann, 'Ben, ring twice');

  expect(await toldNotSent(ann)).toContain('no longer in this gig');
  expect(stored('Ben, ring twice')).toBe(0);
  ann.putAway();
  await ann.until(() => field(ann) === '', 'an empty field for Cat');
  await chat(ann, 'Hello Cat');
  await ann.until(() => stored('Hello Cat') === 1, 'the message to Cat');
});

/** As after a password changed elsewhere: the next request is refused. */
async function loginExpires(phone: Phone, email: string) {
  await phone.goHome();
  database(`UPDATE users SET "sessionsValidFrom" = now() + interval '2 seconds' WHERE email = $1`, [email]);
  await wait(3_000);
  await findsOut(phone);
}

async function findsOut(phone: Phone) {
  // On a slow machine the app may have asked for something, and found out, by itself
  await phone.tap('My gigs').catch((error) => {
    if (!phone.lines().includes('New to PinGig?')) throw error;
  });
  await phone.answer('Please log in again');
  phone.putAway();
  await phone.sees('New to PinGig?');
}

test('half-written words are there again when the same person logs back in', async () => {
  const { ann } = await inTheChat();
  const email = (await ann.call('get', '/users/me')).user.email;
  await ann.type('Type a message', 'The rake is in the');
  await loginExpires(ann, email);
  await logIn(ann, email);
  await openAnnsChat(ann, 'Ben');
  expect(field(ann)).toBe('The rake is in the');

  // Logging out themselves is another matter
  await ann.goHome();
  await logOut(ann);
  await logIn(ann, email);
  await openAnnsChat(ann, 'Ben');
  expect(field(ann)).toBe('');
});

test('someone else logging in discards them', async () => {
  const { ann } = await inTheChat();
  const email = (await ann.call('get', '/users/me')).user.email;
  const visitor = emailFor('Visitor');
  await newcomer(phoneFor('Visitor'), ann.device.location, visitor);
  await ann.type('Type a message', 'Only for Ben');
  await loginExpires(ann, email);
  await logIn(ann, visitor);
  await ann.sees('Gigs near you');
  await logOut(ann);
  await logIn(ann, email);
  await openAnnsChat(ann, 'Ben');
  expect(field(ann)).toBe('');
});

test('a message still being sent when the login expires is there for the same person', async () => {
  const { ann, stored } = await inTheChat();
  const email = (await ann.call('get', '/users/me')).user.email;
  network.cut();
  await chat(ann, 'The rake is in the shed');
  await ann.goHome();
  database(`UPDATE users SET "sessionsValidFrom" = now() WHERE email = $1`, [email]);
  network.restore();
  await findsOut(ann);
  await logIn(ann, email);
  await openAnnsChat(ann, 'Ben');
  await ann.until(() => field(ann) === 'The rake is in the shed', 'the words in the field');
  expect(stored('The rake is in the shed')).toBe(0);
});

test.each(['ios', 'android'] as const)('%s, the phone\'s location switched off: "Share my location" says that', async (os) => {
  const ivy = await newcomer(phoneFor('Ivy', undefined, os), somewhere());
  ivy.device.locationOn = false;
  // An iPhone also reads as not allowed then
  if (os === 'ios') ivy.device.locationAllowed = false;
  await ivy.toggle('Share my location');
  if (os === 'android') await ivy.answer('Turn on device location?', 'No thanks');
  expect((await ivy.answer('Location is off')).message).not.toMatch(/access/);
});
