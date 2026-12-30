/**
 * What the app keeps on the phone (AsyncStorage and the Keychain), when it is
 * old, broken, missing, restored from a backup, or can't be read or written.
 */
import { database, Network, phoneFor, pushedTo, type Phone } from './support';
import { emailFor, logIn, logOut, newcomer, PASSWORD, postGig, somewhere } from './support/people';
import { paidGig } from './support/seed';

const jwt = require('../../backend/node_modules/jsonwebtoken');

const stored = async (phone: Phone, key: string): Promise<any> => phone.device.storage.getItem(key);
const savedUser = async (phone: Phone) => JSON.parse(await stored(phone, 'user'));

/** From now on this call goes wrong for the keys named (all of them if none are). Returns the repair. */
function breaks(phone: Phone, method: 'getItem' | 'setItem', how: 'rejects' | 'hangs', key?: string) {
  const mock = phone.device.storage[method];
  const real = mock.getMockImplementation();
  const state = { hits: 0, repair: () => void mock.mockImplementation(real) };
  mock.mockImplementation((...args: string[]) => {
    if (key && args[0] !== key) return real(...args);
    state.hits++;
    return how === 'hangs' ? new Promise(() => {}) : Promise.reject(new Error('database or disk is full'));
  });
  return state;
}

/** Wait, without failing: the assertion after it says what was wrong. */
async function until(phone: Phone, done: () => boolean, tries = 60) {
  for (let i = 0; i < tries && !done(); i++) await phone.rest();
}

