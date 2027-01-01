/** Answers that arrive after the person has gone on, and things a screen reader or a finger has to find. */
import { AccessibilityInfo } from 'react-native';
import { mailedCode, phoneFor, ServerTrouble, type Phone } from './support';
import { accept, emailFor, newcomer, openMyGig, openNearbyGig, PASSWORD, postGig, somewhere } from './support/people';
import { PIN } from './support/pin';

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

/** The next answer on this route is a failure, kept back until it is let go. */
function failLater(route: RegExp) {
  let fail!: () => void;
  server.on(route, { status: 502, afterDoingIt: true, until: new Promise<void>((resolve) => (fail = resolve)) });
  return () => fail();
}

async function asked(phone: Phone, tap: () => Promise<unknown>) {
  const before = server.hits;
  await tap();
  await phone.until(() => server.hits > before, 'for the server to be asked');
}

/** Signed up with an address still to be verified, the code left for later. */
async function unverified(name: string, spot: { latitude: number; longitude: number }) {
  const phone = phoneFor(name, server);
  phone.device.location = { ...spot };
  await phone.openApp();
  await phone.tap('Create account');
  await phone.type('Name', name);
  await phone.type('Email', emailFor(name, 'example.com'));
  await phone.type('Password', PASSWORD);
  await phone.type('Confirm password', PASSWORD);
  await phone.tap('Create account');
  await phone.sees('Check your email');
  await phone.tap("I'll do this later");
  await phone.sees('Gigs near you');
  return phone;
}

/** Ann posted a gig and Bo took it; Ann is on its page. */
async function annWithHelper(title: string) {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', server), spot);
  const bo = await newcomer(phoneFor('Bo', server), spot);
  await postGig(ann, title);
  await openNearbyGig(bo, title);
  await accept(bo);
  await openMyGig(ann, title);
  return ann;
}

test('the question before paying names the gig, as a tapped notification changes the page behind it', async () => {
  const ann = await annWithHelper('Trim a tree');
  await ann.goHome();
  await postGig(ann, 'Walk the cat');
  await openMyGig(ann, 'Trim a tree');
  const other = (await ann.myGigs()).find((gig) => gig.title === 'Walk the cat')!;
  await ann.tap("Confirm it's done");
  ann.device.tapNotification({ type: 'ORDER_UPDATE', orderId: other.id });
  await ann.sees('Cancel gig');
  const question = await ann.answer('Is the work done?', 'Complete');
  expect(question.message).toBe('This releases the reward for "Trim a tree" to Bo.');
  await ann.answer('Gig completed');
  const now = Object.fromEntries((await ann.myGigs()).map((gig) => [gig.title, gig.status]));
  expect(now).toEqual({ 'Trim a tree': 'COMPLETED', 'Walk the cat': 'PENDING' });
});

test('a report or a block that fails after they have gone on says who it was about', async () => {
  const ann = await annWithHelper('Trim a tree');
  let fail = failLater(/\/reports$/);
  await ann.tap('Report or block');
  await ann.answer('Options', 'Report');
  // Android shows two reasons at a time
  if (ann.device.os === 'android') {
    await ann.answer('Why are you reporting this?', 'More…');
    await ann.answer('Why are you reporting this?', 'More…');
  }
  await asked(ann, () => ann.answer('Why are you reporting this?', 'Spam'));
  await ann.goHome();
  fail();
  expect((await ann.answer('Could not send report')).message).toContain('Bo');

  await openMyGig(ann, 'Trim a tree');
  fail = failLater(/\/block$/);
  await ann.tap('Report or block');
  await ann.answer('Options', 'Block user');
  await asked(ann, () => ann.answer('Block Bo?', 'Block'));
  await ann.goHome();
  fail();
  expect((await ann.answer('Could not block')).message).toContain('Bo');
});

test('an unblock that fails after they have gone on says who it was about', async () => {
  const ann = await annWithHelper('Sweep a path');
  await ann.tap('Report or block');
  await ann.answer('Options', 'Block user');
  await ann.answer('Block Bo?', 'Block');
  await ann.answer('Blocked');
  await ann.goHome();
  await ann.tap('Profile');
  const fail = failLater(/\/block$/);
  await ann.tap('Unblock Bo');
  await asked(ann, () => ann.answer('Unblock Bo?', 'Unblock'));
  await ann.tap('Wallet');
  fail();
  expect((await ann.answer('Could not unblock')).message).toContain('Bo');
});

