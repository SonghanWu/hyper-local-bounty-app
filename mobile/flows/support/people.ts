import { mailedCode, phoneFor, stripeEvent, type Phone } from '.';

const PASSWORD = 'Sunny123day';

/** A spot of its own for each test, so nobody sees another test's gigs. */
export function somewhere() {
  return { latitude: 25 + Math.random() * 20, longitude: -120 + Math.random() * 40 };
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

/** People standing at the same spot, signed up and looking at the gigs near them. */
export async function neighbours<const Names extends string[]>(...names: Names) {
  const location = somewhere();
  const phones: Phone[] = [];
  for (const name of names) {
    const phone = phoneFor(name);
    phone.device.location = { ...location };
    await phone.openApp();
    await signUp(phone, emailFor(name));
    await phone.sees('Gigs near you');
    phones.push(phone);
  }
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
  const link = phone.device.openedLinks[phone.device.openedLinks.length - 1];
  if (!link?.startsWith('https://connect.stripe.com/')) throw new Error(`Opened ${link}`);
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
