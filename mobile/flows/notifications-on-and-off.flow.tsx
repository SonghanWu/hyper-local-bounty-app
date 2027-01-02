/**
 * Notifications from first launch to logout: permission refused, allowed late
 * and taken away, registering while the server or the signal is bad, a new push
 * address, the next person on the phone, and the "Share my location" switch.
 * What counts is what the server would send where, read from its log.
 */
import fs from 'fs';
import { database, Network, phoneFor, pushedTo, ServerTrouble, type Phone } from './support';
import { accept, chat, emailFor, logIn, logOut, newcomer, openNearbyGig, PASSWORD, postGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Longer than the app's own wait before it tries something again (15 s after a logout). */
const PAST_A_RETRY_MS = 18_000;

const pushAddress = () => `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;

/** Every notification the server has sent to this address. */
const pushesTo = (token: string): Array<{ body: string; data: { type: string; orderId: string } }> =>
  fs
    .readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8')
    .split('\n')
    .slice(0, -1) // The last one may be half written
    .filter((line) => line.startsWith('FLOW push '))
    .map((line) => JSON.parse(line.slice('FLOW push '.length)))
    .filter((push) => push.to === token);

const pushedAbout = (token: string, orderId: string) => pushesTo(token).filter((p) => p.data.orderId === orderId);

async function until(done: () => boolean, ms = 10_000) {
  for (const end = Date.now() + ms; !done() && Date.now() < end; ) await sleep(100);
}

async function pushSettles(token: string, names: string[]) {
  await until(() => pushedTo(token).join() === names.join());
  expect(pushedTo(token)).toEqual(names);
}

/** A phone that can get notifications, at the login screen's door. */
function realPhone(owner: string, network?: { url: string }, location = somewhere()) {
  const phone = phoneFor(owner, network);
  phone.device.location = { ...location };
  phone.device.pushToken = pushAddress();
  return phone;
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

/** Someone near this spot who can take a gig. */
async function helperAt(location: ReturnType<typeof somewhere>) {
  const hal = await newcomer(phoneFor('Hal'), location);
  await setUpPayouts(hal);
  return hal;
}

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

// ── Permission ────────────────────────────────────────────────────────

test('Android: only "Gigs and messages" switched off in Settings reads as turned off, until it is on again', async () => {
  const nan = phoneFor('Nan', undefined, 'android');
  await newcomer(nan, somewhere());
  await sleep(300);
  expect(nan.reads(/^Notifications are turned off/)).toBe(false);

  await nan.goTo('background');
  nan.device.channelOff = true;
  await nan.goTo('active');
  await nan.sees('Notifications are turned off. Allow them in Settings.');

  await nan.goTo('background');
  nan.device.channelOff = false;
  await nan.goTo('active');
  await nan.doesNotSee('Notifications are turned off. Allow them in Settings.');
});

test('refused at first, allowed in Settings while the app is away: the next news reaches the phone', async () => {
  const nan = realPhone('Nan');
  const token = nan.device.pushToken!;
  nan.device.notificationsAllowed = false;
  await newcomer(nan, nan.device.location);
  // In the same run of the app as the question
  await nan.sees('Notifications are turned off. Allow them in Settings.');
  const hal = await helperAt(nan.device.location);
  const first = await paidGig(nan, 'Carry a sofa');
  const second = await paidGig(nan, 'Walk the dog');
  await hal.call('post', `/orders/${first}/accept`);
  await sleep(500);
  expect(pushesTo(token)).toEqual([]);

  await nan.goTo('background');
  nan.device.notificationsAllowed = true;
  await nan.goTo('active');
  await pushSettles(token, ['Nan']);
  await nan.doesNotSee('Notifications are turned off. Allow them in Settings.');
  await nan.goTo('background');
  await hal.call('post', `/orders/${second}/accept`);
  await until(() => pushedAbout(token, second).length > 0);
  expect(pushedAbout(token, second).map((p) => p.body)).toEqual(['Hal accepted "Walk the dog".']);
  expect(pushedAbout(token, first)).toEqual([]);
});

test('allowed, then turned off in Settings: who takes the gig is told by mail, and by push once it is on again', async () => {
  const nan = realPhone('Nan');
  const token = nan.device.pushToken!;
  await newcomer(nan, nan.device.location);
  await pushSettles(token, ['Nan']);
  const hal = await helperAt(nan.device.location);
  const first = await paidGig(nan, 'Carry a sofa');
  const second = await paidGig(nan, 'Walk the dog');

  await nan.goTo('background');
  nan.device.notificationsAllowed = false;
  await nan.goTo('active');
  await pushSettles(token, []);
  await nan.goTo('background');
  await hal.call('post', `/orders/${first}/accept`);
  await sleep(500);
  expect(pushedAbout(token, first)).toEqual([]);

  // The same after the app was closed in between
  await nan.closeApp();
  await nan.openApp();
  await nan.sees('Notifications are turned off. Allow them in Settings.');
  expect(pushedTo(token)).toEqual([]);

  await nan.goTo('background');
  nan.device.notificationsAllowed = true;
  await nan.goTo('active');
  await pushSettles(token, ['Nan']);
  await nan.goTo('background');
  await hal.call('post', `/orders/${second}/accept`);
  await until(() => pushedAbout(token, second).length > 0);
});

test('turned off in Settings while the server has trouble: it is told a little later, with nothing else done', async () => {
  const nan = realPhone('Nan', server);
  const token = nan.device.pushToken!;
  await newcomer(nan, nan.device.location);
  await pushSettles(token, ['Nan']);

  await nan.goTo('background');
  nan.device.notificationsAllowed = false;
  server.on(/^DELETE \/users\/push-token/, { status: 502 });
  await nan.goTo('active');
  await until(() => server.hits === 1);
  expect(pushedTo(token)).toEqual(['Nan']);
  await until(() => !pushedTo(token).length, PAST_A_RETRY_MS);
  expect(pushedTo(token)).toEqual([]);
});

test('allowed, then taken away, then the phone changes hands: the old account is off it, the new one follows later', async () => {
  const home = somewhere();
  const ann = await account('Ann', home);
  const bo = await account('Bo', home);
  const phone = realPhone('Family', undefined, home);
  const token = phone.device.pushToken!;
  await phone.openApp();
  await signIn(phone, ann);
  await pushSettles(token, ['Ann']);

  await phone.goTo('background');
  phone.device.notificationsAllowed = false;
  await phone.goTo('active');
  await logOut(phone);
  await pushSettles(token, []);
  await signIn(phone, bo);
  await sleep(1000);
  expect(pushedTo(token)).toEqual([]);

  await phone.goTo('background');
  phone.device.notificationsAllowed = true;
  await phone.goTo('active');
  await pushSettles(token, ['Bo']);
});

// ── Registering on a bad day ──────────────────────────────────────────

test("the push service can't be reached at first: back in the app, or just waiting with it open, this phone is registered", async () => {
  for (const comesBack of [true, false]) {
    const nan = realPhone('Nan');
    nan.device.pushServiceDown = true;
    await newcomer(nan, nan.device.location);
    await sleep(500);
    expect(pushedTo(nan.device.pushToken!)).toEqual([]);
    nan.device.pushServiceDown = false;
    if (comesBack) {
      await nan.goTo('background');
      await nan.goTo('active');
    } else await sleep(PAST_A_RETRY_MS);
    await pushSettles(nan.device.pushToken!, ['Nan']);
  }
}, 90_000);

test('registering meets a 502: coming back to the app registers, with no restart', async () => {
  const rosa = realPhone('Rosa', server);
  const token = rosa.device.pushToken!;
  // The live connection, a moment later, is a reason to try again, so once isn't enough
  server.on(/push-token$/, { status: 502, times: 100 });
  await newcomer(rosa, rosa.device.location);
  await rosa.isLive();
  await until(() => server.hits > 0);
  expect(pushedTo(token)).toEqual([]);
  server.calm();
  await rosa.leaveAndReturn();
  await pushSettles(token, ['Rosa']);
});

test('registering meets a 502 and the app is simply used, then pocketed: news still reaches the phone', async () => {
  const rosa = realPhone('Rosa', server);
  const token = rosa.device.pushToken!;
  server.on(/push-token$/, { status: 502 });
  await newcomer(rosa, rosa.device.location);
  await until(() => server.hits === 1);
  expect(server.hits).toBe(1);
  const hal = await helperAt(rosa.device.location);

  // All is well again. She posts a gig, looks around, and puts the phone away to wait
  const id = await paidGig(rosa, 'Water the plants');
  await rosa.tap('My gigs');
  await rosa.sees('Water the plants');
  await rosa.tap('Nearby');
  await rosa.goTo('background');
  await sleep(PAST_A_RETRY_MS);
  await hal.call('post', `/orders/${id}/accept`);
  await until(() => pushedAbout(token, id).length > 0, 3000);

  expect(pushedAbout(token, id).map((p) => p.body)).toEqual(['Hal accepted "Water the plants".']);
});

test('a new push address, first seen with no internet: once the signal is back, only the new one is used', async () => {
  const network = await Network.start();
  try {
    // Restored onto a new phone: still logged in, and the server has the old address.
    // (Signed up without an address, so that the app has none in memory, as after a restart)
    const dee = phoneFor('Dee', network);
    dee.device.location = somewhere();
    await newcomer(dee, dee.device.location);
    const old = pushAddress();
    await dee.call('post', '/users/push-token', { expoPushToken: old });
    await pushSettles(old, ['Dee']);
    await dee.closeApp();

    // First opened in a basement
    const now = (dee.device.pushToken = pushAddress());
    const noSignal = Promise.reject(new Error('Network request failed'));
    noSignal.catch(() => {});
    dee.device.pushTokenHeld = noSignal;
    network.cut();
    await dee.openApp();
    await dee.sees('Gigs near you');

    network.restore();
    dee.device.pushTokenHeld = null;
    await dee.leaveAndReturn();
    await pushSettles(now, ['Dee']);
    expect(pushedTo(old)).toEqual([]);
  } finally {
    network.stop();
  }
});

// ── Logging out and in ────────────────────────────────────────────────

test('logged out while the server could not hear it, and the next registration fails: nothing of theirs arrives', async () => {
  const home = somewhere();
  const ann = await account('Ann', home);
  const bo = await account('Bo', home);
  const hal = await helperAt(home);
  const phone = realPhone('Family', server, home);
  const token = phone.device.pushToken!;
  await phone.openApp();
  await signIn(phone, ann);
  await pushSettles(token, ['Ann']);
  const id = await paidGig(phone, "Ann's spare key");

  server.on(/forget-phone$/, { status: 502 });
  await logOut(phone);
  await until(() => server.hits === 1);
  server.on(/push-token$/, { status: 502 });
  await signIn(phone, bo);
  await until(() => server.hits === 2);
  expect(server.hits).toBe(2);

  // The server is fine again, for longer than the app waits before trying again
  await phone.goTo('background');
  await sleep(PAST_A_RETRY_MS);
  await hal.call('post', `/orders/${id}/accept`);
  await until(() => pushedAbout(token, id).length > 0, 3000);

  // Bo's, or nobody's for now: never still Ann's
  expect({ stillAnns: pushedTo(token).includes('Ann'), arrived: pushedAbout(token, id).map((p) => p.body) }).toEqual({
    stillAnns: false,
    arrived: [],
  });
});

test('the answer to logging out is lost and the same person logs in again: the late retry leaves them registered', async () => {
  const home = somewhere();
  const ann = await account('Ann', home);
  const phone = realPhone('Ann', server, home);
  const token = phone.device.pushToken!;
  await phone.openApp();
  await signIn(phone, ann);
  await pushSettles(token, ['Ann']);

  server.on(/forget-phone$/, { status: 502, afterDoingIt: true });
  await logOut(phone);
  await until(() => server.hits === 1);
  await pushSettles(token, []);
  await signIn(phone, ann);
  await pushSettles(token, ['Ann']);
  await sleep(PAST_A_RETRY_MS);
  expect(pushedTo(token)).toEqual(['Ann']);
});

test('one account on two phones: the one in use takes the notifications, and logging out the other leaves them', async () => {
  const email = emailFor('Ann');
  const old = realPhone('Ann');
  await newcomer(old, old.device.location, email);
  await pushSettles(old.device.pushToken!, ['Ann']);
  const tablet = realPhone('Ann', undefined, old.device.location);
  await tablet.openApp();
  await signIn(tablet, email);
  await pushSettles(tablet.device.pushToken!, ['Ann']);
  await pushSettles(old.device.pushToken!, []);

  await old.leaveAndReturn();
  await pushSettles(old.device.pushToken!, ['Ann']);
  await pushSettles(tablet.device.pushToken!, []);
  await logOut(tablet);
  await sleep(1000);
  expect(pushedTo(old.device.pushToken!)).toEqual(['Ann']);

  await logOut(old);
  await pushSettles(old.device.pushToken!, []);
  await logIn(old, email, PASSWORD);
  await old.sees('Gigs near you');
  await pushSettles(old.device.pushToken!, ['Ann']);
});

// ── The switch ────────────────────────────────────────────────────────

const sharing = (phone: Phone): boolean => phone.isOn('Share my location');

test('"Share my location" switched off again: no more news of gigs near that spot', async () => {
  const home = somewhere();
  const hal = realPhone('Hal', undefined, home);
  const wes = realPhone('Wes', undefined, home);
  for (const phone of [hal, wes]) {
    await newcomer(phone, home);
    await pushSettles(phone.device.pushToken!, [phone.owner]);
    await phone.toggle('Share my location');
    expect(sharing(phone)).toBe(true);
  }
  const poster = await newcomer(phoneFor('Pia'), home);
  // The server has heard where both of them are
  for (const phone of [hal, wes]) {
    const { user } = await phone.call('get', '/users/me');
    const located = 'SELECT 1 FROM users WHERE id = $1 AND "lastLocationUpdatedAt" IS NOT NULL';
    await until(() => database(located, [user.id]).length > 0);
  }
  const first = await paidGig(poster, 'While it is on');
  await until(() => pushedAbout(hal.device.pushToken!, first).length > 0);
  expect(pushedAbout(hal.device.pushToken!, first)).toHaveLength(1);

  await hal.toggle('Share my location');
  expect(sharing(hal)).toBe(false);
  await sleep(1000);
  const second = await paidGig(poster, 'After it is off');
  // Wes still shares, so hearing it shows that the news has gone out
  await until(() => pushedAbout(wes.device.pushToken!, second).length > 0);
  expect(pushedAbout(wes.device.pushToken!, second)).toHaveLength(1);
  await sleep(500);
  expect(pushedAbout(hal.device.pushToken!, second).map((p) => p.body)).toEqual([]);
});

test('just opening the app is enough to hear of new gigs nearby, until the alerts are switched off', async () => {
  const home = somewhere();
  const hal = realPhone('Hal', undefined, home);
  const wes = realPhone('Wes', undefined, home);
  const located = (id: string) =>
    database('SELECT 1 FROM users WHERE id = $1 AND "lastLocationUpdatedAt" IS NOT NULL', [id]).length > 0;
  const ids: string[] = [];
  for (const phone of [hal, wes]) {
    await newcomer(phone, home);
    await pushSettles(phone.device.pushToken!, [phone.owner]);
    const { user } = await phone.call('get', '/users/me');
    ids.push(user.id);
    await until(() => located(user.id));
    await phone.closeApp();
  }
  const poster = await newcomer(phoneFor('Pia'), home);
  const first = await paidGig(poster, 'Both apps closed');
  await until(() => [hal, wes].every((phone) => pushedAbout(phone.device.pushToken!, first).length > 0));
  expect([hal, wes].map((phone) => pushedAbout(phone.device.pushToken!, first).length)).toEqual([1, 1]);

  await hal.openApp();
  await hal.toggle('Alerts for new gigs');
  await until(() => !located(ids[0]));
  // Opening it again doesn't undo that
  await hal.closeApp();
  await hal.openApp();
  await until(() => hal.buttons().includes('Post a gig'));
  await sleep(1000);
  expect(located(ids[0])).toBe(false);
  const second = await paidGig(poster, 'After it is off');
  await until(() => pushedAbout(wes.device.pushToken!, second).length > 0);
  await sleep(500);
  expect(pushedAbout(hal.device.pushToken!, second)).toEqual([]);

  await hal.toggle('Alerts for new gigs');
  await until(() => located(ids[0]));
  expect(located(ids[0])).toBe(true);
});

test('sharing switched off, the app closed and opened again: refreshing the list does not share the spot', async () => {
  const sam = await newcomer(phoneFor('Sam'));
  const { user } = await sam.call('get', '/users/me');
  const kept = () => database('SELECT 1 FROM users WHERE id = $1 AND "lastLocationUpdatedAt" IS NOT NULL', [user.id]).length > 0;
  await sam.toggle('Share my location');
  await until(kept);
  expect(kept()).toBe(true);
  await sam.toggle('Share my location');
  await until(() => !kept());
  await sam.closeApp();
  await sam.openApp();
  await sam.sees('Gigs near you');
  await until(() => sam.buttons().includes('Post a gig'));
  await sam.pullToRefresh();
  for (let i = 0; i < 15; i++) await sam.rest();
  expect(kept()).toBe(false);

  // Switched on again, it is shared
  await sam.toggle('Share my location');
  await until(kept);
  expect(kept()).toBe(true);
});

test('location taken away in Settings while sharing: the switch no longer says it is on', async () => {
  const sam = await newcomer(phoneFor('Sam'));
  await sam.toggle('Share my location');
  expect(sharing(sam)).toBe(true);

  await sam.goTo('background');
  sam.device.locationAllowed = false;
  sam.device.watchers.clear();
  await sam.goTo('active');
  for (let i = 0; i < 20; i++) await sam.rest();
  expect(sharing(sam)).toBe(false);
});

test('a chat message reaches the other phone without its words, and is not shown over the chat itself', async () => {
  const location = somewhere();
  const ann = realPhone('Ann', undefined, location);
  await newcomer(ann, location);
  const ben = await newcomer(realPhone('Ben', undefined, location), location);
  const [annsPhone, bensPhone] = [ann.device.pushToken!, ben.device.pushToken!];
  await until(() => pushedTo(annsPhone).length + pushedTo(bensPhone).length === 2);
  await postGig(ann, 'Hang the shelves');
  await openNearbyGig(ben, 'Hang the shelves');
  await accept(ben);
  await ben.tap('Chat with Ann');
  await chat(ben, 'The door code is 4711');

  const news = () => pushesTo(annsPhone).filter((p) => p.data.type === 'CHAT_MESSAGE');
  await until(() => news().length > 0);
  expect(news().map((p) => p.body)).toEqual(['Ben sent you a message about "Hang the shelves"']);
  expect(pushesTo(bensPhone).filter((p) => p.data.type === 'CHAT_MESSAGE')).toEqual([]);
  const { data } = news()[0];
  expect(await ann.device.showsNotification(data)).toBe(true);

  ann.device.tapNotification(data.orderId);
  await ann.tap('Chat with Ben');
  await ann.sees('The door code is 4711');
  expect(await ann.device.showsNotification(data)).toBe(false);
  expect(await ann.device.showsNotification({ ...data, orderId: 'another gig' })).toBe(true);
  await ann.goBack();
  expect(await ann.device.showsNotification(data)).toBe(true);
});
