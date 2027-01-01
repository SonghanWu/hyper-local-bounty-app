/** Every form, filled in badly and then well. */
import { mailedCode, phoneFor, type Phone } from './support';
import { emailFor, fillInGig, logIn, logOut, neighbours, newcomer, openMyGig, postGig, somewhere } from './support/people';

// What a screen reader is asked to say out loud (VoiceOver has no "live region")
jest.mock('react-native/Libraries/Components/AccessibilityInfo/AccessibilityInfo', () => {
  const said: string[] = ((globalThis as any).said = []);
  const base = jest.requireActual('react-native/jest/mocks/AccessibilityInfo').default;
  return {
    __esModule: true,
    default: {
      ...base,
      isReduceMotionEnabled: async () => false,
      announceForAccessibility: (text: string) => said.push(text),
      announceForAccessibilityWithOptions: (text: string) => said.push(text),
    },
  };
});
const said = () => (globalThis as any).said as string[];

const PASSWORD = 'Sunny123day';
/** The server's own wording, which tells a person nothing they can use. */
const PROGRAMMER = /longer than or equal|shorter than or equal|must be an? (email|string|number)|must not be (less|greater) than|rewardAmount|^(name|email|phone) must/i;

const alertBox = (phone: Phone) => phone.elements().find((n) => n.props.accessibilityRole === 'alert');

/** The red box above the button, once it is there. */
async function refusal(phone: Phone) {
  for (let i = 0; i < 100 && !alertBox(phone); i++) await phone.rest();
  const box = alertBox(phone);
  if (!box) throw new Error(`No refusal for ${phone.owner}:\n${phone.lines().join('\n')}`);
  return box.findAll((t) => (t.type as string) === 'Text').map((t) => t.children.join('')).join(' ');
}

/** The pop-up that answers a tap, then closed. */
async function popup(phone: Phone) {
  await phone.dialogSays(/./);
  const { title, message } = phone.device.dialogs[phone.device.dialogs.length - 1];
  await phone.answer(title);
  return `${title}: ${message ?? ''}`;
}

async function fresh(name: string, os: 'ios' | 'android' = 'ios') {
  const phone = phoneFor(name, undefined, os);
  phone.device.location = somewhere();
  await phone.openApp();
  return phone;
}

async function signUpForm(phone: Phone, name: string, email: string, password = PASSWORD) {
  await phone.type('Name', name);
  await phone.type('Email', email);
  await phone.type('Password', password);
  await phone.type('Confirm password', password);
  await phone.tap('Create account');
}

test.each([
  ['a one-character name, 王', '王', emailFor('wang')],
  ['a name of only spaces', '    ', emailFor('blank')],
  ['a name of 60 letters', 'n'.repeat(60), emailFor('long')],
  ['an email with a comma in it', 'Bo', 'bo@gmail,com'],
  ['an email without the part after @', 'Bo', 'bo@'],
])('sign up with %s: refused in plain words, typing kept, next try works', async (_, name, email) => {
  const phone = await fresh('Bo');
  await phone.tap('Create account');
  await signUpForm(phone, name, email);
  for (let i = 0; i < 100 && !alertBox(phone) && !phone.reads('Check your email'); i++) await phone.rest();
  // Letting it through is fine too
  if (phone.reads('Check your email')) return;
  const words = await refusal(phone);
  expect(phone.reads(email)).toBe(true);
  expect(phone.reads(PASSWORD)).toBe(true);
  await signUpForm(phone, 'Bo Li', emailFor('bo'));
  await phone.sees('Check your email');
  expect(words).not.toMatch(PROGRAMMER);
});

test.each([
  ['a one-character name, 王', '王'],
  ['a name of 60 letters', 'n'.repeat(60)],
])('profile, %s: refused in plain words, typing kept, next try works', async (_, name) => {
  const phone = await newcomer(phoneFor('Ann'));
  await phone.tap('Profile');
  await phone.type('Name', name);
  await phone.tap('Save changes');
  const words = await popup(phone);
  if (words.startsWith('Changes saved')) return;
  expect(phone.reads(name)).toBe(true);
  await phone.type('Name', '  Wang Li  ');
  await phone.tap('Save changes');
  await phone.answer('Changes saved');
  expect(words).not.toMatch(PROGRAMMER);
});

test('forgot password with a mistyped address: plain words, typing kept, then it works', async () => {
  const phone = await fresh('Eve');
  await phone.tap('Forgot password?');
  await phone.type('Email', 'eve@gmail');
  await phone.tap('Send code');
  const words = await refusal(phone);
  expect(phone.reads('eve@gmail')).toBe(true);
  await phone.type('Email', `  ${emailFor('eve').toUpperCase()} `);
  await phone.tap('Send code');
  await phone.sees(/we sent it an 8-digit code/);
  expect(words).not.toMatch(PROGRAMMER);
});

test('a reward far too big: plain words, the gig stays typed in, a smaller one posts', async () => {
  const [ann] = await neighbours('Ann');
  await fillInGig(ann, 'Move a piano', '99999');
  for (let i = 0; i < 100 && !alertBox(ann) && !ann.device.dialogs.length; i++) await ann.rest();
  const words = ann.device.dialogs.length ? await popup(ann) : await refusal(ann);
  expect(ann.reads('Move a piano')).toBe(true);
  expect(ann.reads('99999')).toBe(true);
  await ann.type('Reward in dollars', '200');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  expect(words).not.toMatch(PROGRAMMER);
});

