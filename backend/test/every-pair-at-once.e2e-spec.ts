import { AsyncLocalStorage } from 'async_hooks';
import { Logger } from '@nestjs/common';
import { Client } from 'pg';
import { LocationGateway } from '../src/location/location.gateway';
import { NotificationsService } from '../src/notifications/notifications.service';
import { Order, OrderPaymentStatus as Pay, OrderStatus as Status } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { Harness, HOUR } from './harness';
import { secondServer } from './two-servers';

/**
 * Every pair of things that can happen to one gig at the same moment, one on
 * each of two servers. Whatever wins: the money goes one way once, the gig and
 * its payment agree, nobody is told something that is not so, nobody is left
 * without news, and the gig can still be brought to an end.
 *
 * HOLD=7: the first of the two stops before its 7th step (a statement for the
 * database) until the other is through, or waits for it. HOLD=all takes every
 * step in turn, which takes hours; ONLY=accepted picks a state.
 */
type Who = 'requester' | 'helper' | 'stranger';
interface Gig {
  id: string;
  requester: User;
  helper: User;
  stranger: User;
  /** Events Stripe was refused for, which it sends again */
  retry: Array<{ type: string; object: Record<string, unknown> }>;
}
type Note = { to: string; orderId: string; status?: string; message: string };

let a: Harness;
let b: Harness;
const notes: Note[] = [];
const broken: string[] = [];
/** Payments the bank or the dashboard took back: Stripe refuses a refund of those. */
const takenBack = new Map<string, 'dashboard' | 'bank'>();
const lost = new Set<string>();

beforeAll(async () => {
  a = await Harness.start();
  b = await secondServer(a);
  for (const server of [a, b]) {
    jest.spyOn(server.get(LocationGateway), 'sendOrderAcceptedNotification').mockImplementation((to, data) => {
      notes.push({ to, orderId: data.orderId, status: data.status, message: data.message });
    });
    jest.spyOn(server.get(NotificationsService), 'sendToUser').mockImplementation(async (to, _title, message, data: any) => {
      notes.push({ to, orderId: data?.orderId, message });
      return undefined;
    });
    const judge = server.orders.disputeJudge.judge.bind(server.orders.disputeJudge);
    jest.spyOn(server.orders.disputeJudge, 'judge').mockImplementation(async (input) => {
      await pause(10);
      return judge(input);
    });
  }
  jest.spyOn(Logger.prototype, 'error').mockImplementation((message: any) => {
    if (/deadlock|serializ|duplicate key|Cannot read|is not a function/i.test(String(message))) broken.push(String(message));
  });
  const refund = a.stripe.refundPaymentIntent.bind(a.stripe);
  jest.spyOn(a.stripe, 'refundPaymentIntent').mockImplementation(async (pi, orderId) => {
    if (takenBack.has(pi)) {
      throw Object.assign(new Error('Charge has already been refunded or disputed'), { type: 'StripeInvalidRequestError', statusCode: 400 });
    }
    return refund(pi, orderId);
  });
});
afterAll(async () => {
  await b.stop();
  await a.stop();
});

const { HOLD, ONLY } = process.env;
/** What the first one is at, if it is to stop half way. */
const halfWay = new AsyncLocalStorage<{ stopAt: number; seen: number; over: Promise<unknown> }>();
if (HOLD) {
  const real = Client.prototype.query as any;
  (Client.prototype as any).query = function (this: any, ...args: any[]) {
    const at = halfWay.getStore();
    if (!at || typeof args[args.length - 1] === 'function' || ++at.seen !== at.stopAt) return real.apply(this, args);
    return at.over.then(() => real.apply(this, args));
  };
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);

// ── Things that can happen ────────────────────────────────────────────

type Action = (g: Gig, s: Harness) => Promise<boolean>;

const post = (who: Who, path: string, method = 'POST', body: object = {}): Action => async (g, s) =>
  (await s.http(method, `/orders/${g.id}/${path}`.replace(/\/$/, ''), { as: g[who], body })).status < 300;

