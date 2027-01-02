/**
 * Staying in: the live connection for gig updates after the server has hung up
 * on it, and a phone whose push address turns up late, after its owner has
 * logged out or someone else has logged in.
 */
import fs from 'fs';
import net, { type AddressInfo, type Socket } from 'net';
import { phoneFor, pushedTo, ServerTrouble, type Phone } from './support';
import { Deployment } from './support/deploys';
import {
  accept,
  emailFor,
  logIn,
  logOut,
  newcomer,
  openMyGig,
  openNearbyGig,
  PASSWORD,
  postGig,
  somewhere,
} from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const AFTERMATH_MS = 4000;
/** The app tries again this long after the server didn't hear of a logout. */
const LOGOUT_RETRY_MS = 15_000;

const pushAddress = () => `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;

async function pushSettles(token: string, names: string[]) {
  for (let i = 0; i < 100 && pushedTo(token).join() !== names.join(); i++) await sleep(100);
  expect(pushedTo(token)).toEqual(names);
}

/** An account made on a phone of its own, which is then put away. */
async function account(name: string, location: ReturnType<typeof somewhere>) {
  const email = emailFor(name);
  const phone = await newcomer(phoneFor(name), location, email);
  await phone.closeApp();
  return email;
}

async function signIn(phone: Phone, email: string) {
  await logIn(phone, email);
  await phone.sees('Gigs near you');
}

/** The helper takes the gig the requester is looking at. */
async function takes(helper: Phone, requester: Phone, title: string) {
  await openMyGig(requester, title);
  await openNearbyGig(helper, title);
  await accept(helper);
}

// ── The live connection ───────────────────────────────────────────────

/** Between a backend and the database, so the two can lose each other for a moment. */
async function databaseLink() {
  const links = new Set<Socket>();
  let down = false;
  const to = { host: process.env.DB_HOST!, port: Number(process.env.DB_PORT || 5432) };
  const relay = net.createServer((server) => {
    if (down) return void server.destroy();
    const database = net.connect(to.port, to.host);
    for (const [from, into] of [[server, database], [database, server]]) {
      links.add(from);
      from.on('error', () => undefined);
      from.on('close', () => {
        links.delete(from);
        into.destroy();
      });
      from.pipe(into);
    }
  });
  await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', resolve));
  const cut = () => {
    down = true;
    for (const link of links) link.destroy();
  };
  return {
    port: (relay.address() as AddressInfo).port,
    cut,
    restore: () => void (down = false),
    stop() {
      cut();
      relay.close();
    },
  };
}

/** A backend of this test's own, which reaches the database through a link that can break. */
async function ownBackend() {
  const link = await databaseLink();
  const { DB_HOST, DB_PORT } = process.env;
  Object.assign(process.env, { DB_HOST: '127.0.0.1', DB_PORT: String(link.port) });
  try {
    return { link, cloud: await Deployment.start() };
  } finally {
    process.env.DB_HOST = DB_HOST;
    if (DB_PORT === undefined) delete process.env.DB_PORT;
    else process.env.DB_PORT = DB_PORT;
  }
}

test('the phone reconnects while the database is away: once it is back, gig updates arrive again', async () => {
  const { link, cloud } = await ownBackend();
  try {
    const home = somewhere();
    const ann = await newcomer(phoneFor('Ann', cloud), home);
    const ben = await newcomer(phoneFor('Ben'), home);
    await setUpPayouts(ben);
    await paidGig(ann, 'Hang the curtains');

    // A moment without signal, just while the database is failing over
    link.cut();
    cloud.drop();
    const refused = () =>
      (cloud as unknown as { logs: string[] }).logs.some((log) =>
        fs.readFileSync(log, 'utf8').includes('Socket login failed'),
      );
    for (let i = 0; i < 200 && !refused(); i++) await sleep(50);
    expect(refused()).toBe(true);
    link.restore();
    await sleep(8000);

    // Everything else works again, and she waits on the gig for a helper
    await takes(ben, ann, 'Hang the curtains');
    await ann.sees('Gig updated');
    await ann.answer('Gig updated');
    await ann.sees('Chat with Ben');
  } finally {
    link.stop();
    // Her phone looks for news as soon as it is back, which is while the database is still away
    await cloud.stop(/Connection terminated|ECONNRESET|ECONNREFUSED|connection timeout/);
  }
});

test('their own new password hangs up every live connection: this phone gets its updates back, once each', async () => {
  const home = somewhere();
  const ann = await newcomer(phoneFor('Ann'), home);
  const ben = await newcomer(phoneFor('Ben'), home);
  await setUpPayouts(ben);
  await paidGig(ann, 'Assemble a shelf');
  for (const [before, after] of [[PASSWORD, 'Rainy456day'], ['Rainy456day', 'Windy789day']]) {
    await ann.tap('Profile');
    await ann.tap('Change password');
    await ann.type('Current password', before);
    await ann.type('New password', after);
    await ann.type('Confirm new password', after);
    await ann.tap('Save changes');
    await ann.answer('Changes saved');
  }
  await takes(ben, ann, 'Assemble a shelf');
  await ann.answer('Gig updated');
  await ann.sees('Chat with Ben');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.answer('Gig updated');
  await ann.sees('Is the work done?');
  await sleep(1500);
  expect(ann.device.dialogs).toEqual([]);
});

// ── A push address that arrives late ──────────────────────────────────

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

/** A phone on the login screen whose push address Expo keeps until deliver(). */
async function waitingForExpo(location = somewhere()) {
  const phone = phoneFor('Family', server);
  phone.device.location = { ...location };
  phone.device.pushToken = pushAddress();
  let deliver!: () => void;
  phone.device.pushTokenHeld = new Promise<void>((resolve) => (deliver = resolve));
  await phone.openApp();
  return { phone, token: phone.device.pushToken, deliver };
}

test('the push address arrives after logging out: nobody gets notifications on this phone', async () => {
  const home = somewhere();
  const amy = await account('Amy', home);
  const { phone, token, deliver } = await waitingForExpo(home);
  await signIn(phone, amy);
  await logOut(phone);
  deliver();
  await sleep(AFTERMATH_MS);
  expect(pushedTo(token)).toEqual([]);
  expect(phone.device.dialogs).toEqual([]);
  await phone.sees('New to PinGig?');
});

test('it arrives after someone else has logged in: the notifications are theirs', async () => {
  const home = somewhere();
  const amy = await account('Amy', home);
  const bo = await account('Bo', home);
  const { phone, token, deliver } = await waitingForExpo(home);
  await signIn(phone, amy);
  await logOut(phone);
  await signIn(phone, bo);
  deliver();
  await pushSettles(token, ['Bo']);
  await sleep(1000);
  expect(pushedTo(token)).toEqual(['Bo']);
});

test('registration answered only after the next person is in: the notifications stay theirs', async () => {
  const home = somewhere();
  const amy = await account('Amy', home);
  const bo = await account('Bo', home);
  const phone = phoneFor('Family', server);
  phone.device.location = { ...home };
  phone.device.pushToken = pushAddress();
  await phone.openApp();
  const release = server.hold(/push-token$/);
  await signIn(phone, amy);
  await pushSettles(phone.device.pushToken, ['Amy']);
  await logOut(phone);
  await signIn(phone, bo);
  release();
  await sleep(AFTERMATH_MS);
  await pushSettles(phone.device.pushToken, ['Bo']);
  await logOut(phone);
  await pushSettles(phone.device.pushToken, []);
});

test('logged out before the registration is answered, and nobody logs in after: the notifications stop', async () => {
  const home = somewhere();
  const amy = await account('Amy', home);
  const phone = phoneFor('Amy', server);
  phone.device.location = { ...home };
  phone.device.pushToken = pushAddress();
  await phone.openApp();
  const release = server.hold(/push-token$/);
  await signIn(phone, amy);
  await pushSettles(phone.device.pushToken, ['Amy']);
  await logOut(phone);
  release();
  await pushSettles(phone.device.pushToken, []);
  // Also after the app is opened again
  await phone.closeApp();
  await phone.openApp();
  await sleep(AFTERMATH_MS);
  expect(pushedTo(phone.device.pushToken)).toEqual([]);
});

test('logged out while the server is down, then the push address arrives: the notifications still stop', async () => {
  const home = somewhere();
  const amy = await account('Amy', home);
  const phone = phoneFor('Amy', server);
  phone.device.location = { ...home };
  phone.device.pushToken = pushAddress();
  const token = phone.device.pushToken;
  await phone.openApp();
  await signIn(phone, amy);
  await pushSettles(token, ['Amy']);
  await postGig(phone, 'Spare key');

  // The next morning: the app is opened, and Expo is slow with the address
  await phone.closeApp();
  let deliver!: () => void;
  phone.device.pushTokenHeld = new Promise<void>((resolve) => (deliver = resolve));
  await phone.openApp();
  await phone.sees('Gigs near you');
  server.on(/forget-phone$/, { status: 502 });
  await logOut(phone);
  for (let i = 0; i < 100 && !server.hits; i++) await sleep(50);
  expect(server.hits).toBe(1);
  deliver();
  // The server is fine again, and the app had promised itself to try once more
  await sleep(LOGOUT_RETRY_MS + AFTERMATH_MS);
  await pushSettles(token, []);
});
