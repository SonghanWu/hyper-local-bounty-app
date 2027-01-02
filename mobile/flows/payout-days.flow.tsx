/**
 * Random days of a helper getting their payouts going: Stripe's page opened, left half way and
 * finished, checks that take days, payouts stopped, refused or the account closed, while answers
 * come late or get lost, the signal goes and the app is killed. The Wallet says how it is at Stripe
 * as soon as it can know, a gig can be accepted exactly when they can be paid, and if not they are
 * told why. They never end up with two accounts. SEEDS=7 STEPS=40 replays one.
 */
import { database, phoneFor, stripeEvent, type Phone } from './support';
import { Faulty, type Fault } from './support/faults';
import { newcomer, somewhere } from './support/people';
import { paidGig } from './support/seed';
import { JARGON } from './support/model/days';

const SEEDS: number[] = String(process.env.SEEDS || '1,2').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 24);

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

interface Standing {
  /** What the Wallet says, and what its button does. */
  wallet: string;
  button: 'Set up payouts' | 'Update payout details' | 'Open Stripe';
  /** Why a gig can't be accepted. */
  why?: string;
  /** The way out that they are offered then, if there is anything for them to do. */
  way?: 'Set up payouts' | 'Open Stripe';
  /** What Stripe says of the account. */
  account?: object;
  /** What can come next. */
  next: string[];
}

const STANDINGS: Record<string, Standing> = {
  none: { wallet: 'Not set up yet', button: 'Set up payouts', why: 'Set up payouts first', way: 'Set up payouts', next: [] },
  started: {
    wallet: 'Setup not finished', button: 'Set up payouts', why: 'Set up payouts first', way: 'Set up payouts',
    account: { payouts_enabled: false, details_submitted: false, requirements: { currently_due: ['external_account'] } },
    next: ['on', 'on', 'on', 'checking', 'checking', 'refusedEarly', 'gone'],
  },
  checking: {
    wallet: 'Stripe is checking your details', button: 'Open Stripe', why: 'Stripe is checking your details',
    account: { payouts_enabled: false, details_submitted: true, requirements: { disabled_reason: 'requirements.pending_verification' } },
    next: ['on', 'on', 'on', 'due', 'refused'],
  },
  due: {
    wallet: 'Payouts on hold at Stripe', button: 'Open Stripe', why: 'Payouts on hold at Stripe', way: 'Open Stripe',
    account: { payouts_enabled: false, details_submitted: true, requirements: { currently_due: ['individual.verification.document'] } },
    next: ['on', 'on', 'checking', 'refused', 'gone'],
  },
  on: {
    wallet: 'Ready to receive payments', button: 'Update payout details',
    account: { payouts_enabled: true, details_submitted: true },
    next: ['due', 'due', 'checking', 'transfersOff', 'gone', 'refused'],
  },
  /** To their bank, but nothing reaches the account any more. */
  transfersOff: {
    wallet: 'Payouts on hold at Stripe', button: 'Open Stripe', why: 'Payouts on hold at Stripe', way: 'Open Stripe',
    account: { payouts_enabled: true, details_submitted: true, capabilities: { transfers: 'inactive' } },
    next: ['on', 'due'],
  },
  refused: {
    wallet: "Stripe can't pay out to you", button: 'Open Stripe', why: "Stripe can't pay out to you",
    account: { payouts_enabled: false, details_submitted: true, requirements: { disabled_reason: 'rejected.fraud' } },
    next: ['gone', 'on'],
  },
  refusedEarly: {
    wallet: "Stripe can't pay out to you", button: 'Open Stripe', why: "Stripe can't pay out to you",
    account: { payouts_enabled: false, details_submitted: false, requirements: { disabled_reason: 'rejected.other' } },
    next: ['gone', 'on'],
  },
  gone: {
    wallet: 'Your Stripe payout account can no longer be used', button: 'Set up payouts', why: 'Set up payouts again', way: 'Set up payouts', next: [],
  },
};

const connections: Faulty[] = [];
afterEach(() => connections.splice(0).forEach((each) => each.stop()));