/** A service call, as the team's scripts and the timers make it: saying no is fine, breaking is not. */
const call = (run: (s: Harness, g: Gig) => Promise<unknown>): Action => async (g, s) => {
  try {
    await run(s, g);
    return true;
  } catch (error) {
    // As Nest answers it: Stripe's own refusals carry statusCode
    if (!((error.status ?? error.statusCode) < 500)) throw error;
    return false;
  }
};

async function send(g: Gig, s: Harness, type: string, object: Record<string, unknown>) {
  const status = await s.webhook(type, object);
  if (status >= 500) throw new Error(`${type} broke the server`);
  if (status >= 300) g.retry.push({ type, object });
  return status < 300;
}

const stripe = (type: string, extra: Record<string, unknown> = {}, back?: 'dashboard' | 'bank'): Action => async (g, s) => {
  const { paymentIntentId: pi } = await s.order(g.id);
  if (back) takenBack.set(pi, back);
  if (extra.status === 'lost') lost.add(pi);
  // A won chargeback gives the money back to PinGig
  const returned = !lost.has(pi) && !a.stripe.refunds.some((r) => r.paymentIntentId === pi);
  if (extra.status === 'won' && returned) takenBack.delete(pi);
  // The dashboard's refund is in Stripe's list like any other
  if (back === 'dashboard' && !a.stripe.refunds.some((r) => r.paymentIntentId === pi)) {
    a.stripe.refunds.push({ id: `re_dashboard_${g.id}`, paymentIntentId: pi, orderId: g.id });
  }
  return send(g, s, type, { id: `dp_${g.id}`, payment_intent: pi, refunded: true, ...extra });
};

const suspend = (who: Who): Action =>
  call(async (s, g) => {
    await s.get(UsersService).suspend(g[who].id);
    const { failed } = await s.orders.closeGigsOfSuspended(g[who].id);
    // The script says to run it again
    if (failed.length) await s.orders.closeGigsOfSuspended(g[who].id);
  });

/** Who does it, if one of the three, who therefore sees the answer on their screen. */
const ACTIONS: Record<string, [Who | null, Action]> = {
  accept: ['stranger', post('stranger', 'accept')],
  edit: ['requester', post('requester', '', 'PUT', { title: 'Carry 3 boxes' })],
  cancel: ['requester', post('requester', 'cancel')],
  'drop out': ['helper', post('helper', 'cancel')],
  'mark done': ['helper', post('helper', 'mark-done')],
  confirm: ['requester', post('requester', 'complete')],
  dispute: ['requester', post('requester', 'dispute')],
  approve: ['helper', post('helper', 'cancel-request/approve')],
  decline: ['helper', post('helper', 'cancel-request/decline')],
  'payment arrives': [
    null,
    async (g, s) => {
      const { paymentIntentId: id } = await s.order(g.id);
      const intent = a.stripe.paymentIntents.get(id);
      // Stripe cannot charge a canceled payment
      if (!intent || intent.status === 'canceled') return false;
      intent.status = 'succeeded';
      return send(g, s, 'payment_intent.succeeded', { id, latest_charge: `ch_${g.id}`, metadata: { orderId: g.id } });
    },
  ],
  'cancel sweep': [null, call((s) => s.orders.expireCancelRequests())],
  'payment sweep': [null, call((s) => s.orders.payUnansweredOrders())],
  judge: [null, call((s) => s.orders.settleDisputes())],
  chargeback: [null, stripe('charge.dispute.created', {}, 'bank')],
  won: [null, stripe('charge.dispute.closed', { status: 'won' })],
  lost: [null, stripe('charge.dispute.closed', { status: 'lost' }, 'bank')],
  'dashboard refund': [null, stripe('charge.refunded', {}, 'dashboard')],
  'refund fails': [null, stripe('refund.failed')],
  remove: [null, call((s, g) => s.orders.removeGig(g.id))],
  'team refunds': [null, call((s, g) => s.orders.resolveDispute(g.id, 'refund'))],
  'team pays': [null, call((s, g) => s.orders.resolveDispute(g.id, 'payout'))],
  'suspend requester': ['requester', suspend('requester')],
  'suspend helper': ['helper', suspend('helper')],
  'suspend newcomer': ['stranger', suspend('stranger')],
};

