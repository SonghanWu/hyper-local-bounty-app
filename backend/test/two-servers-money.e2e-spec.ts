/**
 * Money while two server copies run, as during every deploy: two real apps on
 * one database and one Stripe. Both act on the same gig at the same moment, or
 * one dies between Stripe's answer and its database commit. Afterwards the
 * books must be right and everyone told once.
 *
 * Interleavings are forced, not slept for: the test holds the gig's row lock
 * while both servers queue for it, or holds a Stripe call of one server.
 */
import { Turnstile } from '../src/common/turnstile';
import { NotificationsService } from '../src/notifications/notifications.service';
import { CancelAnswer } from '../src/orders/orders.service';
import { UsersService } from '../src/users/users.service';
import { User } from '../src/users/user.entity';
import { Turnstile } from '../src/common/turnstile';
import { Harness, HOUR, stripeError } from './harness';
import { secondServer } from './two-servers';

jest.setTimeout(20000);

let a: Harness;
let b: Harness;
let ann: User;
let ben: User;
let id: string;
let pushes: Array<{ to: string; text: string }> = [];

type Method = string;
type Hook = (run: () => Promise<any>) => Promise<any>;
const hooks = new Map<Harness, Map<Method, Hook>>();

/** Each server talks to the one Stripe through its own door, so one can be held up alone. */
function door(server: Harness, stripe: any) {
  const mine = new Map<Method, Hook>();
  hooks.set(server, mine);
  (server.payments as any).gateway = new Proxy(stripe, {
    get(target, name: string) {
      const value = target[name];
      if (typeof value !== 'function' || name === 'constructWebhookEvent') return value;
      return (...args: unknown[]) => {
        const run = () => value.apply(target, args);
        const hook = mine.get(name);
        return hook ? hook(run) : run();
      };
    },
  });
}

/** Let go when the file is over, so the servers can close. */
const stuck: Array<() => void> = [];

/** The next call of `method` by this server waits, before Stripe does it or before the answer arrives. */
function hold(server: Harness, method: Method, when: 'before' | 'after') {
  let reached!: () => void;
  let release!: () => void;
  const arrived = new Promise<void>((r) => (reached = r));
  const go = new Promise<void>((r) => (release = r));
  stuck.push(release);
  hooks.get(server)!.set(method, async (run) => {
    hooks.get(server)!.delete(method);
    const early = when === 'after' ? await run() : undefined;
    reached();
    await go;
    return when === 'after' ? early : run();
  });
  return { arrived, release };
}

/** As real Stripe refuses what a forgotten key would repeat. */
function likeStripe(s: any) {
  const no = () => {
    throw stripeError('StripeInvalidRequestError', 'Stripe says no');
  };
  const { cancelPaymentIntent, refundPaymentIntent, reverseTransfer, createPayout } = s;
  s.cancelPaymentIntent = async (pi: string) =>
    s.paymentIntents.get(pi)?.status !== 'requires_payment_method' ? no() : cancelPaymentIntent.call(s, pi);
  s.refundPaymentIntent = async (pi: string, orderId: string) => {
    if (!s.usedKeys.has(`refund-${orderId}`) && s.refunds.some((r) => r.paymentIntentId === pi)) no();
    return refundPaymentIntent.call(s, pi, orderId);
  };
  s.reverseTransfer = async (transferId: string, orderId: string) => {
    const before = s.reversals.length;
    if (!s.usedKeys.has(`reversal-${transferId}`) && s.reversals.some((r) => r.transferId === transferId)) no();
    const made = await reverseTransfer.call(s, transferId, orderId);
    if (s.reversals.length > before) {
      const t = s.transfers.find((x) => x.id === transferId);
      s.balances.set(t.destination, s.balances.get(t.destination) - t.amount);
    }
    return made;
  };
  s.createPayout = async (account: string, amount: number, key: string) =>
    !s.usedKeys.has(key) && amount > (s.balances.get(account) ?? 0) ? no() : createPayout.call(s, account, amount, key);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const aDayPasses = () => (a.stripe as any).usedKeys.clear();
const other = (s: Harness) => (s === a ? b : a);

async function until(check: () => Promise<boolean>, what: string) {
  for (let i = 0; i < 400; i++) {
    if (await check()) return;
    await sleep(5);
  }
  throw new Error(`never happened: ${what}`);
}
const waitingForALock = async (): Promise<number> =>
  (
    await a.db.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    )
  )[0].n;