const pushAddress = () => `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;

/** Signed up on a phone that gets notifications, which the server knows about. */
async function withPushes(name: string, network?: Network, email = emailFor(name)) {
  const phone = phoneFor(name, network);
  phone.device.pushToken = pushAddress();
  await newcomer(phone, somewhere(), email);
  await until(phone, () => pushedTo(phone.device.pushToken!).length > 0, 100);
  expect(pushedTo(phone.device.pushToken!)).toEqual([name]);
  return phone;
}

/** Their own gig is under Posted, and its page treats them as the requester. */
async function seesOwnGig(phone: Phone, title: string) {
  await phone.tap('My gigs');
  await phone.tap(/^Posted \(/);
  await until(phone, () => phone.reads(title));
  expect(phone.lines()).toContain(title);
  await phone.tap(title);
  await phone.sees('Requester');
  expect(phone.hasButton(/^Accept for/)).toBe(false);
  expect(phone.hasButton('Cancel gig')).toBe(true);
}

/** An account with a gig of its own, made on a phone that is then put away. */
async function accountWithGig(name: string, title: string) {
  const email = emailFor(name);
  const phone = await newcomer(phoneFor(name), somewhere(), email);
  await paidGig(phone, title);
  await phone.closeApp();
  return email;
}

let network: Network;
beforeEach(async () => {
  network = await Network.start();
});
afterEach(() => network.stop());

test('updated over an old version: no install mark, a bare saved user and unknown keys', async () => {
  const ann = await newcomer(phoneFor('Ann', network));
  await paidGig(ann, 'From before the update');
  await ann.closeApp();
  const { id, name, email } = await savedUser(ann);
  await ann.forgetInstallMark();
  await ann.device.storage.setItem('user', JSON.stringify({ id, name, email, rating: 5, legacy: { a: 1 } }));
  await ann.device.storage.setItem('userToken', 'left over');
  // First opened after the update with no signal, so only what was kept can be used
  network.cut();
  await ann.openApp();
  await until(ann, () => ann.hasButton('My gigs'));
  expect(ann.hasButton('My gigs')).toBe(true);
  expect(ann.hasButton('Create account')).toBe(false);
  network.restore();
  await seesOwnGig(ann, 'From before the update');
});

test('the saved user is cut off half way: the app starts, and repairs it', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await paidGig(ann, 'Behind broken JSON');
  await ann.closeApp();
  const whole = await stored(ann, 'user');
  await ann.device.storage.setItem('user', whole.slice(0, whole.length / 2));
  await ann.openApp();
  await ann.sees('Gigs near you');
  await seesOwnGig(ann, 'Behind broken JSON');
  expect((await savedUser(ann)).name).toBe('Ann');
});

test('saved user gone but login valid, opened with no signal: their own gig is theirs once it returns', async () => {
  const ann = await newcomer(phoneFor('Ann', network));
  await paidGig(ann, 'Mine all along');
  await ann.closeApp();
  await ann.device.storage.removeItem('user');
  network.cut();
  await ann.openApp();
  await until(ann, () => ann.hasButton('My gigs'));
  network.restore();
  await seesOwnGig(ann, 'Mine all along');
});

test("restored from a backup onto a new phone, where someone else logs in and the app is killed at once", async () => {
  const old = await withPushes('Ann');
  await paidGig(old, "Ann's gig");
  const ben = await accountWithGig('Ben', "Ben's gig");
  const fresh = phoneFor('Ben');
  fresh.device.location = somewhere();
  fresh.device.pushToken = pushAddress();
  // AsyncStorage comes along, the Keychain doesn't
  for (const key of await old.device.storage.getAllKeys()) {
    await fresh.device.storage.setItem(key, await stored(old, key));
  }
  await fresh.openApp();
  await fresh.sees('New to PinGig?');
  expect(fresh.reads("Ann's gig")).toBe(false);
  // Ben's login is saved, but Ann's is still the saved user when the app is killed
  const hang = breaks(fresh, 'setItem', 'hangs', 'user');
  await logIn(fresh, ben);
  await until(fresh, () => hang.hits > 0);
  expect(hang.hits).toBe(1);
  await fresh.closeApp();
  hang.repair();
  await fresh.openApp();
  await seesOwnGig(fresh, "Ben's gig");
  expect((await savedUser(fresh)).name).toBe('Ben');
  // The old phone is still Ann's
  expect(pushedTo(old.device.pushToken!)).toEqual(['Ann']);
});

test.each([
  ['the Keychain (locked phone)', (phone: Phone) => void (phone.device.keychainFailures = 1)],
  [
    'AsyncStorage',
    (phone: Phone) => {
      const broken = breaks(phone, 'getItem', 'rejects', 'installed');
      setTimeout(broken.repair, 100);
    },
  ],
])('%s cannot be read for a moment at startup: they stay logged in', async (_, fail) => {
  const ann = await newcomer(phoneFor('Ann'));
  await ann.closeApp();
  fail(ann);
  await ann.openApp();
  await until(ann, () => ann.hasButton('My gigs') || ann.hasButton('Create account'));
  // Unlocked by now; coming back to the app must not be needed either
  await ann.leaveAndReturn();
  await until(ann, () => ann.hasButton('My gigs'), 30);
  expect(ann.device.keychain.has('token')).toBe(true);
  expect(ann.lines()).toContain('Gigs near you');
});

test.each(['logging in', 'registering'])('storage full while %s: they get in, or are told the truth', async (how) => {
  const email = emailFor('Ann');
  if (how === 'logging in') await (await newcomer(phoneFor('Ann'), somewhere(), email)).closeApp();
  const phone = phoneFor('Ann');
  phone.device.location = somewhere();
  await phone.openApp();
  const full = breaks(phone, 'setItem', 'rejects', 'user');
  if (how === 'logging in') {
    await logIn(phone, email);
  } else {
    await phone.tap('Create account');
    await phone.type('Name', 'Ann');
    await phone.type('Email', email);
    await phone.type('Password', PASSWORD);
    await phone.type('Confirm password', PASSWORD);
    await phone.tap('Create account');
  }
  await until(phone, () => full.hits > 0);
  await until(phone, () => phone.reads('Gigs near you') || phone.reads('Check your email'), 30);
  // The server let them in and the login is saved, so blaming the connection is wrong
  expect(phone.device.keychain.has('token')).toBe(true);
  expect(phone.lines()).not.toContain("Can't reach PinGig. Check your connection and try again.");
});

test('storage full while saving the profile: a change the server took is not called a failure', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await ann.tap('Profile');
  await ann.type('Name', 'Annabel');
  breaks(ann, 'setItem', 'rejects');
  await ann.tap('Save changes');
  await until(ann, () => ann.device.dialogs.length > 0);
  expect((await ann.call('get', '/users/me')).user.name).toBe('Annabel');
  expect(ann.device.dialogs.map((d) => d.title)).toEqual(['Changes saved']);
});

test('storage full while logging out: logged out, on the login screen, and no more notifications', async () => {
  const ann = await withPushes('Ann');
  breaks(ann, 'setItem', 'rejects');
  await ann.tap('Profile');
  await ann.tap('Log out');
  await ann.answer('Log out?', 'Log out');
  await until(ann, () => ann.reads('New to PinGig?') && pushedTo(ann.device.pushToken!).length === 0);
  expect(ann.device.keychain.has('token')).toBe(false);
  expect({ onLogin: ann.reads('New to PinGig?'), pushes: pushedTo(ann.device.pushToken!) }).toEqual({
    onLogin: true,
    pushes: [],
  });
});

test('storage full while switching "Share my location" off: the server no longer gets the spot', async () => {
  const sam = await newcomer(phoneFor('Sam'));
  const { user } = await sam.call('get', '/users/me');
  const located = 'SELECT 1 FROM users WHERE id = $1 AND "lastLocationUpdatedAt" IS NOT NULL';
  const kept = () => database(located, [user.id]).length > 0;
  const on = () =>
    sam.elements().find((n) => n.props.accessibilityLabel === 'Share my location' && n.props.onChange)!.props.value;
  await sam.toggle('Share my location');
  await until(sam, kept);
  expect(kept()).toBe(true);
  breaks(sam, 'setItem', 'rejects');
  await sam.toggle('Share my location');
  await until(sam, () => !kept() && sam.device.watchers.size === 0);
  // Either the switch still says it is on, or nothing is shared
  expect({ switchOn: on(), followingThePhone: sam.device.watchers.size > 0, serverHasSpot: kept() }).toEqual({
    switchOn: false,
    followingThePhone: false,
    serverHasSpot: false,
  });
});

test('killed half way through logging out: once reopened and logged out, no more notifications', async () => {
  const ann = await withPushes('Ann');
  // Dies after the login is deleted, as it notes the push address to be forgotten
  const hang = breaks(ann, 'setItem', 'hangs', 'push_token_logged_out');
  await ann.tap('Profile');
  await ann.tap('Log out');
  await ann.answer('Log out?', 'Log out');
  await until(ann, () => hang.hits > 0);
  expect(hang.hits).toBe(1);
  await ann.closeApp();
  hang.repair();
  await ann.openApp();
  await ann.sees('New to PinGig?');
  await until(ann, () => pushedTo(ann.device.pushToken!).length === 0);
  expect(pushedTo(ann.device.pushToken!)).toEqual([]);
});

test('closed for weeks, the login expired, first opened with no signal: asked to log in, then all theirs again', async () => {
  const email = emailFor('Ann');
  const ann = await withPushes('Ann', network, email);
  await paidGig(ann, 'Weeks old');
  await ann.closeApp();
  const { iat, exp, ...claims } = jwt.decode(ann.device.keychain.get('token'));
  const longAgo = Math.floor(Date.now() / 1000) - 30 * 86400;
  ann.device.keychain.set('token', jwt.sign({ ...claims, iat: longAgo, exp: longAgo + 7 * 86400 }, 'flow-secret'));
  network.cut();
  await ann.openApp();
  await until(ann, () => ann.hasButton('My gigs'));
  network.restore();
  // Whatever asks first finds out; it may have spoken up before they can tap
  if (!ann.device.dialogs.length) await ann.tapNow('My gigs');
  await ann.answer('Please log in again');
  await ann.sees('New to PinGig?');
  await until(ann, () => pushedTo(ann.device.pushToken!).length === 0, 100);
  expect(pushedTo(ann.device.pushToken!)).toEqual([]);
  expect(await stored(ann, 'user')).toBeNull();
  await logIn(ann, email);
  await ann.sees('Gigs near you');
  await seesOwnGig(ann, 'Weeks old');
  await ann.goBack();
  await logOut(ann);
});