const leave = (who: Who): [Who, Action] => [
  who,
  async (g, s) => (await s.http('DELETE', '/users/me', { as: g[who] })).status < 300,
];
const block = (whom: Who): [Who, Action] => [
  'requester',
  async (g, s) => (await s.http('POST', `/users/${g[whom].id}/block`, { as: g.requester })).status < 300,
];
Object.assign(ACTIONS, {
  'requester leaves': leave('requester'),
  'helper leaves': leave('helper'),
  'newcomer leaves': leave('stranger'),
  'block helper': block('helper'),
  'block newcomer': block('stranger'),
});

// ── States ────────────────────────────────────────────────────────────

type People = Pick<Gig, 'requester' | 'helper' | 'stranger'>;

const unpaid = async ({ requester }: People) => {
  const gig = { title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9 };
  const { id } = await a.orders.createOrder(requester.id, gig);
  await a.payments.preparePayment(await a.order(id), requester);
  return id;
};
const open = async (p: People) => (await a.paidOrder(p.requester)).id;
const accepted = (columns: () => Partial<Order> = () => ({})) => async (p: People) => {
  const { id } = await a.acceptedOrder(p.requester, p.helper);
  await a.set(id, columns());
  return id;
};
const disputed = (marker: string) => async (p: People) => {
  const id = await accepted(() => ({ doneAt: ago(30), disputedAt: ago(25) }))(p);
  await a.say(await a.order(id), p.requester, marker);
  return id;
};
const then = (state: (p: People) => Promise<string>, ...actions: string[]) => async (p: People) => {
  const gig = { id: await state(p), ...p, retry: [] };
  for (const name of actions) if (!(await ACTIONS[name][1](gig, a))) throw new Error(`Setup: ${name} refused`);
  return gig.id;
};

/** People and not money: with each of the other things, in the states where it can matter. */
const LEAVING: Record<string, string[]> = {
  unpaid: ['requester leaves'],
  open: ['requester leaves', 'newcomer leaves', 'block newcomer'],
  accepted: ['helper leaves', 'requester leaves', 'block helper'],
  'cancel request expired': ['helper leaves', 'requester leaves', 'block helper'],
  'done 73 hours ago': ['helper leaves', 'requester leaves', 'block helper'],
  'disputed, judge says refund': ['helper leaves', 'requester leaves'],
  'chargeback open': ['helper leaves', 'requester leaves'],
  completed: ['helper leaves', 'requester leaves', 'block helper'],
  cancelled: ['requester leaves'],
};
const BANK = ['chargeback', 'dashboard refund'];
const TEAM = ['remove', 'suspend requester'];
const HELD = [...BANK, ...TEAM, 'suspend helper', 'confirm', 'drop out', 'cancel'];
const SETTLE = ['judge', 'team refunds', 'team pays'];
const AFTER = ['edit', 'cancel', 'accept', 'confirm', 'remove'];

