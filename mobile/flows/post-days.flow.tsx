/**
 * Random days of writing and posting gigs, tapped on one phone: the form closed and opened again,
 * no signal, answers that get lost, cards refused, the app killed at any moment, gigs paid later
 * or cancelled. Every gig is called something else, so it can be followed: what was written is
 * in the form or on the server, never nowhere and never posted twice. SEEDS=7 STEPS=40 replays one.
 */
import { database, phoneFor, type Phone } from './support';
import { Faulty, type Fault } from './support/faults';
import { newcomer, openMyGig, somewhere } from './support/people';

const SEEDS: number[] = String(process.env.SEEDS || '1,2').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 16);
const TITLE = 'What do you need done?';
const DETAILS = 'Details (optional)';
const REWARD = 'Reward in dollars';
const CONTINUE = 'Continue to payment';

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
  title: string;
  description: string;
  reward: string;
  status: string;
  paid: string;
}

async function days(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T,>(of: readonly T[]) => of[Math.floor(r() * of.length)];
  const line = await Faulty.start();
  connections.push(line);
  let isOnline = true;
  let ann: Phone = await newcomer(phoneFor('Ann', line), somewhere());
  const { id: me } = (await ann.call('get', '/users/me')).user;

  let count = 0;
  /** What should be in the form or on the server. */
  let current: string | null = null;
  const rewards = new Map<string, string>();
  /** The app said that these are posted. */
  const announced = new Set<string>();
  const cancelled = new Set<string>();

  const gigs = () =>
    database(
      'SELECT id, title, description, "rewardAmount"::float::text AS reward, status, "paymentStatus" AS paid FROM orders WHERE "requesterId" = $1 ORDER BY "createdAt"',
      [me],
    ) as unknown as Gig[];
  const field = (label: string): string | undefined =>
    ann.elements().find(({ props }) => props.accessibilityLabel === label && props.onChangeText !== undefined)?.props.value;
  const isFormOpen = () => field(TITLE) !== undefined;
  /** The gig being posted or paid, for words that don't name it. */
  let about = '';
  const calm = async () => {
    while (ann.device.dialogs.length) {
      const { title, message, buttons } = ann.device.dialogs[ann.device.dialogs.length - 1];
      log.push(`   reads "${title}": ${message}`);
      if (title === 'Gig posted' || title === 'Payment received') announced.add(message?.match(/"(Errand \d+)"/)?.[1] ?? about);
      await ann.answer(title, buttons[0]?.text ?? 'OK');
    }
  };
  /** How an earlier payment ended can come up at any moment. */
  const calmly = async (step: () => Promise<unknown>) => {
    await calm();
    await step().catch(async (error) => {
      if (!ann.device.dialogs.length) throw error;
      await calm();
      await step();
    });
  };
  const leaveForm = async () => {
    await calm();
    if (isFormOpen()) await calmly(() => ann.tap('Close'));
  };
  /** False where there is nothing to open: started without a signal. */
  const openForm = async () => {
    await calm();
    if (isFormOpen()) return true;
    await calmly(() => ann.goHome());
    if (!isOnline && !ann.buttons().includes('Post a gig')) return false;
    await calmly(() => ann.tap('Post a gig'));
    await ann.until(isFormOpen, 'for the form');
    // What they wrote comes back a moment after the form
    for (let i = 0; i < 5; i++) await ann.rest();
    await calm();
    return true;
  };
  const killed = async () => {
    await ann.closeApp();
    const next = phoneFor('Ann', line);
    next.device.location = ann.device.location;
    for (const [key, value] of ann.device.keychain) next.device.keychain.set(key, value);
    for (const key of await ann.device.storage.getAllKeys()) {
      await next.device.storage.setItem(key, await ann.device.storage.getItem(key));
    }
    ann = next;
    await ann.openApp();
  };
  const write = async () => {
    if (!(await openForm())) return log.push('   no form');
    const title = `Errand ${++count}`;
    const reward = String(10 + Math.floor(r() * 60));
    log.push(`   "${title}" for $${reward}${field(TITLE) ? ` over "${field(TITLE)}"` : ''}`);
    rewards.set(title, reward);
    current = title;
    for (const [label, text] of [[TITLE, title], [DETAILS, `About ${title}`], [REWARD, reward]]) await calmly(() => ann.type(label, text));
  };
  const send = async (times = 1) => {
    if (!(await openForm())) return void log.push('   no form');
    if (!field(TITLE)) await write();
    const title = field(TITLE)!;
    about = title;
    log.push(`   ${title}, card: ${ann.device.card}${line.next ? `, next answer: ${line.next}` : ''}${isOnline ? '' : ', offline'}`);
    await calmly(() => ann.tap(CONTINUE, { times }));
    return title;
  };
  const heard = async (title: string | void) => {
    if (!title) return;
    await ann.until(() => ann.device.dialogs.length > 0, 'for word of the gig').catch(() => undefined);
    await calm();
    for (let i = 0; i < 5; i++) await ann.rest();
    await calm();
  };
  const signal = (on: boolean) => {
    if (on) line.restore();
    else line.cut();
    isOnline = on;
  };

  /** Among the newest, which are on screen without scrolling. */
  const unpaid = () => gigs().slice(-8).filter((gig, _, all) =>
    gig.paid === 'REQUIRES_PAYMENT' && gig.status === 'PENDING' && all.filter(({ title }) => title === gig.title).length === 1);
  const open = async (title: string) => {
    await leaveForm();
    await calmly(() => ann.goHome());
    await calmly(() => openMyGig(ann, title));
  };

  const moves: Record<string, () => Promise<unknown>> = {
    write,
    async post() {
      ann.device.card = pick(['pay', 'pay', 'cancel', 'decline']);
      await heard(await send(r() < 0.3 ? 2 : 1));
    },
    async postBadly() {
      ann.device.card = pick(['pay', 'cancel']);
      line.next = pick<Fault>(['lost', 'lost', '502', '502 late', 'slow']);
      await heard(await send());
      line.next = null;
    },
    /** The app is gone before the answer, with the server done or not even asked. */
    async postAndKill() {
      ann.device.card = pick(['pay', 'cancel']);
      if (r() < 0.6) line.next = 'slow';
      if (!(await send())) return;
      const naps = Math.floor(r() * 12);
      for (let i = 0; i < naps; i++) await ann.rest();
      log.push(`   killed after ${naps} naps`);
      line.next = null;
      await killed();
    },
    async door() {
      if (isFormOpen()) await leaveForm();
      else await openForm();
    },
    async look() {
      await leaveForm();
      await calmly(() => ann.goHome());
      const tab = pick(['My gigs', 'Wallet', 'Map', 'Profile']);
      log.push(`   ${tab}`);
      await calmly(() => ann.tap(tab));
    },
    async signal() {
      signal(!isOnline);
      log.push(`   ${isOnline ? 'back' : 'gone'}`);
    },
    async kill() {
      await killed();
    },
    async pocket() {
      await ann.leaveAndReturn();
    },
    /** One of the gigs that are waiting for money, from its own page. */
    async payLater() {
      const gig = pick(unpaid());
      if (!gig || !isOnline) return;
      log.push(`   ${gig.title}`);
      await open(gig.title);
      about = gig.title;
      ann.device.card = pick(['pay', 'pay', 'cancel', 'decline']);
      const before = ann.device.sheetsShown;
      // Paid just before the app was killed, and the bank's answer came in only now
      const isPaid = () => gigs().some(({ id, paid }) => id === gig.id && paid !== 'REQUIRES_PAYMENT');
      await ann.until(() => isPaid() || ann.buttons().some((name) => /^Pay /.test(name)), 'to be able to pay');
      if (isPaid()) return;
      await ann.tap(/^Pay /);
      await ann.until(() => ann.device.sheetsShown > before || ann.device.dialogs.length > 0, 'for the card sheet');
      if (ann.device.card === 'cancel') return;
      await heard(gig.title);
    },
    async cancel() {
      const gig = pick(unpaid());
      if (!gig || !isOnline) return;
      log.push(`   ${gig.title}`);
      await open(gig.title);
      await calmly(() => ann.tap('Cancel gig'));
      cancelled.add(gig.title);
      await ann.answer('Cancel this gig?', 'Cancel gig');
      await ann.answer('Gig cancelled');
    },
  };

  const whatIsWrong = (isAtRest: boolean) => {
    const all = gigs();
    for (const title of new Set(all.map((gig) => gig.title))) {
      const same = all.filter((gig) => gig.title === title);
      const live = same.filter((gig) => gig.status !== 'CANCELLED');
      if (live.length > 1) return `${title} is posted ${live.length} times`;
      if (!live.length && !cancelled.has(title)) return `${title} was cancelled by nobody`;
      for (const gig of same) {
        if (gig.description !== `About ${title}` || gig.reward !== rewards.get(title)) return `${title} says ${gig.description} for $${gig.reward}`;
      }
    }
    for (const title of announced) {
      if (!all.some((gig) => gig.title === title && gig.status === 'PENDING' && gig.paid === 'PAID')) return `${title} is posted, they were told, and it isn't`;
    }
    if (isAtRest && current && field(TITLE) !== current && !all.some((gig) => gig.title === current)) {
      return `${current} is nowhere, and the form says "${field(TITLE)}"`;
    }
  };
  const fail = () => {
    const wrong = whatIsWrong(isFormOpen());
    if (wrong) throw new Error(`${wrong}\n${JSON.stringify(gigs())}`);
  };
  /** With a good signal, what is in the form can be posted and paid. */
  const check = async () => {
    signal(true);
    line.next = null;
    log.push('   all is well again');
    await openForm();
    fail();
    if (!field(TITLE)) return;
    ann.device.card = 'pay';
    const title = field(TITLE)!;
    expect([field(DETAILS), field(REWARD)]).toEqual([`About ${title}`, rewards.get(title)]);
    await heard(await send());
    if (!announced.has(title)) throw new Error(`${title} could not be posted`);
    await openForm();
    expect([field(TITLE), field(DETAILS), field(REWARD)]).toEqual(['', '', '']);
    fail();
  };

  const names = [...Object.keys(moves), 'write', 'post', 'postBadly', 'postAndKill'];
  for (let i = 0; i < STEPS; i++) {
    await calm();
    const what = pick(names);
    log.push(`${i}. ${what}`);
    await moves[what]();
    fail();
    if (r() < 0.15) await check();
  }
  await check();
}

test.each(SEEDS)('writing and posting gigs, days %d', async (seed) => {
  const log: string[] = [];
  try {
    await days(seed, log);
  } catch (error: any) {
    // Not the error itself: one of a request can't be passed on to Jest
    throw new Error(`seed ${seed}\n${log.join('\n')}\n${error.stack ?? error.message}`);
  }
});
