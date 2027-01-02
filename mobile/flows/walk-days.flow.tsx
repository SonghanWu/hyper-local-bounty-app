/**
 * Random days of the two people of a gig walking about, with two gigs taken, dropped, finished and
 * held up between them, no signal, and the app put away or closed. "You are far from this gig" must
 * come to whoever shares their location and leaves a gig they were at, and must not stay in the
 * phone's list once they are back or the gig is over. SEEDS=7 STEPS=40 replays one.
 */
import { database, Network, phoneFor, type Phone } from './support';
import { newcomer, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const SEEDS: number[] = String(process.env.SEEDS || '1,2').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 26);
const SWITCH = 'Share my location';

type Spot = { latitude: number; longitude: number };
const north = ({ latitude, longitude }: Spot, meters: number) => ({ latitude: latitude + meters / 111_200, longitude });
const apart = (a: Spot, b: Spot) => Math.abs(a.latitude - b.latitude) * 111_200;

/** A warning about one gig comes at most every five minutes: every walk takes six, on the phone's clock. */
const realNow = Date.now.bind(Date);
let ahead = 0;
beforeAll(() => void jest.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead));

interface Seat {
  phone: Phone;
  net: Network;
  isOnline: boolean;
  shares: boolean;
  /** Gigs it was at when all was quiet and it was sharing, so that leaving them is news. */
  wasAt: Set<string>;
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

const nets: Network[] = [];
afterEach(() => nets.splice(0).forEach((net) => net.stop()));

async function days(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T,>(of: readonly T[]) => of[Math.floor(r() * of.length)];
  const home = somewhere();
  const seats: Seat[] = [];
  for (const name of ['Ann', 'Ben']) {
    const net = await Network.start();
    nets.push(net);
    seats.push({ phone: await newcomer(phoneFor(name, net), home), net, isOnline: true, shares: false, wasAt: new Set() });
  }
  const [ann, ben] = seats;
  await setUpPayouts(ben.phone);
  const gigs: Array<{ id: string; title: string; spot: Spot }> = [];

  const row = (id: string) =>
    database(
      `SELECT status, "doneAt" IS NOT NULL AS done, "cancelRequestedAt" IS NOT NULL AS asked,
              ("disputedAt" IS NOT NULL OR "cancelDeclinedAt" IS NOT NULL) AS held FROM orders WHERE id = $1`,
      [id],
    )[0] as unknown as { status: string; done: boolean; asked: boolean; held: boolean };
  /** Both still have to be there. */
  const isOn = (id: string) => {
    const { status, done, asked, held } = row(id);
    return status === 'ACCEPTED' && !done && !asked && !held;
  };
  const atHome = async (s: Seat) => {
    await s.phone.goHome();
    // Opened without a signal it can't be, and has no switch
    if (s.isOnline) await s.phone.until(() => s.phone.buttons().includes('Post a gig'), 'for the home screen to be ready');
  };

  const moves: Record<string, (s: Seat) => Promise<unknown> | undefined> = {
    async walk(s) {
      const near = gigs.filter(({ id }) => isOn(id)).map(({ spot }) => spot);
      const from = pick(near.length ? near : [home]);
      const meters = pick([0, 100, 400, 700, 900]);
      const spot = north(from, meters);
      log.push(`   to ${Math.round(apart(spot, home))} m`);
      ahead += 6 * 60_000;
      await s.phone.walkTo(spot);
    },
    async sharing(s) {
      await atHome(s);
      if (!s.isOnline && !s.phone.reads(SWITCH)) return;
      await s.phone.toggle(SWITCH);
      s.shares = !s.shares;
      if (!s.shares) s.wasAt.clear();
      log.push(`   ${s.shares ? 'on' : 'off'}`);
    },
    async signal(s) {
      s.isOnline = !s.isOnline;
      log.push(`   ${s.isOnline ? 'back' : 'gone'}`);
      if (s.isOnline) s.net.restore();
      else s.net.cut();
    },
    async restart(s) {
      await s.phone.closeApp();
      await s.phone.openApp();
      s.shares = false;
      s.wasAt.clear();
    },
    pocket: (s) => s.phone.leaveAndReturn(),
    async gig() {
      if (!ann.isOnline || !ben.isOnline) return;
      const open = gigs.filter(({ id }) => ['PENDING', 'ACCEPTED'].includes(row(id).status));
      if (open.length < 2 && r() < 0.6) {
        const title = `Gig ${gigs.length + 1}`;
        const spot = north(home, pick([0, 1500]));
        const at = ann.phone.device.location;
        ann.phone.device.location = spot;
        const id = await paidGig(ann.phone, title);
        ann.phone.device.location = at;
        await ben.phone.call('post', `/orders/${id}/accept`);
        gigs.push({ id, title, spot });
        log.push(`   ${title} taken, at ${Math.round(apart(spot, home))} m`);
        return;
      }
      if (!open.length) return;
      const { id, title } = pick(open);
      const { status, done, asked, held } = row(id);
      const act = async (who: Seat, path: string, words: string) => {
        log.push(`   ${title} ${words}`);
        await who.phone.call('post', `/orders/${id}/${path}`);
      };
      if (status === 'PENDING') return act(ben, 'accept', 'taken again');
      // Refused, it waits for PinGig
      if (held) return;
      if (asked) return act(ben, `cancel-request/${pick(['approve', 'decline'])}`, 'answered');
      if (done) return act(ann, 'complete', 'confirmed');
      const [who, path, words] = pick([
        [ben, 'mark-done', 'done'],
        [ben, 'cancel', 'dropped'],
        [ann, 'cancel', 'asked to cancel'],
      ] as const);
      return act(who, path, words);
    },
  };

  const warned = ({ phone }: Seat) =>
    phone.device.tray.flatMap((shown) => (typeof shown !== 'string' && shown.identifier.startsWith('far:') ? [shown.identifier.slice(4)] : []));

  const check = async () => {
    for (const s of seats) {
      await atHome(s);
      if (!s.isOnline) continue;
      // What a look at the list does, and what the app does by itself when it is opened again
      await s.phone.tap('My gigs');
      await s.phone.pullToRefresh();
      // On a slow network they wait for the list: a gig the app has not heard of yet it can't watch
      if (process.env.FLOW_LATE_MS) await new Promise((done) => setTimeout(done, 4 * Number(process.env.FLOW_LATE_MS)));
      const here = s.phone.device.location!;
      const who = s.phone.owner;
      await s.phone.until(
        () => warned(s).every((id) => isOn(id) && (!s.shares || apart(here, gigs.find((gig) => gig.id === id)!.spot) > 499)),
        `for ${who}'s phone to take back a warning that is over: ${warned(s).map((id) => gigs.find((gig) => gig.id === id)?.title)}`,
      );
      for (const { id, title, spot } of gigs) {
        const isFar = apart(here, spot) > 501;
        if (!isOn(id) || !s.shares) s.wasAt.delete(id);
        else if (!isFar) s.wasAt.add(id);
        else if (s.wasAt.has(id)) await s.phone.until(() => warned(s).includes(id), `to be warned about ${title}`);
      }
      await atHome(s);
    }
  };

  const names = [...Object.keys(moves), 'walk', 'walk', 'walk', 'walk', 'walk', 'walk', 'gig', 'gig'];
  for (const s of seats) log.push('start'), await moves.sharing(s);
  while (!gigs.length) await moves.gig(ann);
  for (let i = 0; i < STEPS; i++) {
    const s = pick(seats);
    const what = pick(names);
    log.push(`${i}. ${what === 'gig' ? '' : `${s.phone.owner}'s phone: `}${what}`);
    await moves[what](s);
    if (r() < 0.25) continue;
    await check();
  }
  for (const s of seats) {
    s.net.restore();
    s.isOnline = true;
  }
  await check();
}

test.each(SEEDS)('walking about, days %d', async (seed) => {
  const log: string[] = [];
  try {
    await days(seed, log);
  } catch (error: any) {
    // Not the error itself: one of a request can't be passed on to Jest
    throw new Error(`seed ${seed}\n${log.join('\n')}\n${JSON.stringify(error.response?.data) ?? ''} ${error.stack ?? error.message}`);
  }
}, 120_000 + 300 * Number(process.env.FLOW_LATE_MS ?? 0));
