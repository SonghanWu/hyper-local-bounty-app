/**
 * What the app costs a phone it is left open on: timers, listeners, requests,
 * live connections, redraws, GPS and storage.
 */
import { Network, phoneFor, type Phone } from './support';
import { accept, chat, emailFor, logIn, logOut, newcomer, openMyGig, openNearbyGig, PASSWORD, somewhere } from './support/people';
import { finishedGig, paidGig, setUpPayouts } from './support/seed';
import { PIN } from './support/pin';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What one phone's copy of the app did. */
interface Meter {
  requests: string[];
  inFlight: Map<string, number>;
  /** The most requests for one address that were unanswered at once. */
  peak: Map<string, number>;
  sockets: any[];
  emits: string[];
  /** Positions and watches asked of the GPS. */
  gps: Array<{ kind: 'once' | 'watch'; accuracy?: number; distanceInterval?: number; timeInterval?: number }>;
  back: Set<unknown>;
  pinDraws: number;
  rowDraws: number;
}

(global as any).newMeter = (): Meter => ({
  requests: [], inFlight: new Map(), peak: new Map(), sockets: [], emits: [], gps: [], back: new Set(), pinDraws: 0, rowDraws: 0,
});

// Every phone loads its own copy of the app, so each of these runs once per phone and
// writes into that phone's meter
jest.mock('../src/services/api', () => {
  const real = jest.requireActual('../src/services/api');
  const { device } = require('./support/device-state');
  const meter: Meter = (device.meter ??= (global as any).newMeter());
  const keyOf = (config: any) => `${config.method.toUpperCase()} ${config.url.split('?')[0]}`;
  const done = (config: any) => config && meter.inFlight.set(keyOf(config), (meter.inFlight.get(keyOf(config)) ?? 1) - 1);
  real.default.interceptors.request.use((config: any) => {
    const key = keyOf(config);
    meter.requests.push(key);
    const now = (meter.inFlight.get(key) ?? 0) + 1;
    meter.inFlight.set(key, now);
    meter.peak.set(key, Math.max(meter.peak.get(key) ?? 0, now));
    return config;
  });
  real.default.interceptors.response.use(
    (response: any) => (done(response.config), response),
    (error: any) => (done(error.config), Promise.reject(error)),
  );
  return real;
});

jest.mock('socket.io-client', () => {
  const real = jest.requireActual('socket.io-client');
  const { device } = require('./support/device-state');
  const meter: Meter = (device.meter ??= (global as any).newMeter());
  return {
    ...real,
    io: (url: string, options: object) => {
      const socket = real.io(url, options);
      // emitWithAck comes through here too
      const emit = socket.emit.bind(socket);
      socket.emit = (event: string, ...rest: unknown[]) => (meter.emits.push(event), emit(event, ...rest));
      meter.sockets.push(socket);
      return socket;
    },
  };
});

jest.mock('expo-location', () => {
  const { device } = require('./support/device-state');
  const meter: Meter = (device.meter ??= (global as any).newMeter());
  const position = () => ({ coords: { ...device.location, accuracy: device.accuracy }, timestamp: Date.now() });
  const status = () => (device.locationAllowed ? 'granted' : 'denied');
  return {
    Accuracy: { Balanced: 3, High: 4 },
    requestForegroundPermissionsAsync: async () => ({ status: status(), granted: device.locationAllowed, canAskAgain: true }),
    getForegroundPermissionsAsync: async () => ({ status: status() }),
    getLastKnownPositionAsync: async () => null,
    getCurrentPositionAsync: async (options: any) => {
      meter.gps.push({ kind: 'once', ...options });
      return position();
    },
    watchPositionAsync: async (options: any, onLocation: (p: unknown) => void) => {
      meter.gps.push({ kind: 'watch', ...options });
      onLocation(position());
      device.watchers.add(onLocation);
      return { remove: () => void device.watchers.delete(onLocation) };
    },
  };
});

