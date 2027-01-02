/**
 * Random days of the switches around "Alerts for new gigs": the switch itself, location and
 * notifications allowed or not in Settings, walking, no signal, closed apps, and two people
 * taking turns on two phones. Once the signal is back, the server must know exactly what it
 * may: where to send their news, and where they are only while they want alerts.
 * SEEDS=7 STEPS=40 replays one.
 */
import { database, Network, phoneFor, type Phone } from './support';
import { emailFor, logIn, logOut, newcomer, somewhere } from './support/people';

const SEEDS: number[] = String(process.env.SEEDS || '1,2,3').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 20);
/** Longer than the app waits before it tries something again. */
const PATIENCE_MS = 35_000;
const SWITCH = 'Alerts for new gigs';

interface Seat {
  phone: Phone;
  net: Network;
  push: string;
  who: string | null;
  wants: boolean;
  isOnline: boolean;
}

function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const nets: Network[] = [];
afterEach(() => nets.splice(0).forEach((net) => net.stop()));

async function days(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T,>(of: readonly T[]) => of[Math.floor(r() * of.length)];
  const home = somewhere();
  const people: string[] = [];
  const seats: Seat[] = [];
  for (const name of ['Ann', 'Ben']) {
    const net = await Network.start();
    nets.push(net);
    const phone = phoneFor(name, net);
    const push = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
    phone.device.pushToken = push;
    const email = emailFor(name);
    await newcomer(phone, home, email);
    people.push(email);
    seats.push({ phone, net, push, who: email, wants: true, isOnline: true });
  }
  /** Logged out of a phone without notifications: the server erases where they were by itself, a day later. */
  const unheard = new Set<string>();
  /**
   * Logged in where location is refused: what the server still knows may be from another phone of
   * theirs, so this one leaves it alone until it has said something itself. It is used for a day.
   */
  const fromElsewhere = new Set<string>();
  const inSettings = async ({ phone }: Seat, change: () => void) => {
    await phone.goTo('background');
    change();
    await phone.goTo('active');
  };

  const stands = ({ phone }: Seat) => {
    try {
      return phone.isOn(SWITCH);
    } catch {
      return null;
    }
  };

  /** Opened without a signal, or without a place to look around, there is no list yet, and no switch. */
  const hasNoList = (s: Seat) => stands(s) === null && (!s.isOnline || !s.phone.device.locationAllowed);

  const moves: Record<string, (s: Seat) => Promise<unknown> | undefined> = {
    async alerts(s) {
      if (!s.who || hasNoList(s)) return;
      await s.phone.toggle(SWITCH);
      s.wants = !s.wants;
      log.push(`   ${s.wants ? 'on' : 'off'}`);
    },
    async location(s) {
      const { device } = s.phone;
      log.push(`   ${device.locationAllowed ? 'taken away' : 'allowed'}`);
      await inSettings(s, () => {
        device.locationAllowed = !device.locationAllowed;
        device.watchers.clear();
      });
    },
    async notifications(s) {
      const { device } = s.phone;
      log.push(`   ${device.notificationsAllowed ? 'taken away' : 'allowed'}`);
      await inSettings(s, () => void (device.notificationsAllowed = !device.notificationsAllowed));
    },
    async walk(s) {
      await s.phone.walkTo({ latitude: home.latitude + r() * 0.05, longitude: home.longitude + r() * 0.05 });
      if (s.who) await s.phone.pullToRefresh();
    },
    async signal(s) {
      s.isOnline = !s.isOnline;
      log.push(`   ${s.isOnline ? 'back' : 'gone'}`);
      if (s.isOnline) s.net.restore();
      else s.net.cut();
    },
    async person(s) {
      if (s.who) {
        log.push('   logs out');
        if (!s.phone.device.notificationsAllowed) unheard.add(s.who);
        else unheard.delete(s.who);
        await s.phone.tap('Profile');
        if (!s.isOnline && (await s.phone.dialogSays("Couldn't load your profile"))) await s.phone.answer("Couldn't load your profile");
        await logOut(s.phone);
        Object.assign(s, { who: null, wants: true });
        return;
      }
      if (!s.isOnline) return;
      const who = pick(people.filter((email) => seats.every((x) => x.who !== email)));
      log.push(`   ${who} logs in`);
      await logIn(s.phone, who);
      await s.phone.sees('Gigs near you');
      if (!s.phone.device.locationAllowed) fromElsewhere.add(who);
      Object.assign(s, { who, wants: true });
    },
    async restart(s) {
      await s.phone.closeApp();
      await s.phone.openApp();
    },
    async pocket(s) {
      await s.phone.leaveAndReturn();
    },
  };

  /** What the server should know of this person, or null while that can't be told. */
  const expected = (email: string) => {
    const s = seats.find((x) => x.who === email);
    if (!s) return seats.every((x) => x.isOnline) ? { push: null, at: null } : null;
    if (!s.isOnline) return null;
    const { notificationsAllowed, locationAllowed, location } = s.phone.device;
    return { push: notificationsAllowed ? s.push : null, at: s.wants && locationAllowed ? location : null };
  };
  const check = async () => {
    for (const email of people) {
      const want = expected(email);
      if (!want) continue;
      const wrong = () => {
        const [row] = database('SELECT "expoPushToken" AS push, "lastLatitude"::float AS lat, "lastLongitude"::float AS lng FROM users WHERE email = $1', [email]) as any[];
        if (row.push !== want.push) return `news goes to ${row.push}, not ${want.push}`;
        if (!want.at && unheard.has(email) && seats.every((x) => x.who !== email)) return;
        if (!want.at && fromElsewhere.has(email)) return;
        if (!want.at !== (row.lat === null)) return `the server ${want.at ? "doesn't know" : 'still knows'} where they are`;
        // Some 50 metres
        if (want.at && Math.abs(row.lat - want.at.latitude) + Math.abs(row.lng - want.at.longitude) > 0.0005) return 'the server thinks they are elsewhere';
      };
      const end = Date.now() + PATIENCE_MS;
      while (wrong() && Date.now() < end) {
        for (const { phone } of seats) await phone.rest();
      }
      if (wrong()) throw new Error(`${email}: ${wrong()}`);
      if (want.at) fromElsewhere.delete(email);
    }
    for (const s of seats) {
      if (!s.who || hasNoList(s)) continue;
      await s.phone.until(() => stands(s) === s.wants, `for the switch to be ${s.wants ? 'on' : 'off'}`);
    }
  };

  const names = [...Object.keys(moves), 'alerts', 'person', 'signal'];
  for (let i = 0; i < STEPS; i++) {
    const s = pick(seats);
    if (s.who) await s.phone.goHome();
    const what = pick(names);
    log.push(`${i}. ${s.phone.owner}'s phone: ${what}`);
    await moves[what](s);
    // Sometimes the next thing comes before the last one has settled
    if (r() < 0.3) continue;
    for (const x of seats) if (x.who) await x.phone.goHome();
    await check();
  }
  for (const s of seats) {
    s.net.restore();
    s.isOnline = true;
    if (s.who) await s.phone.goHome();
  }
  await sleep(200);
  await check();
}

test.each(SEEDS)('alerts on and off, days %d', async (seed) => {
  const log: string[] = [];
  try {
    await days(seed, log);
  } catch (error: any) {
    // Not the error itself: one of a request can't be passed on to Jest
    throw new Error(`seed ${seed}\n${log.join('\n')}\n${error.stack ?? error.message}`);
  }
});