for (const [prompt, verified] of [
  ['Set up payouts first', true],
  ['Verify your email first', false],
] as const) {
  test(`"${prompt}" arriving over another gig says which gig it is about and leads back to it`, async () => {
    const spot = somewhere();
    const ann = await newcomer(phoneFor('Ann', server), spot);
    const bo = verified ? await newcomer(phoneFor('Bo', server), spot) : await unverified('Bo', spot);
    await postGig(ann, 'Mow the lawn');
    await postGig(ann, 'Paint the fence');
    await openNearbyGig(bo, 'Mow the lawn');
    let release!: () => void;
    release = server.hold(/\/accept$/);
    await asked(bo, async () => {
      await bo.tap(/^Accept for \$/);
      await bo.answer('Accept this gig?', 'Accept');
    });
    await bo.goBack();
    await openNearbyGig(bo, 'Paint the fence');
    release();
    await bo.until(() => bo.device.dialogs.length > 0, 'for the refusal');
    expect(bo.device.dialogs[0].message).toContain('Mow the lawn');
    await bo.answer(prompt, 'Open gig');
    await bo.sees('Mow the lawn');
    await bo.doesNotSee('Paint the fence');
  });
}

async function changingForgottenPassword(code: string) {
  const ann = await newcomer(phoneFor('Ann', server));
  const { user } = await ann.call('get', '/users/me');
  await ann.tap('Profile');
  await ann.tap('Log out');
  await ann.answer('Log out?', 'Log out');
  await ann.tap('Forgot password?');
  await ann.type('Email', user.email);
  await ann.tap('Send code');
  await ann.sees('Reset your password');
  await ann.type('8-digit code', code);
  await ann.type('New password', 'Rainy456day');
  return ann;
}

test('"Change password" failing after they went back is not taken to have worked', async () => {
  const ann = await changingForgottenPassword('00000000');
  const release = server.hold(/reset-password$/);
  await asked(ann, () => ann.tap('Change password'));
  await ann.goBack();
  release();
  await ann.answer('Password not changed');
});

test('"Change password" working after they went back is still said', async () => {
  // Only real addresses are mailed a code
  const ann = await unverified('Ann', somewhere());
  const { user } = await ann.call('get', '/users/me');
  await ann.tap('Profile');
  await ann.tap('Log out');
  await ann.answer('Log out?', 'Log out');
  await ann.tap('Forgot password?');
  await ann.type('Email', user.email);
  await ann.tap('Send code');
  await ann.sees('Reset your password');
  await ann.type('8-digit code', await mailedCode(user.email, 8));
  await ann.type('New password', 'Rainy456day');
  const release = server.hold(/reset-password$/);
  await asked(ann, () => ann.tap('Change password'));
  await ann.goBack();
  release();
  await ann.answer('Password changed');
});

test('a map pin has a name for a screen reader', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', server), spot);
  const bo = await newcomer(phoneFor('Bo', server), spot);
  await postGig(ann, 'Water the plants');
  await bo.tap('Map');
  await bo.until(() => bo.hasButton(PIN), 'for the pin');
  expect(bo.hasButton('Gig: Water the plants')).toBe(true);
  // The pins of the map itself are read by their title, which also brings a bubble
  const titles = () => bo.elements().filter((n) => PIN.test(n.props.accessibilityLabel ?? '')).map((n) => n.props.title);
  expect(titles()).toEqual([undefined]);
});

test('with a screen reader on, the pins of the map itself have that name too', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', server), spot);
  const bo = await newcomer(phoneFor('Bo', server), spot);
  await postGig(ann, 'Walk the dog');
  const isOn = jest.spyOn(AccessibilityInfo, 'isScreenReaderEnabled').mockResolvedValue(true);
  await bo.tap('Map');
  await bo.until(() => bo.elements().some((n) => n.props.title === 'Gig: Walk the dog'), 'for the named pin');
  isOn.mockRestore();
});