jest.mock('react-native-maps', () => {
  const React = require('react');
  const { Pressable, View } = require('react-native');
  const { device } = require('./support/device-state');
  const meter: Meter = (device.meter ??= (global as any).newMeter());
  const MapView = React.forwardRef(({ children }: any, ref: any) => {
    React.useImperativeHandle(ref, () => ({ animateToRegion: () => undefined }));
    return <View testID="map">{children}</View>;
  });
  const Marker = ({ onPress, accessibilityLabel }: any) => {
    meter.pinDraws += 1;
    return <Pressable accessibilityLabel={accessibilityLabel} onPress={onPress} />;
  };
  return { __esModule: true, default: MapView, Marker, PROVIDER_GOOGLE: 'google' };
});

jest.mock('../src/components/ui', () => {
  const real = jest.requireActual('../src/components/ui');
  const { device } = require('./support/device-state');
  const meter: Meter = (device.meter ??= (global as any).newMeter());
  return {
    ...real,
    GigRow: (props: object) => {
      meter.rowDraws += 1;
      return real.GigRow(props);
    },
  };
});

jest.mock('react-native/Libraries/Utilities/BackHandler', () => {
  const real = jest.requireActual('react-native/Libraries/Utilities/BackHandler.android.js');
  const handler = real.default;
  const add = handler.addEventListener.bind(handler);
  const { device } = require('./support/device-state');
  const meter: Meter = (device.meter ??= (global as any).newMeter());
  handler.addEventListener = (type: string, listener: unknown) => {
    const subscription = add(type, listener);
    const id = {};
    meter.back.add(id);
    return { remove: () => (meter.back.delete(id), subscription.remove()) };
  };
  return real;
});

/** Timers the app's own code has running, with where each was started. */
const timers = new Map<unknown, { where: string; repeats: boolean }>();
const real = { setTimeout: global.setTimeout, clearTimeout: global.clearTimeout, setInterval: global.setInterval, clearInterval: global.clearInterval };
const appFrame = () => {
  const caller = new Error().stack!.split('\n')[3] ?? '';
  return /\/mobile\/(src\/|App\.tsx)/.test(caller) ? caller.replace(/.*\/mobile\/|\)$/g, '') : null;
};
global.setTimeout = ((run: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
  const where = appFrame();
  if (!where) return real.setTimeout(run, ms, ...rest);
  const id: any = real.setTimeout(() => {
    timers.delete(id);
    run(...rest);
  }, ms);
  timers.set(id, { where: `${where} (${ms} ms)`, repeats: false });
  return id;
}) as any;
global.setInterval = ((run: (...a: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
  const where = appFrame();
  const id = real.setInterval(run, ms, ...rest);
  if (where) timers.set(id, { where: `${where} (every ${ms} ms)`, repeats: true });
  return id;
}) as any;
global.clearTimeout = ((id: any) => (timers.delete(id), real.clearTimeout(id))) as any;
global.clearInterval = ((id: any) => (timers.delete(id), real.clearInterval(id))) as any;

beforeEach(() => timers.clear());

const running = () => [...timers.values()].map((t) => t.where).sort();
const repeating = () => [...timers.values()].filter((t) => t.repeats).map((t) => t.where);

/** A phone and the meter of its copy of the app. */
function metered(name: string, network?: Network, os?: 'ios' | 'android') {
  const phone = phoneFor(name, network, os);
  return { phone, meter: (phone.device as any).meter as Meter };
}

const live = (meter: Meter) => meter.sockets.filter((s) => s.active).map((s) => s.nsp).sort();
const listeners = (phone: Phone, meter: Meter) => ({
  appState: (phone as any).appStateListeners.size as number,
  socket: meter.sockets
    .filter((s) => s.active && s.nsp === '/')
    .flatMap((s) => ['connect', 'order_accepted', 'disconnect'].map((e) => `${e}:${s.listeners(e).length}`)),
  gpsWatches: phone.device.watchers.size,
});

async function since<T>(list: T[], action: () => Promise<unknown>) {
  const before = list.length;
  await action();
  return list.slice(before);
}

async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 300 && !done(); i++) await sleep(100);
  if (!done()) throw new Error(`Still waiting ${what}`);
}