/** Each state with what can happen to a gig in it. */
const STATES: Record<string, [(p: People) => Promise<string>, string[]]> = {
  unpaid: [unpaid, ['payment arrives', 'edit', 'cancel', ...TEAM, 'accept']],
  open: [open, ['accept', 'edit', 'cancel', ...BANK, ...TEAM, 'suspend newcomer', 'payment arrives']],
  accepted: [accepted(), [...HELD, 'mark done', 'accept']],
  'cancel requested': [accepted(() => ({ cancelRequestedAt: ago(1) })), [...HELD, 'approve', 'decline', 'mark done']],
  'cancel request expired': [
    accepted(() => ({ cancelRequestedAt: ago(49) })),
    ['cancel sweep', ...HELD, 'approve', 'decline'],
  ],
  'cancel declined': [
    accepted(() => ({ cancelRequestedAt: ago(30), cancelDeclinedAt: ago(25) })),
    [...HELD, ...SETTLE, 'cancel sweep'],
  ],
  done: [accepted(() => ({ doneAt: ago(1) })), [...HELD, 'dispute']],
  'done 73 hours ago': [accepted(() => ({ doneAt: ago(73) })), ['payment sweep', ...HELD, 'dispute']],
  'disputed, judge says refund': [disputed('[fake:refund]'), [...HELD, ...SETTLE]],
  'disputed, judge says pay': [disputed('[fake:payout]'), [...HELD, ...SETTLE]],
  'chargeback open': [
    then(accepted(), 'chargeback'),
    ['won', 'lost', 'dashboard refund', ...TEAM, 'suspend helper', 'confirm', 'drop out', 'cancel'],
  ],
  'chargeback open, work done': [
    then(accepted(() => ({ doneAt: ago(73) })), 'chargeback'),
    ['won', 'lost', 'payment sweep', 'confirm', 'dispute', 'drop out', ...TEAM],
  ],
  completed: [then(accepted(), 'confirm'), [...BANK, ...AFTER, 'suspend helper', 'drop out']],
  cancelled: [then(open, 'cancel'), [...AFTER, 'chargeback', 'refund fails', 'payment arrives']],
  'cancelled before paying': [then(unpaid, 'cancel'), [...AFTER, 'payment arrives']],
  'taken down': [then(open, 'remove'), [...AFTER, 'refund fails', 'suspend requester']],
};

// ── What must hold ────────────────────────────────────────────────────

const PAID = /you were paid|helper was paid|and paid the helper/i;
const REFUNDED = /reward (was )?refunded|on its way back|and refunded the requester/i;

async function money(g: Gig, after: string): Promise<string[]> {
  const o = await a.order(g.id);
  const wrong: string[] = [];
  const must = (ok: boolean, what: string) => ok || wrong.push(`${after}: ${what} [${o.status} ${o.paymentStatus}]`);
  const paid = a.transfersFor(o).length - a.stripe.reversals.filter((r) => r.orderId === o.id).length;
  const refunds = a.refundsFor(o).length;
  const back = takenBack.get(o.paymentIntentId);
  const team = [...a.mails, ...b.mails].filter((m) => m.to === 'team@example.com' && m.text.includes(o.id));
  must(refunds <= 1, `refunded ${refunds} times`);
  must(paid <= 1, `helper paid ${paid} times`);
  must(!(paid && refunds) || !!back, 'helper paid and requester refunded');
  if (paid && back) must(team.length > 0, `helper paid, ${back} took the money, and the team never heard`);
  must((o.status === Status.COMPLETED) === (o.paymentStatus === Pay.PAID_OUT), 'status and payment disagree');
  if (o.status === Status.COMPLETED) must(paid === 1 || !!back, 'completed, but the helper has no money');
  if (o.paymentStatus === Pay.REFUNDED) must(refunds === 1 || !!back, 'shown as refunded, but Stripe has no refund');
  if (refunds) must(o.paymentStatus === Pay.REFUNDED || !!back, 'refunded at Stripe, not in the app');
  if (o.status === Status.CANCELLED && o.paymentStatus === Pay.PAID) {
    const asked = team.some((m) => m.text.includes('Refund the requester in the Stripe dashboard'));
    must(!!o.chargebackAt || asked || (back === 'bank' && team.length > 0), 'cancelled, but the money stays held');
  }
  if (o.status === Status.ACCEPTED) must(!!o.helperId && o.paymentStatus === Pay.PAID, 'accepted without helper or money');
  if (o.status === Status.PENDING) {
    must(!o.helperId && [Pay.PAID, Pay.REQUIRES_PAYMENT].includes(o.paymentStatus), 'open, but not as an open gig');
  }
  return wrong;
}

