/** The wallet with a bad connection, and a phone passed to someone else. */
import { Network, phoneFor, pushedTo, ServerTrouble } from './support';
import {
  accept,
  chat,
  emailFor,
  logIn,
  newcomer,
  openNearbyGig,
  postGig,
  somewhere,
} from './support/people';
import { setUpPayouts } from './support/seed';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let network: Network;
let server: ServerTrouble;
beforeEach(async () => {
  network = await Network.start();
  server = await ServerTrouble.start();
});
afterEach(() => {
  network.stop();
  server.stop();
});

test('the payout check fails once: the wallet does not claim payouts were never set up', async () => {
  const ben = await newcomer(phoneFor('Ben', server));
  await setUpPayouts(ben);
  server.on(/connect\/status/, { status: 502 });
  await ben.tap('Wallet');
  for (let i = 0; i < 10; i++) await ben.rest();
  expect(server.hits).toBe(1);
  expect(ben.reads('Not set up yet')).toBe(false);
});

test('payout setup tried offline, then left unfinished', async () => {
  const ben = await newcomer(phoneFor('Ben', network));
  await ben.tap('Wallet');
  await ben.sees('Not set up yet');

  network.cut();
  await ben.tap('Set up payouts');
  const told = await ben.answer('Could not open payout setup');
  expect(told.message).not.toMatch(/Network Error|status code/);
  expect(ben.device.openedLinks).toHaveLength(0);

  network.restore();
  await ben.tap('Set up payouts');
  for (let i = 0; i < 50 && !ben.device.openedLinks.length; i++) await ben.rest();
  await ben.leaveAndReturn();
  await ben.sees('Setup not finished');

  // And goes back to it later
  ben.device.openedLinks.length = 0;
  await ben.tap('Set up payouts');
  for (let i = 0; i < 50 && !ben.device.openedLinks.length; i++) await ben.rest();
  expect(ben.device.openedLinks[0]).toMatch(/^https:\/\/connect\.stripe\.com\//);
});

const pushAddress = () => `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;

/** Ann, signed in on a phone that gets notifications, and able to lose its connection. */
async function annWithPush(location = somewhere()) {
  const phone = phoneFor('Ann', network);
  phone.device.pushToken = pushAddress();
  await newcomer(phone, location);
  for (let i = 0; i < 30 && !pushedTo(phone.device.pushToken).length; i++) await sleep(100);
  expect(pushedTo(phone.device.pushToken)).toEqual(['Ann']);
  return phone;
}

async function logOutOffline(phone: Awaited<ReturnType<typeof annWithPush>>) {
  network.cut();
  await sleep(1000);
  await phone.tap('Profile');
  await phone.answer("Couldn't load your profile");
  await phone.tap('Log out');
  await phone.answer('Log out?', 'Log out');
  await phone.sees('New to PinGig?');
  network.restore();
}

test('logged out without a connection: the phone stops getting their notifications', async () => {
  const phone = await annWithPush();
  await logOutOffline(phone);
  // Every chance to tell the server: time online, and another start
  await sleep(3000);
  await phone.closeApp();
  await phone.openApp();
  await phone.sees('New to PinGig?');
  await sleep(3000);
  expect(pushedTo(phone.device.pushToken!)).toEqual([]);
});

test('logged out offline, then someone else logs in: nothing of the first person is left', async () => {
  const location = somewhere();
  const ben = await newcomer(phoneFor('Ben'), location);
  const beaEmail = emailFor('Bea');
  const bea = await newcomer(phoneFor('Bea'), location, beaEmail);
  await bea.closeApp();

  const phone = await annWithPush(location);
  await setUpPayouts(phone);
  await postGig(ben, 'Secret errand');
  await openNearbyGig(phone, 'Secret errand');
  await accept(phone);
  await phone.tap('Chat with Ben');
  await chat(phone, 'My door code is 4321');
  await phone.sees('My door code is 4321');
  await phone.goBack();
  await phone.goBack();
  await logOutOffline(phone);

  await logIn(phone, beaEmail);
  await phone.sees('Gigs near you');
  await phone.tap('My gigs');
  await phone.sees('Posted (0)');
  await phone.sees('Helping (0)');
  await phone.tap('Wallet');
  await phone.sees('No payments yet');
  await phone.sees('Not set up yet');
  for (let i = 0; i < 30 && pushedTo(phone.device.pushToken!).join() !== 'Bea'; i++) await sleep(100);
  expect(pushedTo(phone.device.pushToken!)).toEqual(['Bea']);

  // News for the first person does not reach this phone's screen
  const [gig] = await ben.myGigs();
  await ben.call('post', `/orders/${gig.id}/cancel`);
  await sleep(1500);
  expect(phone.device.dialogs).toEqual([]);
  expect(phone.lines().join()).not.toMatch(/Secret errand|4321/);
});