// On a slow network (FLOW_LATE_MS) what follows an answer starts later
const QUIET_MS = 300 + 1.5 * Number(process.env.FLOW_LATE_MS ?? 0);

/** Wait until nothing is on its way, so what comes next is counted alone. */
async function quiet(meter: Meter) {
  let count = -1;
  await until(() => [...meter.inFlight.values()].every((n) => n <= 0), 'for the answers');
  while (count !== meter.requests.length) {
    count = meter.requests.length;
    await sleep(QUIET_MS);
  }
}

const inChat = (phone: Phone) => phone.type('Type a message', '');

/** Ann posted a paid gig that Ben helps with. Ann's phone is the metered one. */
async function atWork(title: string, network?: Network, os?: 'ios' | 'android') {
  const location = somewhere();
  const email = emailFor('Ann');
  const { phone: ann, meter } = metered('Ann', network, os);
  await newcomer(ann, location, email);
  const { phone: ben, meter: bens } = metered('Ben');
  await newcomer(ben, location);
  await setUpPayouts(ben);
  const id = await paidGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await ben.goBack();
  await ann.tap('Nearby');
  return { ann, ben, meter, bens, id, email, location };
}

/** Every screen once, from Nearby and back to it. */
async function round(ann: Phone, title: string) {
  await ann.tap('Map');
  await ann.sees(/gigs? within/);
  await openMyGig(ann, title);
  await ann.tap('Chat with Ben');
  await inChat(ann);
  await ann.goBack();
  await ann.goBack();
  await ann.tap('Wallet');
  await ann.sees(`Paid: ${title}`);
  await ann.tap('Profile');
  await ann.sees('Save changes');
  await ann.tap('Nearby');
}

// ── Sitting idle ───────────────────────────────────────────────────────

test('left open on Nearby, My gigs, Wallet, Profile, a gig or a chat, the app asks for nothing and runs no timer', async () => {
  const { ann, meter } = await atWork('Walk the dog');
  const idle: Record<string, unknown> = {};
  const look = async (screen: string) => {
    await quiet(meter);
    const asked = await since(meter.requests, () => sleep(1500));
    idle[screen] = { asked, timers: running(), watches: ann.device.watchers.size };
  };
  await look('Nearby');
  await ann.tap('My gigs');
  await ann.sees('Walk the dog');
  await look('My gigs');
  await ann.tap('Wallet');
  await ann.sees('Paid: Walk the dog');
  await look('Wallet');
  await ann.tap('Profile');
  await ann.sees('Save changes');
  await look('Profile');
  await openMyGig(ann, 'Walk the dog');
  await look('gig');
  await ann.tap('Chat with Ben');
  await inChat(ann);
  await look('chat');
  const nothing = { asked: [], timers: [], watches: 0 };
  expect(idle).toEqual({ Nearby: nothing, 'My gigs': nothing, Wallet: nothing, Profile: nothing, gig: nothing, chat: nothing });
});

test('the open map asks once every ten seconds and follows the phone coarsely', async () => {
  const { ann, meter } = await atWork('Water plants');
  await ann.tap('Map');
  await ann.sees(/gigs? within/);
  await quiet(meter);
  const asked = await since(meter.requests, () => sleep(10_500));
  expect(asked).toEqual(['GET /orders/nearby']);
  expect(repeating()).toHaveLength(1);
  expect(ann.device.watchers.size).toBe(1);
  expect(meter.gps.filter((g) => g.kind === 'watch')).toEqual([
    { kind: 'watch', accuracy: 3, distanceInterval: 50, mayShowUserSettingsDialog: false },
  ]);
});

test('the map stops asking and following when another tab or a gig page is over it', async () => {
  const { ann, meter } = await atWork('Fetch parcel');
  const left: Record<string, unknown> = {};
  for (const tab of ['Nearby', 'My gigs', 'Wallet', 'Profile']) {
    await ann.tap('Map');
    await ann.sees(/gigs? within/);
    await ann.tap(tab);
    left[tab] = { timers: running(), watches: ann.device.watchers.size };
  }
  await ann.tap('Map');
  await ann.sees(/gigs? within/);
  ann.device.tapNotification((await ann.myGigs())[0].id);
  await ann.sees('Requester');
  left.gig = { timers: running(), watches: ann.device.watchers.size };
  const nothing = { timers: [], watches: 0 };
  expect(left).toEqual({ Nearby: nothing, 'My gigs': nothing, Wallet: nothing, Profile: nothing, gig: nothing });
});