/** Nothing anyone was told is untrue of the gig now, and nobody who was not there missed the end. */
async function news(g: Gig, did: Array<Who | null>, before: Order): Promise<string[]> {
  const o = await a.order(g.id);
  const wrong: string[] = [];
  const mine = notes.filter((n) => n.orderId === g.id);
  const who = (id: string) => (['requester', 'helper', 'stranger'] as const).find((w) => g[w].id === id);
  const mails = [...a.mails, ...b.mails].filter((m) => m.text.includes(`"${o.title}"`) || m.text.includes('"Carry boxes"'));
  const said: Array<{ to: string; status?: string; message: string }> = [
    ...mine,
    ...mails.flatMap((m) => {
      const to = [g.requester, g.helper, g.stranger].find((u) => u.email === m.to)?.id;
      return to ? [{ to, message: m.text }] : [];
    }),
  ];
  const paid = a.transfersFor(o).length > 0;
  const refunded = a.refundsFor(o).length > 0 || !!takenBack.get(o.paymentIntentId);
  for (const n of said) {
    const bad =
      (n.status === 'COMPLETED' && o.status !== Status.COMPLETED) ||
      (n.status === 'CANCELLED' && o.status !== Status.CANCELLED) ||
      (PAID.test(n.message) && !paid) ||
      (REFUNDED.test(n.message) && !refunded);
    if (bad) wrong.push(`${who(n.to)} was told "${n.message.slice(0, 160)}" [${o.status} ${o.paymentStatus}]`);
  }
  const ended = [Status.COMPLETED, Status.CANCELLED].includes(o.status) && o.status !== before.status;
  if (ended) {
    for (const id of new Set([o.requesterId, o.helperId ?? before.helperId])) {
      // Who did something themselves saw it on their screen; an unpaid gig concerns nobody else
      if (!id || did.includes(who(id))) continue;
      const told = mine.some((n) => n.to === id && (n.status === o.status || n.status === 'PAYMENT_LOST'));
      if (!told) wrong.push(`${who(id)} never heard that the gig is ${o.status}: ${JSON.stringify(mine.filter((n) => n.to === id).map((n) => n.status ?? n.message))}`);
    }
  }
  return wrong;
}

/** Whoever still waits for something can get it, and then no money is left over. */
async function end(g: Gig): Promise<string[]> {
  for (const { type, object } of g.retry.splice(0)) await send(g, a, type, object);
  const wrong = g.retry.length ? [`Stripe is refused for good: ${g.retry[0].type}`] : [];
  let o = await a.order(g.id);
  if (o.chargebackAt) {
    await ACTIONS.won[1](g, a);
    o = await a.order(g.id);
  }
  try {
    if (o.status === Status.PENDING) await a.orders.cancelOrder(o.id, o.requesterId);
    else if (o.status === Status.ACCEPTED) {
      if (o.disputedAt || o.cancelDeclinedAt) await a.orders.resolveDispute(o.id, 'payout');
      else await a.orders.completeOrder(o.id, o.requesterId);
    }
  } catch (error) {
    wrong.push(`stuck in ${o.status}: ${error.message}`);
  }
  const held = async () => {
    const [{ count }] = await a.db.query(
    `SELECT (SELECT COUNT(*) FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%' AND now() - state_change > interval '1 second')
          + (SELECT COUNT(*) FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS count`,
    );
    return Number(count);
  };
  let count = await held();
  // A sweep can still be letting go of its own
  for (let i = 0; count && i < 20; i++) await pause(100), (count = await held());
  if (count) wrong.push(`${count} lock(s) left behind`);
  return [...wrong, ...(await money(g, 'at the end'))];
}