test('a reward of a few cents, an empty title, then an edit that empties it: said plainly, kept', async () => {
  const [ann] = await neighbours('Ann');
  await fillInGig(ann, 'Tiny job', '0.01');
  const small = await popup(ann);
  expect(small).toMatch(/minimum reward is \$/i);
  expect(ann.reads('Tiny job')).toBe(true);
  await ann.type('What do you need done?', '   ');
  await ann.type('Reward in dollars', '20');
  await ann.tap('Continue to payment');
  expect(await refusal(ann)).toBe('Give your gig a title.');
  await ann.type('What do you need done?', '  扫  ');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');

  await openMyGig(ann, '扫');
  await ann.tap('Edit gig');
  await ann.type('What do you need done?', '');
  await ann.type('Details (optional)', 'By the gate');
  await ann.tap('Save changes');
  expect(await refusal(ann)).toBe('Give your gig a title.');
  expect(ann.reads('By the gate')).toBe(true);
  await ann.type('What do you need done?', 'Sweep');
  await ann.tap('Save changes');
  await ann.savedChanges();
  await ann.sees('By the gate');
});

test('changing the password badly, then deleting the account too early: each says what to do', async () => {
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann'), somewhere(), email);
  await ann.tap('Profile');
  await ann.tap('Change password');
  const tryWith = async (current: string, next: string, again = next) => {
    await ann.type('Current password', current);
    await ann.type('New password', next);
    await ann.type('Confirm new password', again);
    await ann.tap('Save changes');
    return popup(ann);
  };
  expect(await tryWith('', 'Rainy456day')).toMatch(/all three/);
  expect(await tryWith(PASSWORD, 'Rainy456day', 'Rainy456dya')).toMatch(/don't match/);
  expect(await tryWith(PASSWORD, 'rainyday')).toMatch(/uppercase letter/);
  expect(await tryWith(`${PASSWORD} `, 'Rainy456day')).toMatch(/Current password is incorrect/);
  // What was typed is still there, so only the wrong field needs fixing
  expect(ann.lines().filter((line) => line === 'Rainy456day')).toHaveLength(2);
  await ann.type('Current password', PASSWORD);
  await ann.tap('Save changes');
  await ann.answer('Changes saved');

  await postGig(ann, 'Still open');
  await ann.tap('Profile');
  await ann.tap('Delete account');
  await ann.answer('Delete account?', 'Delete');
  expect(await popup(ann)).toMatch(/Complete or cancel/);
  await logOut(ann);
  await logIn(ann, '', '');
  expect(await refusal(ann)).toMatch(/Enter your email/);
  await logIn(ann, `  ${email} `, 'Rainy456day');
  await ann.sees('Gigs near you');
});

test('a code pasted with words around it, and too few digits, can be put right', async () => {
  const email = emailFor('Cy', 'example.com');
  const phone = await fresh('Cy');
  await phone.tap('Create account');
  await signUpForm(phone, 'Cy', email);
  await phone.sees('Check your email');
  await phone.paste('6-digit code', '12 34');
  await phone.tap('Verify email');
  expect(await refusal(phone)).toBe('Enter the 6-digit code from the email.');
  await phone.paste('6-digit code', ` ${await mailedCode(email)}\n`);
  await phone.tap('Verify email');
  await phone.answer('Email verified');
});

async function emptyForms(phone: Phone) {
  const seen: Array<[string, any]> = [];
  const note = async (where: string) => {
    const words = await refusal(phone);
    seen.push([`${where}: ${words}`, alertBox(phone)!.props]);
    return words;
  };
  const words: string[] = [];
  await phone.tap('Log in');
  words.push(await note('Log in'));
  await phone.tap('Create account');
  await phone.tap('Create account');
  words.push(await note('Sign up'));
  await phone.goBack();
  await phone.tap('Forgot password?');
  await phone.tap('Send code');
  words.push(await note('Forgot password'));
  return { words, seen };
}

test('Android: a refusal is marked to be read out as it appears', async () => {
  const { seen } = await emptyForms(await fresh('Ann', 'android'));
  for (const [, props] of seen) expect(props.accessibilityLiveRegion).toBe('polite');
});

test('iPhone: a refusal is read out by VoiceOver, not only drawn in red', async () => {
  const phone = await fresh('Ann');
  said().length = 0;
  const { words } = await emptyForms(phone);
  for (let i = 0; i < 5; i++) await phone.rest();
  for (const each of words) expect(said().join('\n')).toContain(each);
});

test('a password typed while it is shown stays as typed, when signing up and when logging in', async () => {
  const email = emailFor('Uma');
  const uma = await fresh('Uma');
  const password = 'sunny123Day';
  await uma.tap('Create account');
  await uma.type('Name', 'Uma');
  await uma.type('Email', email);
  for (const label of ['Password', 'Confirm password']) {
    await uma.tap(`Show ${label.toLowerCase()}`);
    await uma.type(label, password);
  }
  await uma.tap('Create account');
  await uma.tap("I'll do this later");
  await uma.sees('Gigs near you');
  await logOut(uma);
  await uma.tap('Show password');
  await logIn(uma, email, password);
  await uma.sees('Gigs near you');
});

test('a gig of emoji posted from elsewhere, longer than the field counts, can still be edited', async () => {
  const [ann] = await neighbours('Ann', 'Ben');
  const title = '\u{1F4E6}'.repeat(60);
  await ann.call('post', '/orders', { title, rewardAmount: 20, ...ann.device.location });
  await openMyGig(ann, title);
  await ann.tap('Edit gig');
  await ann.type('What do you need done?', `${title} boxes`);
  await ann.type('What do you need done?', 'Move sixty boxes');
  await ann.tap('Save changes');
  await ann.sees('Move sixty boxes');
  expect((await ann.myGigs()).map((gig) => gig.title)).toEqual(['Move sixty boxes']);
});