// ── In the background ──────────────────────────────────────────────────

test('put away on any screen but the map, nothing is asked and no timer runs', async () => {
  const { ann, meter } = await atWork('Mow lawn');
  await openMyGig(ann, 'Mow lawn');
  await ann.tap('Chat with Ben');
  await inChat(ann);
  await quiet(meter);
  await ann.goTo('background');
  expect(await since(meter.requests, () => sleep(3000))).toEqual([]);
  expect(running()).toEqual([]);
});

// A real phone pauses or suspends JavaScript timers soon after; the app itself does not stop this one
test('put away with the map open, the app stops its own polling', async () => {
  const { ann, meter } = await atWork('Paint fence');
  await ann.tap('Map');
  await ann.sees(/gigs? within/);
  await quiet(meter);
  await ann.goTo('background');
  expect(repeating()).toEqual([]);
});

// ── Many visits ──────────────────────────────────────────────────────

test('eight visits to every screen leave no extra listener, timer, watch, connection or reload', async () => {
  const { ann, meter } = await atWork('Clean windows');
  const comeBack = async () => {
    await ann.tap('Wallet');
    await ann.sees('Paid: Clean windows');
    await quiet(meter);
    const asked = await since(meter.requests, async () => {
      await ann.leaveAndReturn();
      await quiet(meter);
    });
    await ann.tap('Nearby');
    await quiet(meter);
    return asked.sort();
  };
  await round(ann, 'Clean windows');
  const first = await comeBack();
  const before = { ...listeners(ann, meter), timers: running(), live: live(meter) };
  for (let i = 0; i < 8; i++) await round(ann, 'Clean windows');
  await quiet(meter);
  expect({ ...listeners(ann, meter), timers: running(), live: live(meter) }).toEqual(before);
  expect(await comeBack()).toEqual(first);
  expect(before.live).toEqual(['/']);
  expect(ann.device.watchers.size).toBe(0);
}, 150_000);

test('on Android, nine map cards opened, closed and left behind keep no Back button listener', async () => {
  const { ann, ben, meter } = await atWork('Feed cat', undefined, 'android');
  await paidGig(ben, 'Ben needs a ladder');
  await ann.tap('Map');
  await ann.sees(/gigs? within/);
  const before = meter.back.size;
  for (let i = 0; i < 9; i++) {
    await ann.tap(PIN);
    await ann.sees('Ben needs a ladder');
    expect(meter.back.size).toBe(before + 1);
    if (i % 3 === 0) await ann.back();
    else if (i % 3 === 1) await ann.tap('Close');
    else {
      await ann.tap('Profile');
      await ann.tap('Map');
      await ann.tap('Close');
    }
    await ann.doesNotSee('Ben needs a ladder');
  }
  expect(meter.back.size).toBe(before);
}, 120_000);

test('switching tabs quickly on a slow network does not pile up loads of the same thing', async () => {
  const network = await Network.start();
  try {
    const { ann, meter } = await atWork('Sweep yard', network);
    await round(ann, 'Sweep yard');
    await quiet(meter);
    meter.peak.clear();
    network.delayMs = 1500;
    for (let i = 0; i < 20; i++) {
      await ann.tap(['Wallet', 'Map', 'My gigs', 'Profile', 'Nearby'][i % 5]);
      await ann.tap(['Profile', 'Nearby', 'Wallet', 'Map', 'My gigs'][i % 5]);
    }
    // Two at once for each screen; Nearby and Map ask for the same
    const peaks = Object.fromEntries([...meter.peak].filter(([what, n]) => n > (what === 'GET /orders/nearby' ? 4 : 2)));
    network.delayMs = 0;
    await quiet(meter);
    expect(peaks).toEqual({});
  } finally {
    network.stop();
  }
});

