/**
 * Random days on the Profile tab: another name and another distance for alerts, typed on one
 * phone while they also change on another, answers that get lost, other tabs, the app away or
 * killed. What was typed is saved or still there, saving never touches what wasn't changed here,
 * and once nothing is being typed the page says what the server says. SEEDS=7 STEPS=40 replays one.
 */
import type { ReactTestInstance } from 'react-test-renderer';
import { phoneFor, type Phone } from './support';
import { Faulty, type Fault } from './support/faults';
import { newcomer } from './support/people';

const SEEDS: number[] = String(process.env.SEEDS || '1,2,3').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 24);
const DISTANCES: Record<string, number> = { '500 m': 500, '1 km': 1000, '2 km': 2000, '5 km': 5000 };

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

const connections: Faulty[] = [];
afterEach(() => connections.splice(0).forEach((each) => each.stop()));

interface Profile {
  name: string;
  notificationRadius: number;
}
type Field = keyof Profile;
const ALL: Field[] = ['name', 'notificationRadius'];

async function days(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T,>(of: readonly T[]) => of[Math.floor(r() * of.length)];
  const line = await Faulty.start();
  connections.push(line);
  const ann: Phone = await newcomer(phoneFor('Ann', line));
  let count = 0;
  /** Changed here, and not saved yet. */
  let typed: Partial<Profile> = {};
  /** An answer was lost, so nobody here can know what the server has until the page asks again. */
  let isUnsure = false;
  let isOnline = true;
  /** Saved here without hearing of it. Once the other phone changes it, this page may go on offering it. */
  let landed: Partial<Profile> = {};

  const stored = async (): Promise<Profile> => {
    const wasOnline = isOnline;
    if (!wasOnline) line.restore();
    const { user } = await ann.call('get', '/users/me');
    if (!wasOnline) line.cut();
    return { name: user.name, notificationRadius: user.notificationRadius ?? 2000 };
  };
  const wordsIn = (node: ReactTestInstance): string => node.children.map((child) => (typeof child === 'string' ? child : wordsIn(child))).join('');
  const shown = (): Partial<Profile> => {
    const chosen = ann.elements().find(({ props }) => props.accessibilityRole === 'radio' && props.accessibilityState?.checked);
    const label = chosen ? wordsIn(chosen) : '';
    return {
      name: ann.elements().find(({ props }) => props.accessibilityLabel === 'Name' && props.onChangeText)?.props.value,
      notificationRadius: DISTANCES[label],
    };
  };
  const calm = () => {
    for (const { title, message } of ann.news()) log.push(`   reads "${title}": ${message}`);
    ann.putAway();
  };
  /** What couldn't be loaded can be said at any moment. */
  const turnTo = async (tab: string) => {
    calm();
    await ann.tap(tab).catch(async (error) => {
      if (!ann.device.dialogs.length) throw error;
      calm();
      await ann.tap(tab);
    });
  };
  /** False if it was never loaded and can't be now. */
  const open = async () => {
    await turnTo('Profile');
    await ann.until(() => ann.reads('Delete account') || ann.reads('Try again'), 'for the page');
    for (let i = 0; i < 3; i++) await ann.rest();
    calm();
    return shown().name !== undefined;
  };

  const moves: Record<string, () => Promise<unknown>> = {
    async name() {
      const name = `Ann ${++count}`;
      log.push(`   ${name}`);
      if (!(await open())) return;
      await ann.type('Name', name);
      typed.name = name;
    },
    async distance() {
      const label = pick(Object.keys(DISTANCES));
      log.push(`   ${label}`);
      if (!(await open())) return;
      await ann.tap(label);
      typed.notificationRadius = DISTANCES[label];
    },
    async save() {
      if (!(await open())) return;
      if (isOnline && r() < 0.5) line.next = pick<Fault>(['lost', 'lost', '502', '502 late', 'slow']);
      const before = await stored();
      log.push(`   ${JSON.stringify(typed)} over ${JSON.stringify(before)}${line.next ? `, next answer: ${line.next}` : ''}`);
      await ann.tap('Save changes');
      await ann.until(() => ann.device.dialogs.length > 0, 'for word of the changes');
      line.next = null;
      const isSaved = ann.device.dialogs[0].title === 'Changes saved';
      calm();
      const after = await stored();
      for (const field of ALL) {
        if (typed[field] === undefined && !isUnsure && after[field] !== before[field] && after[field] !== landed[field]) {
          throw new Error(`the ${field} was "${before[field]}" and nobody changed it here, but now it is "${after[field]}"`);
        }
        if (isSaved && typed[field] !== undefined && after[field] !== typed[field]) throw new Error(`saved, but the ${field} is "${after[field]}", not "${typed[field]}"`);
        if (typed[field] !== undefined && shown()[field] !== typed[field]) throw new Error(`the page lost the ${field}: "${shown()[field]}", not "${typed[field]}"`);
      }
      if (isSaved) typed = {};
      if (isSaved) landed = {};
      isUnsure = !isSaved;
    },
    async elsewhere() {
      if (!isOnline) return;
      const change: Partial<Profile> = r() < 0.5 ? { name: `Ann ${++count} elsewhere` } : { notificationRadius: pick(Object.values(DISTANCES)) };
      log.push(`   ${JSON.stringify(change)}`);
      await ann.call('patch' as 'put', '/users/me', change);
      // Until the page asks again it can't know
      await moves.pocket();
    },
    async tab() {
      await turnTo(pick(['Nearby', 'My gigs', 'Wallet']));
    },
    async pocket() {
      await ann.leaveAndReturn();
    },
    async signal() {
      isOnline = !isOnline;
      log.push(`   ${isOnline ? 'back' : 'gone'}`);
      if (isOnline) line.restore();
      else line.cut();
    },
    async kill() {
      if (!isOnline) await moves.signal();
      await ann.closeApp();
      await ann.openApp();
      await ann.sees('Gigs near you');
      typed = {};
      landed = {};
      isUnsure = false;
    },
  };

  const check = async () => {
    if (!isOnline) await moves.signal();
    log.push('   quiet');
    await turnTo('Nearby');
    await open();
    const really = await stored();
    const want = { ...really, ...typed };
    const isRight = () => ALL.every((field) => shown()[field] === want[field] || (landed[field] !== undefined && shown()[field] === landed[field]));
    await ann.until(isRight, '').catch(() => undefined);
    for (let i = 0; i < 8; i++) await ann.rest();
    if (!isRight()) throw new Error(`the page says ${JSON.stringify(shown())}, not ${JSON.stringify(want)}`);
    isUnsure = false;
  };

  await open();
  const names = [...Object.keys(moves), 'name', 'distance', 'save', 'save', 'save', 'elsewhere'];
  for (let i = 0; i < STEPS; i++) {
    const what = pick(names);
    log.push(`${i}. ${what}`);
    await moves[what]();
    calm();
    // Got there although nobody heard, or picked just what it was: from now on the page follows the server
    const really = await stored();
    for (const field of ALL) {
      if (typed[field] !== undefined) delete landed[field];
      if (really[field] !== typed[field]) continue;
      if (isUnsure) Object.assign(landed, { [field]: typed[field] });
      delete typed[field];
    }
    if (r() < 0.25) await check();
  }
  await check();
}

test.each(SEEDS)('a profile changed on two phones, days %d', async (seed) => {
  const log: string[] = [];
  try {
    await days(seed, log);
  } catch (error: any) {
    // Not the error itself: one of a request can't be passed on to Jest
    throw new Error(`seed ${seed}\n${log.join('\n')}\n${error.stack ?? error.message}`);
  }
});