/** `stopAt`: the step before which the first one stops. Null once it has no such step. */
async function trial(state: string, first: string, second: string, stopAt = 0): Promise<string[] | null> {
  const people = { requester: await a.user('Ann'), helper: await a.user('Ben'), stranger: await a.user('Cat') };
  const id = await STATES[state][0](people);
  const gig: Gig = { id, ...people, retry: [] };
  notes.length = a.mails.length = b.mails.length = broken.length = 0;
  const before = await a.order(id);
  let results: PromiseSettledResult<boolean>[];
  if (stopAt) {
    let goOn!: () => void;
    const at = { stopAt, seen: 0, over: new Promise<void>((done) => (goOn = done)) };
    const one = halfWay.run(at, () => ACTIONS[first][1](gig, a));
    one.catch(() => undefined);
    for (const end = Date.now() + 3000; at.seen < stopAt && Date.now() < end; await pause(2)) {
      if (await Promise.race([one.then(() => true, () => true), pause(1)])) break;
    }
    if (at.seen < stopAt) {
      // No such step, unless in what goes on after the answer. Not left for the sweeps of the next trials
      goOn();
      await one.catch(() => undefined);
      await end(gig);
      return null;
    }
    const two = ACTIONS[second][1](gig, b);
    await Promise.race([two.catch(() => undefined), pause(250)]);
    goOn();
    results = await Promise.allSettled([one, two]);
  } else results = await Promise.allSettled([ACTIONS[first][1](gig, a), ACTIONS[second][1](gig, b)]);
  await pause(20);
  const wrong = results.flatMap((r) => (r.status === 'rejected' ? [`threw: ${r.reason.message}`] : []));
  const did = [first, second].flatMap((name, i) => {
    const r = results[i];
    return r.status === 'fulfilled' && r.value ? [ACTIONS[name][0]] : [];
  });
  // The team's script leaves a gig alone that someone else has taken: it never asks them to cancel
  const after = await a.order(id);
  if ([first, second].includes('suspend requester') && after.status === Status.ACCEPTED && !before.cancelRequestedAt) {
    if (after.cancelRequestedAt && ![first, second].includes('cancel')) wrong.push('the helper was asked to cancel');
  }
  const gone = async (who: string | null) => !!who && !!(await a.db.getRepository(User).findOneBy({ id: who }))?.deletedAt;
  if ([Status.PENDING, Status.ACCEPTED].includes(after.status) && ((await gone(after.requesterId)) || (await gone(after.helperId)))) {
    wrong.push(`someone who deleted their account still has this ${after.status} gig`);
  }
  wrong.push(...(await money(gig, 'after')), ...(await news(gig, did, before)), ...(await end(gig)), ...broken);
  return wrong.map((w) => `[${first} first, ${stopAt ? `stopped at ${stopAt}, ` : ''}then ${second}] ${w}`);
}

const PAIRS = Object.entries(STATES).filter(([state]) => !ONLY || state === ONLY).flatMap(([state, [, actions]]) =>
  [...actions, ...(LEAVING[state] ?? [])].flatMap((x, i, all) => all.slice(i + 1).map((y): [string, string, string] => [state, x, y])),
);

let stops = 0;
afterAll(() => void (HOLD && process.stdout.write(`Stopped ${stops} times half way\n`)));

describe('Every pair of things at once, on two servers', () => {
  it.each(PAIRS)('%s: "%s" and "%s"', async (state, x, y) => {
    if (!HOLD) return expect([...(await trial(state, x, y))!, ...(await trial(state, y, x))!]).toEqual([]);
    const wrong: string[] = [];
    for (const [one, two] of [[x, y], [y, x]]) {
      for (let n = HOLD === 'all' ? 1 : Number(HOLD); n < 100; n++) {
        const found = await trial(state, one, two, n);
        if (!found) break;
        stops++;
        wrong.push(...found);
        if (HOLD !== 'all') break;
      }
    }
    expect(wrong).toEqual([]);
  }, HOLD === 'all' ? 300_000 : 20000);
});