// ── Live connections ───────────────────────────────────────────────────

test('four lost connections in an open chat: one socket each for gigs and chat, listeners as before', async () => {
  const network = await Network.start();
  try {
    const { ann, ben, meter } = await atWork('Buy milk', network);
    await openMyGig(ann, 'Buy milk');
    await ann.tap('Chat with Ben');
    await inChat(ann);
    await until(() => meter.sockets.filter((s) => s.connected).length === 2, 'for both sockets');
    const before = { live: live(meter), ...listeners(ann, meter) };
    for (let i = 0; i < 4; i++) {
      network.cut();
      await until(() => meter.sockets.every((s) => !s.connected), 'to notice');
      network.restore();
      await until(() => meter.sockets.filter((s) => s.connected).length === 2, `to reconnect, time ${i + 1}`);
    }
    expect({ live: live(meter), ...listeners(ann, meter) }).toEqual(before);
    expect(before.live).toEqual(['/', '/chat']);
    await ben.tap('My gigs');
    await ann.goBack();
    await ann.goBack();
    expect(live(meter)).toEqual(['/']);
  } finally {
    network.stop();
  }
});

test('five logins on one phone: one socket while logged in, none after, and nothing else piles up', async () => {
  const { ann, meter, email } = await atWork('Ten logins');
  ann.device.pushToken = `ExponentPushToken[${Date.now()}]`;
  await ann.leaveAndReturn();
  await quiet(meter);
  expect((await stored(ann)).keys).toContain('push_token');
  await logOut(ann);
  const outside = { live: live(meter), ...listeners(ann, meter), timers: running() };
  const inside: unknown[] = [];
  const keys: string[][] = [];
  for (let i = 0; i < 5; i++) {
    await logIn(ann, email);
    await ann.sees('Gigs near you');
    await ann.tap('My gigs');
    await ann.sees('Ten logins');
    await quiet(meter);
    inside.push({ live: live(meter), ...listeners(ann, meter) });
    await logOut(ann);
    await quiet(meter);
    keys.push([...(await ann.device.storage.getAllKeys())].sort());
    expect({ live: live(meter), ...listeners(ann, meter), timers: running() }).toEqual(outside);
  }
  for (const each of inside) expect(each).toEqual(inside[0]);
  expect((inside[0] as any).live).toEqual(['/']);
  expect(outside.live).toEqual([]);
  expect(keys).toEqual(Array(5).fill(['installed', 'notifications_asked']));
  expect(ann.device.keychain.size).toBe(0);
}, 120_000);

test('a login ended elsewhere while in a chat with sharing on leaves no socket, watch, timer or request', async () => {
  const { ann, meter, email, location } = await atWork('Ended login');
  await ann.toggle('Share my location');
  await until(() => ann.device.watchers.size === 1, 'for the watch');
  await openMyGig(ann, 'Ended login');
  await ann.tap('Chat with Ben');
  await inChat(ann);
  const { phone: other } = metered('Ann');
  other.device.location = location;
  await other.openApp();
  await logIn(other, email);
  await other.sees('Gigs near you');
  await other.tap('Profile');
  await other.tap('Change password');
  await other.type('Current password', PASSWORD);
  await other.type('New password', 'Rainy456day');
  await other.type('Confirm new password', 'Rainy456day');
  await other.tap('Save changes');
  await other.answer('Changes saved');
  await ann.answer('Please log in again');
  await ann.sees('New to PinGig?');
  await quiet(meter);
  // The pause before coming back after the server hangs up is two seconds
  await sleep(2500);
  expect({ live: live(meter), watches: ann.device.watchers.size, timers: running() }).toEqual({ live: [], watches: 0, timers: [] });
  const emitted = await since(meter.emits, async () => {
    expect(await since(meter.requests, async () => {
      await ann.leaveAndReturn();
      await sleep(2500);
    })).toEqual([]);
  });
  expect(emitted).toEqual([]);
});

// ── Redraws ────────────────────────────────────────────────────────────

