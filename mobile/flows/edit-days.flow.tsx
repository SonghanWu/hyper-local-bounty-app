/**
 * Random days of rewording two gigs, tapped on one phone while the same gigs are reworded on
 * another: answers that get lost, forms closed, tapped notifications that take the screen away,
 * the app killed. What was typed is saved or still in the form, and saving never touches
 * words that weren't changed here. SEEDS=7 STEPS=40 replays one.
 */
import { database, phoneFor, type Phone } from './support';
import { Faulty, type Fault } from './support/faults';
import { newcomer, openMyGig, somewhere } from './support/people';
import { paidGig } from './support/seed';

const SEEDS: number[] = String(process.env.SEEDS || '1,2,3').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 20);
const FIELDS = { title: 'What do you need done?', description: 'Details (optional)' } as const;
type Field = keyof typeof FIELDS;
const ALL = Object.keys(FIELDS) as Field[];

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

interface Gig {
  id: string;
  /** Typed here, and neither saved nor thrown away. */
  typed: Partial<Record<Field, string>>;
}

async function days(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T,>(of: readonly T[]) => of[Math.floor(r() * of.length)];
  const line = await Faulty.start();
  connections.push(line);
  const home = somewhere();
  let ann: Phone = await newcomer(phoneFor('Ann', line), home);
  const gigs: Gig[] = [];
  for (const title of ['First', 'Second']) gigs.push({ id: await paidGig(ann, title), typed: {} });

  let count = 0;
  /** The gig whose page is open, and whether its form is. */
  let at: Gig | null = null;
  const stored = ({ id }: Gig) => database('SELECT title, description FROM orders WHERE id = $1', [id])[0] as Record<Field, string>;
  const field = (name: Field): string | undefined =>
    ann.elements().find(({ props }) => props.accessibilityLabel === FIELDS[name] && props.onChangeText !== undefined)?.props.value;
  const isFormOpen = () => field('title') !== undefined;
  const calm = () => {
    for (const { title, message } of ann.news()) log.push(`   reads "${title}": ${message}`);
    ann.putAway();
  };
  const naps = async (times: number) => {
    for (let i = 0; i < times; i++) await ann.rest();
  };
  const shows = async (gig: Gig) => {
    const { title } = stored(gig);
    await ann.until(() => !isFormOpen() && ann.canGoBack() && ann.reads(title), `for the page of "${title}"`);
    await naps(3);
  };
  const visit = async (gig: Gig) => {
    if (isFormOpen()) await moves.close();
    await ann.goHome();
    await openMyGig(ann, stored(gig).title);
    at = gig;
    await shows(gig);
  };
  /** What the form shows: what was typed, and otherwise what the gig says. */
  const check = (gig: Gig) => {
    for (const name of ALL) {
      const want = gig.typed[name] ?? stored(gig)[name] ?? '';
      if (field(name) !== want) throw new Error(`the form's ${name} says "${field(name)}", not "${want}"`);
    }
  };
  const openForm = async () => {
    // Opened anew: this phone isn't told of what they do on another
    if (!isFormOpen() || !at) {
      await visit(at ?? pick(gigs));
      await ann.tap('Edit gig');
      await ann.until(isFormOpen, 'for the form');
      await naps(2);
      check(at!);
    }
    return at!;
  };

  const moves: Record<string, () => Promise<unknown>> = {
    async type() {
      const gig = await openForm();
      const name = pick(ALL);
      const words = `${name} ${++count}`;
      log.push(`   ${words}${gig.typed[name] ? ` over ${gig.typed[name]}` : ''}`);
      await ann.type(FIELDS[name], words);
      gig.typed[name] = words;
    },
    async save() {
      const gig = await openForm();
      if (r() < 0.5) line.next = pick<Fault>(['lost', 'lost', '502', '502 late', 'slow']);
      const before = stored(gig);
      log.push(`   ${JSON.stringify(gig.typed)} over ${JSON.stringify(before)}${line.next ? `, next answer: ${line.next}` : ''}`);
      await ann.tap('Save changes');
      await ann.until(() => !isFormOpen() || ann.device.dialogs.length > 0, 'for word of the changes');
      line.next = null;
      calm();
      const after = stored(gig);
      const isSaved = !isFormOpen();
      for (const name of ALL) {
        const typed = gig.typed[name];
        if (typed === undefined && after[name] !== before[name]) throw new Error(`the ${name} was "${before[name]}" and nobody changed it here, but now it is "${after[name]}"`);
        if (isSaved && typed !== undefined && after[name] !== typed) throw new Error(`saved, but the ${name} is "${after[name]}", not "${typed}"`);
      }
      if (isSaved) {
        gig.typed = {};
        await shows(gig);
      } else {
        for (const name of ALL) if (gig.typed[name] !== undefined && field(name) !== gig.typed[name]) throw new Error(`not saved, and the form lost the ${name}`);
      }
    },
    async close() {
      if (!isFormOpen()) return;
      await ann.tap('Close');
      if (at) at.typed = {};
      await ann.until(() => !isFormOpen(), 'for the form to close');
    },
    /** The same person, on another phone. */
    async elsewhere() {
      const gig = pick(gigs);
      const name = pick(ALL);
      const words = `${name} ${++count} elsewhere`;
      log.push(`   ${words} on ${stored(gig).title}`);
      await ann.call('put', `/orders/${gig.id}`, { [name]: words });
    },
    /** A tapped notification takes the screen, whatever is open. */
    async tapped() {
      const gig = pick(gigs);
      log.push(`   ${stored(gig).title}`);
      if (at === gig && isFormOpen()) return;
      ann.device.tapNotification(gig.id);
      at = gig;
      await shows(gig);
    },
    async visit() {
      const gig = pick(gigs);
      log.push(`   ${stored(gig).title}`);
      await visit(gig);
    },
    async pocket() {
      await ann.leaveAndReturn();
    },
    async kill() {
      await ann.closeApp();
      await ann.openApp();
      at = null;
      for (const gig of gigs) gig.typed = {};
    },
  };

  const names = [...Object.keys(moves), 'type', 'type', 'type', 'save', 'save', 'save', 'elsewhere', 'tapped'];
  for (let i = 0; i < STEPS; i++) {
    const what = pick(names);
    log.push(`${i}. ${what}`);
    await moves[what]();
    calm();
  }
  for (const gig of gigs) {
    log.push('   in the end');
    await visit(gig);
    await ann.tap('Edit gig');
    await ann.until(isFormOpen, 'for the form');
    check(gig);
    await moves.close();
  }
}

test.each(SEEDS)('two gigs reworded on two phones, days %d', async (seed) => {
  const log: string[] = [];
  try {
    await days(seed, log);
  } catch (error: any) {
    // Not the error itself: one of a request can't be passed on to Jest
    throw new Error(`seed ${seed}\n${log.join('\n')}\n${error.stack ?? error.message}`);
  }
});
