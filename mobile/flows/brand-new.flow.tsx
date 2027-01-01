/** A brand-new person, from opening the app to a first gig posted and a first one accepted, hesitations included. */
import { database, mailedCode, phoneFor, type Phone } from './support';
import { accept, emailFor, newcomer, openNearbyGig, PASSWORD, somewhere } from './support/people';

async function opened(name: string, os: 'ios' | 'android', location = somewhere()) {
  const phone = phoneFor(name, undefined, os);
  phone.device.location = { ...location };
  await phone.openApp();
  return phone;
}

async function createAccount(phone: Phone, email: string, phoneNumber?: string) {
  await phone.tap('Create account');
  await phone.type('Name', phone.owner);
  await phone.type('Email', email);
  if (phoneNumber) await phone.type('Phone (optional)', phoneNumber);
  await phone.type('Password', PASSWORD);
  await phone.type('Confirm password', PASSWORD);
  await phone.tap('Create account');
}

async function enterCode(phone: Phone, email: string) {
  await phone.type('6-digit code', await mailedCode(email));
  await phone.tap('Verify email');
  await phone.answer('Email verified');
}

const someNumber = () => `555${Math.floor(1e6 + Math.random() * 9e6)}`;
const accounts = (email: string) => database('SELECT id FROM users WHERE email = $1', [email]).length;

test('Android: an email mistyped at sign-up is seen, and they start again with the right one and the same phone number', async () => {
  const ann = await opened('Ann', 'android');
  const typo = emailFor('Ann', 'exmaple.com');
  const right = typo.replace('exmaple', 'example');
  const number = someNumber();
  await createAccount(ann, typo, number);
  await ann.sees(new RegExp(typo));

  await ann.tap('Wrong email address?');
  await ann.answer('Start again?', 'Cancel');
  await ann.sees('Check your email');
  expect(accounts(typo)).toBe(1);

  await ann.tap('Wrong email address?');
  await ann.answer('Start again?', 'Start again');
  // Something is seen to happen until it is done
  const isBusy = () => ann.elements().some(({ props }) => props.accessibilityState?.busy);
  await ann.until(() => isBusy() || ann.reads('Create your account'), 'for a sign that it works');
  expect(isBusy()).toBe(true);
  await ann.sees('Create your account');
  expect(accounts(typo)).toBe(0);
  // The form is already there: no "Create account" to tap first
  await ann.type('Name', 'Ann');
  await ann.type('Email', right);
  await ann.type('Phone (optional)', number);
  await ann.type('Password', PASSWORD);
  await ann.type('Confirm password', PASSWORD);
  await ann.tap('Create account');
  await enterCode(ann, right);
  await ann.sees('Gigs near you');
});

test('iPhone: "later" with a mistyped email, then posting: the address is shown again, with the way out', async () => {
  const ann = await opened('Ann', 'ios');
  const typo = emailFor('Ann', 'exmaple.com');
  await createAccount(ann, typo);
  await ann.tap("I'll do this later");
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'Water my plants');
  await ann.type('Reward in dollars', '10');
  await ann.tap('Continue to payment');
  await ann.answer('Verify your email first', 'Send code');
  await ann.sees(new RegExp(typo));
  await ann.tap('Wrong email address?');
  await ann.answer('Start again?', 'Start again');
  await ann.sees('Create your account');
  expect(accounts(typo)).toBe(0);
});

test('Android: the email already has an account: said so, and they get into that one instead', async () => {
  const email = emailFor('Ann');
  const earlier = await newcomer(phoneFor('Ann'), somewhere(), email);
  await earlier.closeApp();

  const ann = await opened('Ann', 'android');
  await ann.tap('Create account');
  await ann.type('Name', 'Ann');
  await ann.type('Email', email);
  await ann.type('Password', 'Another123pass');
  await ann.type('Confirm password', 'Another123pass');
  await ann.tap('Create account');
  await ann.sees(/^Email already registered/);
  await ann.tap('I already have an account');
  await ann.type('Email or phone', email);
  await ann.type('Password', PASSWORD);
  await ann.tap('Log in');
  await ann.sees('Gigs near you');
});

test('Android and iPhone: nothing near, so they post the first gig; a newcomer next door accepts it as their first', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', undefined, 'android'), spot);
  await ann.sees(/No gigs within/);
  await ann.tap(/^Search within/);
  await ann.sees(/Post the first one/);
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'Carry a sofa up');
  // Too little: refused with the minimum named, and what they typed stays
  await ann.type('Reward in dollars', '1');
  ann.device.card = 'pay';
  await ann.tap('Continue to payment');
  await ann.answer('Could not post your gig');
  await ann.type('Reward in dollars', '20');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');

  const ben = await newcomer(phoneFor('Ben', undefined, 'ios'), spot);
  await openNearbyGig(ben, 'Carry a sofa up');
  // The fee is said before they accept, not after
  await ben.sees(/The helper receives \$\d+\.\d\d after PinGig's \d+% fee\./);
  await accept(ben);
});

test('Android: after starting again, back does not lead into the deleted account', async () => {
  const ann = await opened('Ann', 'android');
  const typo = emailFor('Ann', 'exmaple.com');
  await createAccount(ann, typo);
  await ann.tap('Wrong email address?');
  await ann.answer('Start again?', 'Start again');
  await ann.sees('Create your account');
  await ann.back();
  await ann.sees('New to PinGig?');
  // Opened again, nobody is logged in
  await ann.closeApp();
  await ann.openApp();
  await ann.sees('New to PinGig?');
});