test('steps too small to matter redraw no map pin and no row of the list', async () => {
  const { ann, meter, location } = await atWork('Small steps');
  await ann.toggle('Share my location');
  await quiet(meter);
  const walk = async () => {
    for (let i = 1; i <= 10; i++) await ann.walkTo({ ...location, latitude: location.latitude + (i % 2) * 0.00005 });
  };
  const rows = meter.rowDraws;
  // The counter does count: the gig's row is drawn in My gigs
  await ann.tap('My gigs');
  await ann.sees('Small steps');
  expect(meter.rowDraws).toBeGreaterThan(rows);
  await ann.tap('Nearby');
  await quiet(meter);
  const settled = meter.rowDraws;
  await walk();
  expect(meter.rowDraws - settled).toBe(0);
  await ann.tap('Map');
  await ann.sees(/gigs? within/);
  await quiet(meter);
  const pins = meter.pinDraws;
  await walk();
  expect(meter.pinDraws - pins).toBe(0);
});

test('a poll that brings nothing new does not redraw the map pins', async () => {
  const { ann, ben, meter, location } = await atWork('Same pins');
  for (let i = 0; i < 3; i++) {
    ben.device.location = { ...location, latitude: location.latitude + 0.002 * (i + 1) };
    await paidGig(ben, `Extra ${i}`);
  }
  await ann.tap('Map');
  await ann.sees('3 gigs within 2 km');
  await quiet(meter);
  const drawn = meter.pinDraws;
  const asked = await since(meter.requests, () => sleep(10_500));
  expect(asked).toEqual(['GET /orders/nearby']);
  expect(meter.pinDraws - drawn).toBe(0);
});

// ── GPS ────────────────────────────────────────────────────────────────

test('GPS: one exact position for the list, none for Wallet, Profile, My gigs, a gig or a chat, and no watch', async () => {
  const { ann, meter } = await atWork('GPS use');
  const asked: Record<string, unknown> = {};
  const on = async (screen: string, go: () => Promise<unknown>) => {
    asked[screen] = (await since(meter.gps, go)).map((g) => `${g.kind} ${g.accuracy}`);
  };
  await ann.tap('Profile');
  await on('Nearby', async () => { await ann.tap('Nearby'); await quiet(meter); });
  await on('My gigs', async () => { await ann.tap('My gigs'); await quiet(meter); });
  await on('Wallet', async () => { await ann.tap('Wallet'); await quiet(meter); });
  await on('Profile', async () => { await ann.tap('Profile'); await quiet(meter); });
  await on('gig and chat', async () => {
    await openMyGig(ann, 'GPS use');
    await ann.tap('Chat with Ben');
    await inChat(ann);
  });
  expect(asked).toEqual({ Nearby: ['once 4'], 'My gigs': [], Wallet: [], Profile: [], 'gig and chat': [] });
  expect(ann.device.watchers.size).toBe(0);
});

test('sharing on: one watch however often screens change, and silence while the phone lies still', async () => {
  const { ann, meter, location } = await atWork('Sharing on');
  await ann.toggle('Share my location');
  await until(() => ann.device.watchers.size === 1, 'for the watch');
  await round(ann, 'Sharing on');
  await ann.tap('My gigs');
  expect(ann.device.watchers.size).toBe(1);
  expect(meter.gps.filter((g) => g.kind === 'watch' && g.accuracy === 4)).toEqual([
    { kind: 'watch', accuracy: 4, timeInterval: 5000, distanceInterval: 10 },
  ]);
  // Standing still: nothing to say for ten minutes
  await sleep(5500);
  expect(await since(meter.emits, () => sleep(4000))).toEqual([]);
  expect(running().filter((timer) => !timer.includes('(600000 ms)'))).toEqual([]);
  await ann.tap('Nearby');
  await ann.toggle('Share my location');
  await quiet(meter);
  expect({ watches: ann.device.watchers.size, timers: running() }).toEqual({ watches: 0, timers: [] });
});