/** Both queue for the gig in this order, then the test lets go of it. */
async function queued(...works: Array<() => Promise<unknown>>) {
  const runner = a.db.createQueryRunner();
  await runner.connect();
  await runner.startTransaction();
  await runner.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [id]);
  const started: Array<Promise<unknown>> = [];
  let done = 0;
  try {
    for (const work of works) {
      const before = (await waitingForALock()) + done;
      started.push(work().catch((e) => e).finally(() => done++));
      await until(async () => (await waitingForALock()) + done > before, 'a server queuing for the gig');
    }
  } finally {
    await runner.commitTransaction();
    await runner.release();
  }
  return Promise.all(started);
}

/**
 * `work` on `server` gets as far as the Stripe call, then the process is gone:
 * its database connection drops and nothing after that line ever runs.
 */
async function dies(server: Harness, method: Method, when: 'before' | 'after', work: () => Promise<unknown>) {
  const held = hold(server, method, when);
  let ended: unknown = 'still running';
  void work().then(
    () => (ended = 'finished'),
    (e) => (ended = e.message),
  );
  await Promise.race([held.arrived, sleep(3000).then(() => Promise.reject(new Error(`${method} never called: ${ended}`)))]);
  await a.db.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`,
  );
  await sleep(20);
}

// ── What can happen to a gig ─────────────────────────────────────────

const webhook = async (s: Harness, type: string, object: Record<string, unknown>) => {
  const status = await s.webhook(type, object);
  if (status >= 300) throw new Error(`${type} not taken: ${status}`);
};
const pi = async () => (await a.order(id)).paymentIntentId!;
const paidNews = async (s: Harness) =>
  webhook(s, 'payment_intent.succeeded', { id: await pi(), latest_charge: `ch_${id}`, metadata: { orderId: id } });
const refundNews = async (s: Harness) => webhook(s, 'charge.refunded', { payment_intent: await pi(), refunded: true });
/** Somebody at PinGig refunds in Stripe's dashboard, if there is no refund yet, and Stripe says so. */
const dashboardRefund = async (s: Harness) => {
  const paymentIntentId = await pi();
  if (!a.stripe.refunds.some((r) => r.paymentIntentId === paymentIntentId)) {
    a.stripe.refunds.push({ id: `re_dash_${id}`, paymentIntentId, orderId: id });
  }
  await refundNews(s);
};
const refundFailed = async (s: Harness) => webhook(s, 'refund.failed', { id: `re_${id}`, payment_intent: await pi() });
const bank = async (s: Harness, type: 'created' | 'closed', status = 'needs_response') =>
  webhook(s, `charge.dispute.${type}`, { id: `dp_${id}`, payment_intent: await pi(), status });

const sweep = async (s: Harness) => {
  await s.orders.expireCancelRequests();
  await s.orders.payUnansweredOrders();
  await s.orders.retryTeamMails();
};
const confirm = (s: Harness) => s.orders.completeOrder(id, ann.id);
const cancel = (s: Harness) => s.orders.cancelOrder(id, ann.id);
const dropOut = (s: Harness) => s.orders.cancelOrder(id, ben.id);
const agree = (s: Harness) => s.orders.answerCancelRequest(id, ben.id, CancelAnswer.APPROVE);
const decline = (s: Harness) => s.orders.answerCancelRequest(id, ben.id, CancelAnswer.DECLINE);
const report = (s: Harness) => s.orders.disputeOrder(id, ann.id);
const markDone = (s: Harness) => s.orders.markDone(id, ben.id);
const edit = (s: Harness) => s.orders.updateOrder(id, ann.id, { title: 'Carry two boxes' });
const accept = (s: Harness) => s.orders.acceptOrder(id, ben.id);
const deleteBen = (s: Harness) => s.get(UsersService).deleteAccount(ben.id);
const deleteAnn = (s: Harness) => s.get(UsersService).deleteAccount(ann.id);
const chargeback = (s: Harness) => bank(s, 'created');
const won = (s: Harness) => bank(s, 'closed', 'won');
const lost = (s: Harness) => bank(s, 'closed', 'lost');
const judge = (later: number) => (s: Harness) => s.orders.settleDisputes(new Date(Date.now() + later));

type Stage = 'unpaid' | 'open' | 'accepted' | 'cancel asked' | 'cancel due' | 'done' | 'done due' | 'disputed' | 'completed' | 'charged back' | 'taken back' | 'refunded';
async function gig(stage: Stage, verdict = 'refund') {
  if (stage === 'unpaid') {
    id = (await a.orders.createOrder(ann.id, { title: 'Carry boxes', rewardAmount: 40, latitude: 40.8, longitude: -73.9 })).id;
    await a.payments.preparePayment(await a.order(id), ann);
    return;
  }
  id = (await a.paidOrder(ann, 40)).id;
  a.stripe.paymentIntents.get(await pi())!.status = 'succeeded';
  if (stage === 'open') return;
  if (stage === 'refunded') return void (await cancel(a));
  await accept(a);
  if (stage === 'cancel asked' || stage === 'cancel due') await cancel(a);
  if (stage === 'cancel due') await a.set(id, { cancelRequestedAt: ago(49) });
  if (['done', 'done due', 'disputed', 'completed', 'taken back'].includes(stage)) await markDone(a);
  if (stage === 'done due') await a.set(id, { doneAt: ago(73) });
  if (stage === 'disputed') {
    await report(a);
    await a.set(id, { disputedAt: ago(25) });
    await a.say(await a.order(id), ann, `[fake:${verdict}]`);
  }
  if (stage === 'completed' || stage === 'taken back') await confirm(a);
  if (stage === 'taken back' || stage === 'charged back') await chargeback(a);
}

// ── The books ────────────────────────────────────────────────────────

/** open = still held, paid = the helper has it, back = the requester has it. */
const ENDS = {
  open: { gig: 'PENDING/PAID', helper: 0, refunds: 0 },
  held: { gig: 'ACCEPTED/PAID', helper: 0, refunds: 0 },
  paid: { gig: 'COMPLETED/PAID_OUT', helper: 3400, refunds: 0 },
  back: { gig: 'CANCELLED/REFUNDED', helper: 0, refunds: 1 },
  'paid, taken back': { gig: 'COMPLETED/PAID_OUT', helper: 0, refunds: 0 },
  'held, frozen': { gig: 'ACCEPTED/PAID', helper: 0, refunds: 0 },
  'cancelled, frozen': { gig: 'CANCELLED/PAID', helper: 0, refunds: 0 },
  'bank took it': { gig: 'CANCELLED/REFUNDED', helper: 0, refunds: 0 },
  'never paid': { gig: 'CANCELLED/CANCELLED', helper: 0, refunds: 0 },
} as const;
type End = keyof typeof ENDS;

async function books() {
  await sleep(40);
  const order = await a.order(id);
  const sent = a.transfersFor(order).reduce((n, t) => n + t.amount, 0);
  const takenBack = a.stripe.reversals
    .filter((r) => r.orderId === id)
    .reduce((n, r) => n + a.stripe.transfers.find((t) => t.id === r.transferId)!.amount, 0);
  return {
    gig: `${order.status}/${order.paymentStatus}`,
    helper: sent - takenBack,
    refunds: a.stripe.refunds.filter((r) => r.paymentIntentId === order.paymentIntentId).length,
  };
}

const allMails = () => [...a.mails, ...b.mails];
const twice = () => {
  const all = [
    ...pushes.map((p) => `push ${p.to === ann.id ? 'ann' : 'ben'}: ${p.text}`),
    ...allMails().map((m) => `mail ${m.to}: ${m.text}`),
  ];
  return all.filter((x, i) => all.indexOf(x) !== i);
};
/** How many pushes each of the two got since the setup. */
const told = () => [pushes.filter((p) => p.to === ann.id).length, pushes.filter((p) => p.to === ben.id).length];
async function forget() {
  await sleep(30);
  pushes = [];
  a.mails.length = 0;
  b.mails.length = 0;
}

beforeAll(async () => {
  a = await Harness.start();
  b = await secondServer(a);
  likeStripe(a.stripe);
  door(a, a.stripe);
  door(b, a.stripe);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  for (const server of [a, b]) {
    jest.spyOn(server.get(NotificationsService), 'sendToUser').mockImplementation(async (to, _title, text) => {
      pushes.push({ to, text });
    });
  }
});
afterAll(async () => {
  stuck.forEach((release) => release());
  await sleep(200);
  await b.stop();
  await a.stop();
});
beforeEach(async () => {
  await a.db.query('TRUNCATE users, orders, monthly_payouts, team_notices CASCADE');
  for (const server of [a, b]) {
    hooks.get(server)!.clear();
    // What a new process has: nothing remembered, no place taken
    Object.assign(server.orders, { payoutsDoneFor: null });
    (server.payments as any).moneyPlaces = new Turnstile(4);
  }
  [ann, ben] = [await a.user('Ann', false), await a.user('Ben')];
});

// ── Both at once ─────────────────────────────────────────────────────

type Act = (s: Harness) => Promise<unknown>;
type Outcome = [end: End, toAnn: number, toBen: number];
type Race = [name: string, stage: Stage, x: Act, y: Act, xFirst: Outcome, yFirst: Outcome];

const races: Race[] = [
  ['72 hours run out / requester confirms', 'done due', sweep, confirm, ['paid', 1, 1], ['paid', 0, 1]],
  ['72 hours run out / both servers sweep', 'done due', sweep, sweep, ['paid', 1, 1], ['paid', 1, 1]],
  ['72 hours run out / report a problem', 'done due', sweep, report, ['paid', 1, 1], ['paid', 1, 1]],
  ['72 hours run out / bank opens a chargeback', 'done due', sweep, chargeback, ['paid, taken back', 1, 2], ['held, frozen', 1, 1]],
  ['48 hours run out / both servers sweep', 'cancel due', sweep, sweep, ['back', 1, 1], ['back', 1, 1]],
  ['48 hours run out / helper agrees', 'cancel due', sweep, agree, ['back', 1, 1], ['back', 1, 0]],
  ['48 hours run out / helper declines too late', 'cancel due', sweep, decline, ['back', 1, 1], ['back', 1, 1]],
  ['48 hours run out / helper drops out', 'cancel due', sweep, dropOut, ['back', 1, 1], ['back', 1, 0]],
  ['confirm / confirm', 'done', confirm, confirm, ['paid', 0, 1], ['paid', 0, 1]],
  ['confirm / report a problem', 'done', confirm, report, ['paid', 0, 1], ['paid', 0, 2]],
  ['confirm / cancel', 'accepted', confirm, cancel, ['paid', 0, 1], ['paid', 0, 2]],
  ['confirm / helper drops out', 'accepted', confirm, dropOut, ['paid', 0, 1], ['open', 1, 0]],
  ['confirm / helper deletes their account', 'done', confirm, deleteBen, ['paid', 0, 1], ['paid', 0, 1]],
  ['confirm / chargeback', 'done', confirm, chargeback, ['paid, taken back', 0, 2], ['held, frozen', 1, 1]],
  ['agree / agree', 'cancel asked', agree, agree, ['back', 1, 0], ['back', 1, 0]],
  ['agree / decline', 'cancel asked', agree, decline, ['back', 1, 0], ['held', 1, 0]],
  ['agree / refunded in the dashboard', 'cancel asked', agree, dashboardRefund, ['back', 1, 0], ['back', 1, 1]],
  ['cancel / cancel', 'open', cancel, cancel, ['back', 0, 0], ['back', 0, 0]],
  ['cancel / accept', 'open', cancel, accept, ['back', 0, 0], ['held', 1, 1]],
  ['cancel / edit the gig', 'open', cancel, edit, ['back', 0, 0], ['back', 0, 0]],
  ['accept / edit the gig', 'open', accept, edit, ['held', 1, 0], ['held', 1, 0]],
  // Deleting does not wait for the gig's lock, so it is first either way
  ['helper deletes their account / accepts', 'open', deleteBen, accept, ['open', 0, 0], ['open', 0, 0]],
  ['cancel / chargeback', 'open', cancel, chargeback, ['back', 0, 0], ['cancelled, frozen', 1, 0]],
  ['helper drops out / chargeback', 'accepted', dropOut, chargeback, ['cancelled, frozen', 2, 0], ['cancelled, frozen', 2, 1]],
  ['mark done / requester cancels', 'accepted', markDone, cancel, ['held', 1, 0], ['held', 0, 1]],
  ['judge refunds / helper gives up', 'disputed', judge(0), dropOut, ['back', 1, 1], ['back', 1, 0]],
  ['judge refunds / requester confirms', 'disputed', judge(0), confirm, ['back', 1, 1], ['paid', 0, 1]],
];

describe('Both servers on one gig at the same moment', () => {
  const table = races.flatMap(([name, stage, x, y, xFirst, yFirst]) => [
    [name, 'left first', stage, x, y, false, xFirst] as const,
    ...(x === y ? [] : [[name, 'right first', stage, x, y, true, yFirst] as const]),
  ]);
  it.each(table)('%s: %s', async (_name, _order, stage, x, y, swapped, [end, toAnn, toBen]) => {
    await gig(stage);
    await forget();
    const [first, second] = swapped ? [y, x] : [x, y];
    // The judge only queues for the gig once its review is over, so it is not queued but held at Stripe
    if (first === second || ![x, y].some((act) => act.length === 1 && act.toString().includes('settleDisputes'))) {
      await queued(() => first(a), () => second(b));
    } else if (!swapped) {
      const held = hold(a, 'refundPaymentIntent', 'after');
      const judging = x(a);
      await held.arrived;
      const person = y(b).catch((e) => e);
      await until(async () => (await waitingForALock()) > 0, 'the person waiting for the gig');
      held.release();
      await Promise.all([judging, person]);
    } else {
      await y(a);
      await x(b);
    }
    // Stripe's own news of what happened, to both at once, and a later sweep on both
    await sleep(30);
    if (a.stripe.refunds.some((r) => r.orderId === id)) await Promise.all([refundNews(a), refundNews(b)]);
    await Promise.all([sweep(a), sweep(b)]);
    expect({ ...(await books()), told: told(), twice: twice() }).toEqual({ ...ENDS[end], told: [toAnn, toBen], twice: [] });
  });

  // No gate at all: whichever wins, the books must match one of the two orders
  const chancy = ['72 hours run out / report a problem', 'agree / decline', 'cancel / accept', 'confirm / chargeback'];
  const free = races.filter(([name]) => chancy.includes(name));
  it.each(free.map((r) => [r[0], r] as const))('%s: left to chance, 3 rounds', async (_n, [, stage, x, y, xFirst, yFirst]) => {
    for (let round = 0; round < 3; round++) {
      await a.db.query('TRUNCATE users, orders CASCADE');
      [ann, ben] = [await a.user('Ann', false), await a.user('Ben')];
      await gig(stage);
      await forget();
      const [s, t] = round % 2 ? [b, a] : [a, b];
      await Promise.allSettled([x(s), y(t)]);
      await sleep(30);
      await Promise.all([sweep(a), sweep(b)]);
      const now = await books();
      expect([ENDS[xFirst[0]], ENDS[yFirst[0]]]).toContainEqual(now);
      expect(twice()).toEqual([]);
    }
  });
});

describe('The same Stripe event reaches both servers at once', () => {
  const events: Array<[string, Stage, Act, End, number, number, number]> = [
    // name, stage, event, end, pushes to Ann, to Ben, team mails
    ['payment succeeded', 'unpaid', paidNews, 'open', 0, 0, 0],
    ['charge refunded, gig accepted', 'accepted', refundNews, 'back', 1, 1, 0],
    ['charge refunded, after our own refund', 'refunded', refundNews, 'back', 0, 0, 0],
    ['refund failed', 'refunded', refundFailed, 'back', 1, 0, 1],
    ['chargeback opened, gig accepted', 'accepted', chargeback, 'held, frozen', 1, 1, 1],
    ['chargeback opened, after payment', 'completed', chargeback, 'paid, taken back', 0, 1, 1],
    ['chargeback won, helper paid again', 'taken back', won, 'paid', 0, 1, 1],
    ['chargeback lost, after payment', 'taken back', lost, 'paid, taken back', 1, 1, 1],
    ['chargeback lost, money was held', 'charged back', lost, 'bank took it', 1, 1, 1],
  ];
  it.each(events)('%s', async (_n, stage, event, end, toAnn, toBen, team) => {
    await gig(stage);
    if (stage === 'unpaid') a.stripe.paymentIntents.get(await pi())!.status = 'succeeded';
    await forget();
    if (event === refundNews && stage === 'accepted') {
      a.stripe.refunds.push({ id: `re_dash_${id}`, paymentIntentId: await pi(), orderId: id });
    }
    await queued(() => event(a), () => event(b));
    await event(b);
    await Promise.all([sweep(a), sweep(b)]);
    await sleep(60);
    expect({
      ...(await books()),
      told: told(),
      twice: twice(),
      team: allMails().filter((m) => m.to === 'team@example.com').length,
    }).toEqual({ ...ENDS[end], told: [toAnn, toBen], twice: [], team });
  });
});

// ── One dies half way ────────────────────────────────────────────────

type Death = [name: string, stage: Stage, act: Act, method: Method, recover: Act, outcome: Outcome];
const deaths: Death[] = [
  ['confirm, then tapped again', 'done', confirm, 'createTransfer', confirm, ['paid', 0, 1]],
  ['confirm, then 72 hours run out', 'done', confirm, 'createTransfer', async (s) => (await s.set(id, { doneAt: ago(73) }), sweep(s)), ['paid', 1, 1]],
  ['72-hour sweep, the other sweeps', 'done due', sweep, 'createTransfer', sweep, ['paid', 1, 1]],
  ['72-hour sweep, the requester confirms', 'done due', sweep, 'createTransfer', confirm, ['paid', 0, 1]],
  ['48-hour sweep, the other sweeps', 'cancel due', sweep, 'refundPaymentIntent', sweep, ['back', 1, 1]],
  ['48-hour sweep, the helper agrees', 'cancel due', sweep, 'refundPaymentIntent', agree, ['back', 1, 0]],
  ['agreeing, then tapped again', 'cancel asked', agree, 'refundPaymentIntent', agree, ['back', 1, 0]],
  ["agreeing, then Stripe's news of the refund", 'cancel asked', agree, 'refundPaymentIntent', refundNews, ['back', 1, 1]],
  ['cancelling, then tapped again', 'open', cancel, 'refundPaymentIntent', cancel, ['back', 0, 0]],
  ["cancelling, then Stripe's news of the refund", 'open', cancel, 'refundPaymentIntent', refundNews, ['back', 1, 0]],
  ['giving up a dispute, then tapped again', 'disputed', dropOut, 'refundPaymentIntent', dropOut, ['back', 1, 0]],
  ['chargeback news, sent again', 'completed', chargeback, 'reverseTransfer', chargeback, ['paid, taken back', 0, 1]],
  ['"won" news, sent again', 'taken back', won, 'createTransfer', won, ['paid', 0, 1]],
  ['judge refunding, reviewed again later', 'disputed', judge(0), 'refundPaymentIntent', judge(31 * 60 * 1000), ['back', 1, 1]],
  ['judge refunding, the helper gives up', 'disputed', judge(0), 'refundPaymentIntent', dropOut, ['back', 1, 0]],
];

describe('One server dies between asking Stripe and saving, the other goes on', () => {
  // "a day passes": Stripe has forgotten the idempotency key. "before": it never got to Stripe
  const before = ['confirm, then tapped again', '48-hour sweep, the other sweeps', 'chargeback news, sent again', '"won" news, sent again'];
  const forgotten = [
    'confirm, then 72 hours run out',
    '48-hour sweep, the other sweeps',
    'cancelling, then tapped again',
    'chargeback news, sent again',
    '"won" news, sent again',
    'judge refunding, reviewed again later',
  ];
  const table = deaths.flatMap(([name, ...rest]) =>
    [
      ['dies after Stripe did it', 'after', false] as const,
      ...(forgotten.includes(name) ? [['dies after Stripe did it, a day passes', 'after', true] as const] : []),
      ...(before.includes(name) ? [['dies before Stripe did it', 'before', false] as const] : []),
    ].map(([how, when, late]) => [name, how, when, late, ...rest] as const),
  );
  it.each(table)('%s: %s', async (_n, _w, when, late, stage, act, method, recover, [end, toAnn, toBen]) => {
    await gig(stage);
    await forget();
    const dead = a;
    await dies(dead, method, when, () => act(dead));
    if (late) aDayPasses();
    await recover(other(dead));
    await sweep(other(dead));
    expect({ ...(await books()), told: told(), twice: twice() }).toEqual({ ...ENDS[end], told: [toAnn, toBen], twice: [] });
  });

  it('dies with a late payment half refunded: the news comes again and it is refunded once', async () => {
    await gig('unpaid');
    a.stripe.paymentIntents.get(await pi())!.status = 'requires_payment_method';
    await cancel(a);
    a.stripe.paymentIntents.get(await pi())!.status = 'succeeded';
    await dies(a, 'refundPaymentIntent', 'after', async () =>
      a.payments.handleWebhook(
        Buffer.from(
          JSON.stringify({ type: 'payment_intent.succeeded', data: { object: { id: await pi(), metadata: { orderId: id } } } }),
        ),
        undefined,
      ),
    );
    aDayPasses();
    await paidNews(b);
    expect(await books()).toEqual(ENDS.back);
  });

  it('dies before the team mail leaves: the other server sends it, once', async () => {
    await gig('accepted');
    const { MailService } = await import('../src/mail/mail.service');
    const mail = a.get(MailService).send as jest.Mock;
    const real = mail.getMockImplementation()!;
    let sending = false;
    mail.mockImplementation(() => ((sending = true), new Promise<void>((r) => stuck.push(r))));
    await forget();
    const news = chargeback(a);
    await until(async () => sending, 'the team mail being sent');
    await news;
    await a.db.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`,
    );
    await sleep(20);
    mail.mockImplementation(real);
    // Started again: what the dead process waited for holds no place in the new one
    (a.orders as any).heldPlaces = new Turnstile(2);
    await b.orders.retryTeamMails();
    await b.orders.retryTeamMails();
    expect(allMails().filter((m) => m.to === 'team@example.com')).toHaveLength(1);
  });
});

