/**
 * Random days of looking for gigs: walking about, other distances, the list and the map in turns,
 * slow and failed answers that overtake each other, location taken away and given back, the app
 * closed, while gigs come, go and are reworded. Once things are quiet, the list and the map each
 * show what the server has around where the phone is, within the distance chosen there, and say so.
 * SEEDS=7 STEPS=40 replays one.
 */
import { database, phoneFor, ServerTrouble } from './support';
import { newcomer, somewhere } from './support/people';
import { PIN } from './support/pin';
import { paidGig } from './support/seed';

const SEEDS: number[] = String(process.env.SEEDS || '2,5').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 18);
/** Two rounds of the map's asking, and some. */
const PATIENCE_MS = 30_000;
const DISTANCES: Array<[string, number]> = [['500 m', 500], ['1 km', 1000], ['2 km', 2000], ['5 km', 5000], ['10 km', 10000]];
const NEARBY = /^GET \/orders\/nearby/;

jest.setTimeout(240_000);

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

const servers: ServerTrouble[] = [];
afterEach(() => servers.splice(0).forEach((each) => each.stop()));

async function days(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T,>(of: readonly T[]) => of[Math.floor(r() * of.length)];
  const home = somewhere();
  /** Mostly around the corner, sometimes across town. */
  const around = () => {
    const far = pick([0.003, 0.01, 0.03, 0.08]);
    return { latitude: home.latitude + (r() - 0.5) * far, longitude: home.longitude + (r() - 0.5) * far };
  };
  const server = await ServerTrouble.start();
  servers.push(server);
  const poster = await newcomer(phoneFor('Pam'), home);
  const ann = await newcomer(phoneFor('Ann', server), home);
  const chosen = { Nearby: 1000, Map: 2000 };
  type Tab = keyof typeof chosen;
  let tab: Tab = 'Nearby';
  let isDown = false;
  let count = 0;
  const open: Array<{ id: string; title: string }> = [];

  const go = async (to: Tab) => {
    await ann.tap(to);
    tab = to;
  };
  const calm = () => {
    for (const { title, message } of ann.news()) log.push(`   reads "${title}": ${message}`);
    ann.putAway();
  };

  const moves: Record<string, () => Promise<unknown>> = {
    async walk() {
      const spot = around();
      log.push(`   ${((spot.latitude - home.latitude) * 111.2).toFixed(2)} km north, ${((spot.longitude - home.longitude) * 111.2).toFixed(2)} east`);
      await ann.walkTo(spot);
    },
    async tab() {
      await go(tab === 'Map' ? 'Nearby' : 'Map');
      log.push(`   ${tab}`);
    },
    async distance() {
      const [label, metres] = pick(DISTANCES);
      if (!ann.buttons().includes(label)) return;
      log.push(`   ${label}`);
      await ann.tap(label);
      chosen[tab] = metres;
    },
    async post() {
      // A list draws ten rows, and the next ones only as it is scrolled
      if (open.length === 10) return moves.takeBack();
      const title = `Job ${++count}`;
      poster.device.location = around();
      open.push({ id: await paidGig(poster, title), title });
      log.push(`   ${title}`);
    },
    async takeBack() {
      if (!open.length) return;
      const [gig] = open.splice(Math.floor(r() * open.length), 1);
      log.push(`   ${gig.title}`);
      await poster.call('post', `/orders/${gig.id}/cancel`);
      // They cancel more here than the server allows in a day
      database('UPDATE orders SET "paidCancelAt" = NULL WHERE id = $1', [gig.id]);
    },
    async reword() {
      if (!open.length) return;
      const gig = pick(open);
      const title = `Job ${++count}`;
      log.push(`   ${gig.title} is ${title}`);
      await poster.call('put', `/orders/${gig.id}`, { title });
      gig.title = title;
    },
    /** The next few answers come late, each by another while. */
    async slow() {
      for (let i = 0; i < 4; i++) server.on(NEARBY, { delayMs: Math.floor(r() * 4000) });
    },
    async down() {
      isDown = !isDown;
      log.push(`   ${isDown ? 'down' : 'up'}`);
      if (isDown) server.on(/./, { status: 502, times: 1000 });
      else server.calm();
    },
    async location() {
      const { device } = ann;
      log.push(`   ${device.locationAllowed ? 'taken away' : 'allowed'}`);
      await ann.goTo('background');
      device.locationAllowed = !device.locationAllowed;
      device.watchers.clear();
      await ann.goTo('active');
    },
    async pocket() {
      await ann.goTo('background');
      if (r() < 0.5) await moves.walk();
      await ann.goTo('active');
    },
    async pull() {
      if (tab === 'Nearby' && ann.device.locationAllowed && !isDown) await ann.pullToRefresh();
    },
    async restart() {
      await ann.closeApp();
      await ann.openApp();
      tab = 'Nearby';
      Object.assign(chosen, { Nearby: 1000, Map: 2000 });
    },
  };

  const truth = async (radius: number): Promise<string[]> => {
    const { latitude, longitude } = ann.device.location;
    const { orders } = await ann.call('get', `/orders/nearby?latitude=${latitude}&longitude=${longitude}&radius=${radius}`);
    return orders.map((o: { title: string }) => o.title).sort();
  };
  const label = (metres: number) => DISTANCES.find(([, each]) => each === metres)![0];
  const wrong = (want: string[]) => {
    const lines = ann.lines();
    if (tab === 'Nearby') {
      const shown = lines.filter((line) => /^Job \d+$/.test(line)).sort();
      if (shown.join() !== want.join()) return `the list shows [${shown}], not [${want}]`;
      if (!want.length && !lines.includes(`No gigs within ${label(chosen.Nearby)}`)) return "doesn't say that there is nothing";
      if (lines.some((line) => line.startsWith("Couldn't refresh"))) return 'says that it is old';
      return;
    }
    const names = ann.elements().map((n) => (n.props.onClick && n.props.accessibilityLabel) || '').filter((name) => PIN.test(name));
    const pins = names.map((name) => name.replace('Gig: ', '')).sort();
    if (!names.some((name) => /gigs here/.test(name)) && pins.join() !== want.join()) return `the map shows [${pins}], not [${want}]`;
    const line = `${want.length} gig${want.length === 1 ? '' : 's'} within ${label(chosen.Map)}`;
    if (!lines.includes(line)) return `doesn't say "${line}"`;
  };
  const check = async () => {
    isDown = false;
    server.calm();
    if (!ann.device.locationAllowed) await moves.location();
    log.push('   all is well again');
    for (let i = 0; i < 2; i++) {
      // Opened anew: what came and went meanwhile isn't announced to an open list
      await go(tab === 'Map' ? 'Nearby' : 'Map');
      calm();
      const want = await truth(chosen[tab]);
      const end = Date.now() + PATIENCE_MS;
      while (wrong(want) && Date.now() < end) await ann.rest();
      const problem = wrong(want);
      if (problem) throw new Error(`${tab}, ${label(chosen[tab])}: ${problem}\n${ann.lines().join('\n')}`);
      // And it stays that way: an old answer may still be on its way
      for (let j = 0; j < 12; j++) await ann.rest();
      if (wrong(want)) throw new Error(`${tab}, ${label(chosen[tab])}, later: ${wrong(want)}\n${ann.lines().join('\n')}`);
    }
  };

  for (let i = 0; i < 3; i++) await moves.post();
  const names = [...Object.keys(moves), 'walk', 'walk', 'tab', 'distance', 'distance', 'slow', 'post'];
  for (let i = 0; i < STEPS; i++) {
    const what = pick(names);
    log.push(`${i}. ${what}`);
    await moves[what]();
    calm();
    if (r() < 0.2) await check();
  }
  await check();
}

test.each(SEEDS)('looking for gigs, days %d', async (seed) => {
  const log: string[] = [];
  try {
    await days(seed, log);
  } catch (error: any) {
    // Not the error itself: one of a request can't be passed on to Jest
    throw new Error(`seed ${seed}\n${log.join('\n')}\n${error.stack ?? error.message}`);
  }
});