/** The link called this is at least as high as a finger needs. */
function highEnough(phone: Phone, name: RegExp) {
  const link = phone
    .elements()
    .find((n) => n.props.accessibilityRole === 'link' && n.findAll((t) => name.test(String(t.props.children))).length);
  const style = Object.assign({}, ...[link?.props.style].flat(Infinity).filter(Boolean));
  expect({ name: String(name), height: style.minHeight }).toEqual({ name: String(name), height: 44 });
}

test('the links on sign-up and the notifications notice are large enough to tap', async () => {
  const ann = phoneFor('Ann', server);
  await ann.openApp();
  await ann.tap('Create account');
  highEnough(ann, /^Terms of Use$/);
  highEnough(ann, /^Privacy Policy$/);
  await ann.goBack();

  ann.device.notificationsAllowed = false;
  await newcomer(ann);
  await ann.until(() => ann.reads(/Notifications are turned off/), 'for the notice');
  highEnough(ann, /^Notifications are turned off/);
});

const announced = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');

/** Read out on an iPhone, and on Android by a live region around it. */
async function isAnnounced(phone: Phone, words: string) {
  await phone.sees(words);
  // VoiceOver has to be told. TalkBack reads the live region by itself
  if (phone.device.os === 'ios') {
    await phone.until(() => announced.mock.calls.some(([said]) => said === words), `"${words}" to be announced`);
  }
  const live = phone
    .elements()
    .some((n) => n.props.accessibilityLiveRegion === 'polite' && n.findAll((t) => t.props.children === words).length > 0);
  expect({ words, live }).toEqual({ words, live: true });
}

test('an old list of my gigs and a cancelled chat are read out', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', server), spot);
  const bo = await newcomer(phoneFor('Bo', server), spot);
  await postGig(ann, 'Walk the dog');
  await openNearbyGig(bo, 'Walk the dog');
  await accept(bo);

  await ann.tap('My gigs');
  await ann.sees('Walk the dog');
  await ann.tap('Nearby');
  server.on(/my-orders$/, { status: 500 });
  await ann.tap('My gigs');
  await isAnnounced(ann, "Couldn't refresh. This may be out of date.");

  await openMyGig(ann, 'Walk the dog');
  // The same on a gig's page, until the next try works
  server.on(/^GET \/orders\/[\w-]+$/, { status: 500 });
  await ann.goTo('background');
  await ann.goTo('active');
  await isAnnounced(ann, "Couldn't refresh. This may be out of date.");
  await ann.until(() => !ann.reads("Couldn't refresh. This may be out of date."), 'the page to be right again');

  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await bo.answer('Gig updated');
  await ann.tap('Chat with Bo');
  await bo.tap('Agree to cancel');
  await bo.answer('Agree to cancel?', 'Agree');
  await ann.answer('Gig updated');
  await isAnnounced(ann, 'This gig was cancelled, so nobody can write here anymore.');
});

test('a form is filled in with the keyboard alone, and the same mistake is read out each time', async () => {
  const phone = phoneFor('Kim', server);
  phone.device.location = somewhere();
  await phone.openApp();
  await phone.tap('Create account');
  const times = (words: string) => announced.mock.calls.filter(([said]) => said === words).length;
  const missing = 'Enter your name, email and a password.';
  await phone.tap('Create account');
  await phone.sees(missing);
  const first = times(missing);
  await phone.tap('Create account');
  await phone.until(() => times(missing) > first, 'to hear it again');

  const email = emailFor('Kim', 'example.com');
  await phone.type('Name', 'Kim');
  expect(await phone.pressReturn('Name')).toBe('next');
  await phone.type('Email', email);
  expect(await phone.pressReturn('Email')).toBe('next');
  await phone.type('Password', PASSWORD);
  expect(await phone.pressReturn('Password')).toBe('next');
  await phone.type('Confirm password', PASSWORD);
  expect(await phone.pressReturn('Confirm password')).toBe('go');
  await phone.sees('Check your email');
});

test('the step to the code of "Forgot password?" is read out', async () => {
  const phone = phoneFor('Lea', server);
  await phone.openApp();
  await phone.tap('Forgot password?');
  await phone.type('Email', 'nobody@example.com');
  expect(await phone.pressReturn('Email')).toBe('go');
  await isAnnounced(phone, 'If nobody@example.com has an account, we sent it an 8-digit code. Check your spam folder too.');
});