// ── Payday ───────────────────────────────────────────────────────────

describe('Both servers on payday', () => {
  const account = async () => (await a.db.getRepository(User).findOneByOrFail({ id: ben.id })).stripeAccountId!;
  const payday = (s: Harness, day: string) => (s.orders as any).monthlyHelperPayouts(new Date(`${day}T10:00:00Z`));
  const bankGot = async () => {
    const acct = await account();
    return {
      payouts: a.stripe.payouts.filter((p) => p.accountId === acct).map((p) => p.amount),
      left: a.stripe.balances.get(acct),
    };
  };
  const points = ['getAvailableBalanceCents', 'hasPayout', 'createPayout'];

  it.each(points.map((m) => [m, 'after'] as const))(
    'one is held at %s (%s) while the other pays: paid once',
    async (method, when) => {
      await gig('completed');
      const held = hold(a, method, when);
      const first = payday(a, '2041-01-01');
      await held.arrived;
      await payday(b, '2041-01-01');
      held.release();
      await first;
      await Promise.all([payday(a, '2041-01-02'), payday(b, '2041-01-02')]);
      expect(await bankGot()).toEqual({ payouts: [3400], left: 0 });
    },
  );

  it.each([
    ['hasPayout', 'at once', false],
    ['createPayout', 'at once', false],
    ['createPayout', 'a day later', true],
  ] as const)(
    'one dies after %s, the other runs payday %s: paid once',
    async (method, _l, late) => {
      await gig('completed');
      const held = hold(a, method, 'after');
      void payday(a, '2041-03-01');
      await held.arrived;
      if (late) aDayPasses();
      await payday(b, late ? '2041-03-02' : '2041-03-01');
      expect(await bankGot()).toEqual({ payouts: [3400], left: 0 });
    },
  );

  it('a helper confirmed and paid on one server while the other runs payday: nothing lost', async () => {
    await gig('done');
    await Promise.all([confirm(a), payday(b, '2041-05-01')]);
    await payday(a, '2041-06-01');
    expect(await bankGot()).toEqual({ payouts: [3400], left: 0 });
  });

  it('the payout comes back and both servers get the news at once: helper told once', async () => {
    await gig('completed');
    await payday(a, '2041-07-01');
    await forget();
    const event = Buffer.from(
      JSON.stringify({ type: 'payout.failed', account: await account(), data: { object: { id: 'po_r', amount: 3400 } } }),
    );
    await Promise.all([a, b].map((s) => s.payments.handleWebhook(event, undefined)));
    expect(told()).toEqual([0, 1]);
    expect(allMails().filter((m) => m.to === ben.email)).toHaveLength(1);
  });

  it("a deleted helper's payout comes back to both servers at once: the team hears once", async () => {
    await gig('completed');
    await deleteBen(a);
    await payday(a, '2041-08-01');
    await forget();
    const event = Buffer.from(
      JSON.stringify({ type: 'payout.failed', account: await account(), data: { object: { id: 'po_d', amount: 3400 } } }),
    );
    await Promise.all([a, b].map((s) => s.payments.handleWebhook(event, undefined)));
    expect(allMails().filter((m) => m.to === 'team@example.com')).toHaveLength(1);
  });

  it('payouts that fail while both servers run payday: the team hears once', async () => {
    await gig('completed');
    await forget();
    for (const s of [a, b]) {
      hooks.get(s)!.set('createPayout', async () => {
        throw stripeError('StripeAPIError');
      });
    }
    await Promise.all([payday(a, '2041-09-01'), payday(b, '2041-09-01')]);
    expect(allMails().filter((m) => m.subject.includes('Monthly payouts'))).toHaveLength(1);
  });

  it('a 72-hour payment that Stripe refuses on both servers: the team hears once', async () => {
    const [method, subject] = ['createTransfer', 'Helper not paid'];
    await gig('done due');
    await forget();
    for (const s of [a, b]) {
      hooks.get(s)!.set(method, async () => {
        throw stripeError('StripeInvalidRequestError', 'no');
      });
    }
    await queued(() => sweep(a), () => sweep(b));
    await sweep(a);
    expect(allMails().filter((m) => m.subject.includes(subject))).toHaveLength(1);
  });
});
