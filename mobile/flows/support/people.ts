import { database, mailedCode, phoneFor, stripeEvent, type Phone } from '.';

export const PASSWORD = 'Sunny123day';

type Spot = { latitude: number; longitude: number };
/** Where people who haven't taken a gig see it. */
export const publicSpot: (exact: Spot) => Spot = require('../../../backend/dist/orders/public-spot').publicSpot;

const taken: Spot[] = [];

/**
 * A spot of its own for each test, so nobody sees another test's gigs. Gigs
 * posted right there look to others as if they are exactly there. A quarter
 * of a degree is some 20 km, twice the widest search.
 */
export function somewhere(): Spot {
  const gigs = database('SELECT DISTINCT latitude::float, longitude::float FROM orders WHERE latitude BETWEEN 24 AND 46');
  for (let tries = 1; ; tries++) {
    const spot = publicSpot({ latitude: 25 + Math.random() * 20, longitude: -120 + Math.random() * 40 });
    const isNear = (other: Spot) =>
      Math.abs(other.latitude - spot.latitude) < 0.25 && Math.abs(other.longitude - spot.longitude) < 0.25;
    // A database kept from many runs may have no room left
    if (tries < 1000 && [...gigs, ...taken].some((other) => isNear(other as Spot))) continue;
    taken.push(spot);
    return spot;
  }
}

export const emailFor = (name: string, domain = 'test.com') =>
  `${name.toLowerCase()}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}@${domain}`;

/** Sign up by hand. Test.com addresses are verified for us; others need the mailed code. */
export async function signUp(phone: Phone, email: string) {
  await phone.tap('Create account');
  await phone.type('Name', phone.owner);
  await phone.type('Email', email);
  await phone.type('Password', PASSWORD);
  await phone.type('Confirm password', PASSWORD);
  await phone.tap('Create account');
  await phone.sees('Check your email');
  if (email.endsWith('@test.com')) return phone.tap("I'll do this later");
  await phone.type('6-digit code', await mailedCode(email));
  await phone.tap('Verify email');
  await phone.answer('Email verified');
}

export async function logIn(phone: Phone, email: string, password = PASSWORD) {
  await phone.type('Email or phone', email);
  await phone.type('Password', password);
  await phone.tap('Log in');
}

export async function logOut(phone: Phone) {
  await phone.tap('Profile');
  await phone.tap('Log out');
  await phone.answer('Log out?', 'Log out');
  await phone.sees('New to PinGig?');
}

/** Someone with a new account, looking at the gigs near them. */
export async function newcomer(phone: Phone, location = somewhere(), email = emailFor(phone.owner)) {
  phone.device.location = { ...location };
  await phone.openApp();
  await signUp(phone, email);
  await phone.sees('Gigs near you');
  return phone;
}

/** People standing at the same spot, signed up and looking at the gigs near them. */
export async function neighbours<const Names extends string[]>(...names: Names) {
  const location = somewhere();
  const phones: Phone[] = [];
  for (const name of names) phones.push(await newcomer(phoneFor(name), location));
  return phones as { [K in keyof Names]: Phone };
}

/** Fill in the form and pay (or not, depending on phone.device.card). */
export async function fillInGig(phone: Phone, title: string, reward = '20') {
  await phone.tap('Nearby');
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', title);
  await phone.type('Details (optional)', `Please help with: ${title}`);
  await phone.type('Reward in dollars', reward);
  await phone.tap('Continue to payment');
}

export async function postGig(phone: Phone, title: string, reward = '20') {
  phone.device.card = 'pay';
  await fillInGig(phone, title, reward);
  await phone.answer('Gig posted');
}

/** Look at the list again until the gig is there, then open it. */
export async function openNearbyGig(phone: Phone, title: string) {
  await phone.tap('Nearby');
  for (let i = 0; i < 20 && !phone.reads(title); i++) await phone.pullToRefresh();
  await phone.tap(title);
  await phone.sees('Requester');
}

export async function openMyGig(phone: Phone, title: string, tab: 'Posted' | 'Helping' = 'Posted') {
  await phone.tap('My gigs');
  await phone.tap(new RegExp(`^${tab} \\(`));
  await phone.tap(title);
  await phone.sees('Requester');
}

/** Go through Stripe's page for bank details, which opens outside the app. */
export async function finishPayoutSetup(phone: Phone) {
  // The app asks the server for the address first
  const newest = () => phone.device.openedLinks[phone.device.openedLinks.length - 1];
  const isStripe = () => newest()?.startsWith('https://connect.stripe.com/');
  for (let i = 0; i < 100 && !isStripe(); i++) await phone.rest();
  if (!isStripe()) throw new Error(`Opened ${newest()}`);
  const link = newest();
  await stripeEvent('account.updated', { id: link.split('/').pop(), payouts_enabled: true });
}

/** From the open gig: accept it, adding bank details first if that's still needed. */
export async function accept(phone: Phone) {
  await phone.tap(/^Accept for \$/);
  await phone.answer('Accept this gig?', 'Accept');
  if (await phone.dialogSays('Set up payouts first')) {
    await phone.answer('Set up payouts first', 'Set up payouts');
    await finishPayoutSetup(phone);
    return accept(phone);
  }
  await phone.answer('Gig accepted');
  await phone.sees('In progress');
}

export async function chat(phone: Phone, message: string) {
  await phone.type('Type a message', message);
  await phone.tap('send');
}

/**
 * The field of an open chat is there before the live connection is, and only then can
 * a message leave the phone. Say another word if they have said this one before.
 */
export async function chatIsLive(phone: Phone, word = 'Hello') {
  await chat(phone, word);
  const isMine = (label?: string) => !!label?.startsWith(`You: ${word}`);
  await phone.until(
    () => phone.elements().some(({ props }) => isMine(props.accessibilityLabel)) && !phone.reads('Sending…'),
    'the chat to be live',
  );
}

/** One gig from posting to payment, with both people using their own phone. */
export async function doOneGig(requester: Phone, helper: Phone, title: string) {
  await postGig(requester, title);
  await openNearbyGig(helper, title);
  await openMyGig(requester, title);
  await accept(helper);

  // The requester is still looking at the gig and is told right away
  await requester.answer('Gig updated');
  await requester.sees(`Chat with ${helper.owner}`);

  await requester.tap(`Chat with ${helper.owner}`);
  await helper.tap(`Chat with ${requester.owner}`);
  await chat(requester, `Where are you, ${helper.owner}?`);
  await helper.sees(`Where are you, ${helper.owner}?`);
  await chat(helper, 'Two minutes away');
  await requester.sees('Two minutes away');
  await requester.goBack();
  await helper.goBack();

  await helper.tap('Mark as done');
  await helper.answer('Work finished?', 'Mark as done');
  await helper.sees('Waiting for confirmation');
  await requester.answer('Gig updated');
  await requester.sees('Is the work done?');
  await requester.tap("Confirm it's done");
  await requester.answer('Is the work done?', 'Complete');
  await requester.answer('Gig completed');
  await requester.sees('Completed');
  await helper.answer('Gig updated');
  await helper.sees('Completed');
  for (const phone of [requester, helper]) {
    for (const gone of ['Mark as done', "Confirm it's done", 'Cancel gig', 'Edit gig']) {
      expect(phone.hasButton(gone)).toBe(false);
    }
  }
  await requester.goBack();
  await helper.goBack();

  await requester.tap('Wallet');
  await requester.sees(`Paid: ${title}`);
  await helper.tap('Wallet');
  await helper.sees(`Earned: ${title}`);
  await helper.sees('+$17.00');
}