async function days(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T,>(of: readonly T[]) => of[Math.floor(r() * of.length)];
  const home = somewhere();
  const ann = await newcomer(phoneFor('Ann'), home);
  const line = await Faulty.start();
  connections.push(line);
  const ben: Phone = await newcomer(phoneFor('Ben', line), home);
  const me = (await ben.call('get', '/users/me')).user.id as string;
  let standing = 'none';
  let isOnline = true;
  let gig = '';
  let count = 0;
  /** Every one that Stripe's page was opened for, except those that are closed since. */
  const accounts = new Set<string>();
  let closed: string | null = null;

  const mine = () => database('SELECT "stripeAccountId" AS id FROM users WHERE id = $1', [me])[0].id as string | null;
  const signal = (on: boolean) => {
    if (on === isOnline) return;
    if (on) line.restore();
    else line.cut();
    isOnline = on;
  };
  const calm = () => {
    for (const { title, message } of ben.news()) {
      log.push(`   reads "${title}": ${message}`);
      expect(`${title} ${message ?? ''}`).not.toMatch(JARGON);
    }
    ben.putAway();
  };
  const calmly = async (step: () => Promise<unknown>) => {
    calm();
    await step().catch(async (error) => {
      if (!ben.device.dialogs.length) throw error;
      calm();
      await step();
    });
  };
  const nap = async (times: number) => {
    for (let i = 0; i < times; i++) await ben.rest();
  };
  /** Something happens at Stripe, which tells the server at once. */
  const atStripe = async (to: string) => {
    if (!mine()) return;
    log.push(`   Stripe: ${to}`);
    if (to === 'gone') {
      await fetch(`${process.env.FLOW_URL}/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'account.application.deauthorized', account: mine(), data: { object: {} } }),
      });
      accounts.clear();
      closed = mine();
    } else {
      await stripeEvent('account.updated', { id: mine(), ...STANDINGS[to].account });
    }
    standing = to;
  };
  /** Stripe's page is open. Returns whether it is the setup form. */
  const atTheBank = async (button: string) => {
    const before = ben.device.openedLinks.length;
    const fault = isOnline && r() < 0.4 ? pick<Fault>(['lost', 'lost', '502', '502 late', 'slow']) : null;
    line.next = fault;
    const times = r() < 0.2 ? 2 : 1;
    log.push(`   ${button}${times > 1 ? ' twice' : ''}${fault ? ` (${fault})` : ''}${isOnline ? '' : ', offline'}`);
    await calmly(() => ben.tap(button, { times }));
    return opened(before);
  };
  const opened = async (before: number) => {
    await ben.until(() => ben.device.openedLinks.length > before || ben.device.dialogs.length > 0, "for Stripe's page or word of it");
    line.next = null;
    // The server may have made one although nobody heard
    if (mine() && mine() !== closed && (standing === 'none' || standing === 'gone')) standing = 'started';
    const links = ben.device.openedLinks.slice(before);
    if (!links.length) return false;
    if (links.length > 1) throw new Error(`${links.length} pages opened at once`);
    const account = links[0].split('/').pop()!;
    if (account !== mine()) throw new Error(`Stripe's page is of ${account}, and theirs is ${mine()}`);
    accounts.add(account);
    if (accounts.size > 1) throw new Error(`They have ${accounts.size} accounts`);
    return true;
  };
  const openGig = async () => {
    if (gig && database('SELECT status FROM orders WHERE id = $1', [gig])[0].status === 'ACCEPTED') {
      database(`UPDATE orders SET "paidCancelAt" = NULL WHERE "requesterId" = (SELECT "requesterId" FROM orders WHERE id = $1)`, [gig]);
      await ben.call('post', `/orders/${gig}/cancel`).catch(() => undefined);
      gig = '';
    }
    gig ||= await paidGig(ann, `Errand ${++count}`);
    await calmly(() => ben.goHome());
    ben.device.tapNotification(gig);
    await ben.until(() => ben.buttons().some((button) => /^Accept for/.test(button)), 'for the gig');
    await nap(3);
  };

  const moves: Record<string, () => Promise<unknown>> = {
    async wallet() {
      await calmly(() => ben.goHome());
      await calmly(() => ben.tap('Wallet'));
      await nap(4);
      calm();
    },
    async setUp() {
      await moves.wallet();
      const button = ben.buttons().find((each) => /^(Set up payouts|Update payout details|Open Stripe)$/.test(each));
      if (!button) return;
      if (!(await atTheBank(button))) return calm();
      await moves.away();
    },
    /** In the browser. Things are often settled while they are there, or just after they are back. */
    async away() {
      const { next } = STANDINGS[standing];
      const what = next.length && r() < 0.7 ? pick(next) : null;
      const isBefore = r() < 0.6;
      await ben.goTo('background');
      if (what && isBefore) await atStripe(what);
      await ben.goTo('active');
      if (what && !isBefore) await atStripe(what);
      await nap(3);
    },
    async news() {
      const { next } = STANDINGS[standing];
      if (next.length) await atStripe(pick(next));
    },
    async accept() {
      if (!isOnline) return;
      await openGig();
      const { why } = STANDINGS[standing];
      const fault = r() < 0.3 ? pick<Fault>(['lost', '502', '502 late', 'slow']) : null;
      log.push(`   Errand ${count}${fault ? ` (${fault})` : ''}`);
      calm();
      await ben.tap(/^Accept for/);
      const before = ben.device.openedLinks.length;
      line.next = fault;
      await ben.answer('Accept this gig?', 'Accept');
      await ben.until(() => ben.device.dialogs.length > 0 || ben.reads('In progress'), 'for an answer');
      line.next = null;
      await nap(4);
      const { status } = database('SELECT status FROM orders WHERE id = $1', [gig])[0];
      const says = ben.device.dialogs.at(-1);
      // Nobody has told PinGig that an account is closed. The reward waits until they set up payouts again
      const mayNotKnow = standing === 'gone' && status === 'ACCEPTED';
      if (why && !mayNotKnow && status !== 'PENDING') throw new Error(`accepted, though ${standing}`);
      if (!fault && !why && status !== 'ACCEPTED') throw new Error(`not accepted: "${says?.title}", though payouts are on`);
      if (!fault && why && !mayNotKnow && says?.title !== why) throw new Error(`told "${says?.title}", not "${why}"`);
      const way = says?.buttons.find(({ text }) => text === 'Set up payouts' || text === 'Open Stripe');
      if (!fault && why && !mayNotKnow && way?.text !== STANDINGS[standing].way) throw new Error(`offered ${way?.text}, not ${STANDINGS[standing].way}, ${standing}`);
      if (!way || r() < 0.4) return calm();
      log.push(`   ${says!.title}: ${way.text}`);
      await ben.answer(says!.title, way.text);
      if (await opened(before)) await moves.away();
      calm();
    },
    async kill() {
      signal(true);
      await ben.closeApp();
      await ben.openApp();
      await ben.sees('Gigs near you');
    },
    async pocket() {
      await ben.leaveAndReturn();
    },
    async signal() {
      signal(!isOnline);
      log.push(`   ${isOnline ? 'back' : 'gone'}`);
    },
  };

  const check = async () => {
    signal(true);
    await moves.wallet();
    const { wallet, button, account } = STANDINGS[standing];
    const isRight = () => ben.reads(wallet) && ben.hasButton(button);
    await ben.until(isRight, `to read "${wallet}", ${standing}`);
    await nap(6);
    if (!isRight()) throw new Error(`no longer says "${wallet}", ${standing}`);
    if (!!account !== !!mine() && standing !== 'gone') throw new Error(`${standing}, with account ${mine()}`);
    log.push(`   ${wallet}`);
  };

  const names = [...Object.keys(moves).filter((name) => name !== 'away'), 'setUp', 'setUp', 'accept', 'accept', 'news'];
  for (let i = 0; i < STEPS; i++) {
    calm();
    const what = pick(names);
    log.push(`${i}. ${what}`);
    await moves[what]();
    if (r() < 0.3) await check();
  }
  await check();
}

test.each(SEEDS)('getting payouts going, days %d', async (seed) => {
  const log: string[] = [];
  try {
    await days(seed, log);
  } catch (error: any) {
    // Not the error itself: one of a request can't be passed on to Jest
    throw new Error(`seed ${seed}\n${log.join('\n')}\n${error.stack ?? error.message}`);
  }
});