test('walking with sharing on over a slow connection, the server hears at most once in five seconds', async () => {
  const network = await Network.start();
  try {
    const { ann, meter, location } = await atWork('Slow walk', network);
    await ann.toggle('Share my location');
    await until(() => ann.device.watchers.size === 1, 'for the watch');
    await until(() => meter.emits.includes('update_location'), 'for the first report');
    // Long enough for the next position to be due
    await sleep(5500);
    network.delayMs = 1000;
    const from = Date.now();
    const sent = await since(meter.emits, async () => {
      // All within two seconds, while the first report is still unanswered
      for (let i = 1; i <= 8; i++) await ann.walkTo({ ...location, latitude: location.latitude + i * 0.0001 });
    });
    expect(Date.now() - from).toBeLessThan(5000);
    expect(sent.filter((e) => e === 'update_location')).toHaveLength(1);
  } finally {
    network.stop();
  }
});

test('logged out with sharing on and the map visited: no watch, no timer, no GPS asked again', async () => {
  const { ann, meter, location } = await atWork('Log out sharing');
  await ann.toggle('Share my location');
  await until(() => ann.device.watchers.size === 1, 'for the watch');
  await ann.tap('Map');
  await ann.sees(/gigs? within/);
  await logOut(ann);
  await quiet(meter);
  const gps = await since(meter.gps, async () => {
    const asked = await since(meter.requests, async () => {
      await ann.walkTo({ ...location, latitude: location.latitude + 0.01 });
      await ann.leaveAndReturn();
      await sleep(3000);
    });
    expect(asked).toEqual([]);
  });
  expect({ gps, watches: ann.device.watchers.size, timers: running(), live: live(meter) }).toEqual({
    gps: [],
    watches: 0,
    timers: [],
    live: [],
  });
});

// ── Storage ────────────────────────────────────────────────────────────

const stored = async (phone: Phone) => {
  const keys: string[] = [...(await phone.device.storage.getAllKeys())].sort();
  const size = (await Promise.all(keys.map(async (k) => (await phone.device.storage.getItem(k))?.length ?? 0))).reduce((a, b) => a + b, 0);
  return { keys, size };
};

test('ten gigs and sixty messages later, the phone keeps no more than after the first', async () => {
  const { ann, ben, meter } = await atWork('First chat');
  await openMyGig(ann, 'First chat');
  await ann.tap('Chat with Ben');
  await inChat(ann);
  await chat(ann, 'Message 0');
  await ann.sees('Message 0');
  await quiet(meter);
  await sleep(500);
  const before = await stored(ann);
  for (let i = 1; i <= 60; i++) await chat(ann, `Message ${i}`);
  await ann.sees('Message 60');
  await ann.goBack();
  await ann.goBack();
  for (let i = 0; i < 9; i++) await finishedGig(ann, ben, `Gig number ${i}`, 10);
  await ann.tap('Wallet');
  await ann.tap('My gigs');
  await ann.tap('Nearby');
  await quiet(meter);
  await sleep(1000);
  expect(await stored(ann)).toEqual(before);
  expect(running()).toEqual([]);
}, 150_000);

test('logging out offline with a message still unsent and sharing switched off leaves nothing of theirs', async () => {
  const network = await Network.start();
  try {
    const { ann, meter } = await atWork('Leave nothing', network);
    await ann.toggle('Share my location');
    await ann.toggle('Share my location');
    // Loaded once, so that it can be left without a connection
    await ann.tap('Profile');
    await ann.sees('Save changes');
    await openMyGig(ann, 'Leave nothing');
    await ann.tap('Chat with Ben');
    await inChat(ann);
    network.cut();
    await chat(ann, 'This never leaves');
    await sleep(200);
    expect((await stored(ann)).keys).toContain('unsent_messages');
    await ann.goBack();
    await ann.goBack();
    await logOut(ann);
    // The message is given up after eight seconds
    await ann.answer('Message not sent');
    network.restore();
    await quiet(meter);
    expect((await stored(ann)).keys).toEqual(['installed', 'notifications_asked']);
    expect(ann.device.keychain.size).toBe(0);
    expect({ live: live(meter), watches: ann.device.watchers.size, timers: running() }).toEqual({ live: [], watches: 0, timers: [] });
  } finally {
    network.stop();
  }
});
