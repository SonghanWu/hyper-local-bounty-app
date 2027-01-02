/** Found by alert-days: what the server knows of where someone is, after changes made without signal. */
import { database, Network, phoneFor, type Phone } from './support';
import { emailFor, logIn, logOut, newcomer, somewhere } from './support/people';

const nets: Network[] = [];
afterEach(() => nets.splice(0).forEach((net) => net.stop()));

async function ann() {
  const net = await Network.start();
  nets.push(net);
  const phone = phoneFor('Ann', net);
  phone.device.pushToken = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
  const email = emailFor('Ann');
  await newcomer(phone, somewhere(), email);
  const isKnown = () => database('SELECT "lastLatitude" AS at FROM users WHERE email = $1', [email])[0].at !== null;
  const isHeard = () => database('SELECT 1 FROM users WHERE "expoPushToken" = $1', [phone.device.pushToken]).length > 0;
  await phone.until(() => isKnown() && isHeard(), 'for the server to know this phone and where it is');
  return { phone, net, email, isKnown };
}

/** The app opened again after a look at Settings. */
async function inSettings(phone: Phone, change: () => void) {
  await phone.goTo('background');
  change();
  await phone.goTo('active');
}

const moment = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('location refused in Settings without signal: the server forgets where they were, and is not told again', async () => {
  const { phone, net, isKnown } = await ann();
  net.cut();
  await inSettings(phone, () => {
    phone.device.locationAllowed = false;
    phone.device.watchers.clear();
  });
  await phone.sees(/PinGig can't see where you are/);
  net.restore();
  await phone.until(() => !isKnown(), 'for the server to forget where Ann was');
  await moment(1500);
  expect(isKnown()).toBe(false);
});

test('logged out without signal, back with it: the late log out does not take away where they are now', async () => {
  const { phone, net, email, isKnown } = await ann();
  net.cut();
  await phone.tap('Profile');
  await phone.answer("Couldn't load your profile");
  await logOut(phone);
  // Or the phone is theirs again as soon as they log in, and nothing has to be forgotten
  await inSettings(phone, () => void (phone.device.notificationsAllowed = false));
  net.restore();
  await logIn(phone, email);
  await phone.sees('Gigs near you');
  // The app tries to finish the log out again within half a minute
  const isForgotten = () => database('SELECT "expoPushToken" AS push FROM users WHERE email = $1', [email])[0].push === null;
  for (const end = Date.now() + 40_000; !isForgotten() && Date.now() < end; ) await phone.rest();
  expect(isForgotten()).toBe(true);
  await phone.until(isKnown, 'for the server to know where Ann is');
  await moment(1000);
  expect(isKnown()).toBe(true);
});
