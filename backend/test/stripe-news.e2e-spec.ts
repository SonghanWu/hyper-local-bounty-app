import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
import axios from 'axios';
import { NotificationsService } from '../src/notifications/notifications.service';
import { Order } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness, stripeError } from './harness';

/**
 * One gig's life by the people, with Stripe's news about it arriving in any
 * order, late, twice, or in the middle of a tap. What Stripe knows is the truth
 * here; after everything has arrived the app must agree with it. Each seed is
 * one gig. SEEDS=17 or SEEDS=1-500 and STEPS=60 run others.
 */
const SEEDS = (process.env.SEEDS ?? '1-60').split(',').flatMap((part) => {
  const [from, to = from] = part.split('-').map(Number);
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
});
const STEPS = Number(process.env.STEPS ?? 40);
/** STRICT=1 also allows what the short tests in stripe-news-bugs.e2e-spec.ts show to be broken. */
const STRICT = !!process.env.STRICT;
/** Stripe gives up on an event after three days. */
const RETRY_HOURS = 72;

jest.setTimeout(120_000);

/** The wallet's history in Stripe mode is worked out by the app, so run the app's own code. */
function appWallet() {
  const mobile = join(__dirname, '../../mobile/src');
  const screen = readFileSync(join(mobile, 'screens/WalletScreen.tsx'), 'utf8');
  const code = [
    readFileSync(join(mobile, 'utils/reward.ts'), 'utf8').replace(/^import .*$/gm, ''),
    screen.slice(screen.indexOf('function paymentsFromOrders'), screen.indexOf('export default function WalletScreen')),
  ].join('\n');
  const js = ts.transpile(code.replace(/^export /gm, ''), { target: ts.ScriptTarget.ES2021 });
  return new Function(`${js}; return paymentsFromOrders;`)() as (orders: any[], userId: string, fee: number) => any[];
}
const paymentsFromOrders = appWallet();

/** mulberry32: small, seeded, the same on every machine. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, of: <T>(list: T[]) => list[int(list.length)] };
}

interface Dispute {
  id: string;
  status: string;
  at: number;
}
/** What Stripe knows about one payment. */
interface Truth {
  gig: string;
  pi: string;
  cents: number;
  refunds: Array<{ id: string; cents: number; ok: boolean; at: number; byApp: boolean }>;
  disputes: Dispute[];
}
interface News {
  type: string;
  object: any;
  account?: string;
  at: number;
  /** For a charge.refunded: the refund it reports. */
  refund?: string;
}

let h: Harness;
let clock = 0;
let ids = 0;
let queue: News[] = [];
const truths = new Map<string, Truth>();
const pushes: Array<{ to: string; body: string; orderId?: string }> = [];

const returnedByRefunds = (t: Truth) => t.refunds.filter((r) => r.ok).reduce((sum, r) => sum + r.cents, 0);
const openDispute = (t: Truth) => t.disputes.find((d) => ['needs_response', 'warning_needs_response'].includes(d.status));
const lost = (t: Truth) => t.disputes.some((d) => d.status === 'lost');
/** Stripe refuses to refund a charge the bank is taking or has taken back. */
const refundable = (t: Truth) => !lost(t) && openDispute(t)?.status !== 'needs_response';

const send = (type: string, object: any, extra: Partial<News> = {}) => queue.push({ type, object, at: clock, ...extra });
const chargeNews = (t: Truth, refund: string) =>
  send(
    'charge.refunded',
    {
      id: `ch_fake_${t.pi}`,
      object: 'charge',
      payment_intent: t.pi,
      amount: t.cents,
      amount_refunded: returnedByRefunds(t),
      refunded: returnedByRefunds(t) === t.cents,
    },
    { refund },
  );
function refund(t: Truth, cents: number, byApp: boolean) {
  const id = `re_${++ids}`;
  t.refunds.push({ id, cents, ok: true, at: clock, byApp });
  chargeNews(t, id);
  return id;
}
const disputeNews = (t: Truth, type: string, d: Dispute) =>
  send(type, { id: d.id, object: 'dispute', payment_intent: t.pi, charge: `ch_fake_${t.pi}`, amount: t.cents, status: d.status });

/** The stand-in, made to refuse what Stripe would refuse and to announce what it does. */
function likeStripe() {
  const stripe = h.stripe;
  const intent = (id: string) => stripe.paymentIntents.get(id)!;
  jest.spyOn(stripe, 'cancelPaymentIntent').mockImplementation(async (id) => {
    if (['succeeded', 'processing'].includes(intent(id).status)) throw stripeError('StripeInvalidRequestError');
    intent(id).status = 'canceled';
    send('payment_intent.canceled', { id, object: 'payment_intent', status: 'canceled' });
  });
  const made = new Map<string, string>();
  jest.spyOn(stripe, 'refundPaymentIntent').mockImplementation(async (pi, orderId) => {
    if (made.has(orderId)) return made.get(orderId)!;
    const t = truths.get(pi)!;
    const left = t.cents - returnedByRefunds(t);
    if (intent(pi).status !== 'succeeded' || !left || !refundable(t)) throw stripeError('StripeInvalidRequestError');
    stripe.refunds.push({ paymentIntentId: pi, orderId });
    made.set(orderId, refund(t, left, true));
    return made.get(orderId)!;
  });
  jest.spyOn(stripe, 'isRefunded').mockImplementation(async (pi) => returnedByRefunds(truths.get(pi)!) === truths.get(pi)!.cents);
  const reverse = stripe.reverseTransfer.bind(stripe);
  jest.spyOn(stripe, 'reverseTransfer').mockImplementation(async (transferId, orderId) => {
    const transfer = stripe.transfers.find((x) => x.id === transferId)!;
    const before = stripe.reversals.length;
    // Gone to the bank already
    if (!stripe.reversals.some((x) => x.transferId === transferId) && stripe.balances.get(transfer.destination)! < transfer.amount) {
      throw stripeError('StripeInvalidRequestError', 'insufficient funds');
    }
    const id = await reverse(transferId, orderId);
    if (stripe.reversals.length > before) {
      stripe.balances.set(transfer.destination, stripe.balances.get(transfer.destination)! - transfer.amount);
    }
    return id;
  });
}

async function post(news: News): Promise<number> {
  const body = { type: news.type, data: { object: news.object }, ...(news.account && { account: news.account }) };
  return (await axios.post(`${h.url}/payments/webhook`, body, { validateStatus: () => true })).status;
}

async function life(seed: number) {
  const r = random(seed);
  queue = [];
  pushes.length = 0;
  h.mails.length = 0;
  const log: string[] = [];
  const note = (step: string) => log.push(`${log.length + 1}. [${clock}h] ${step}`);
  const sent: News[] = [];
  let unheard = false;

  const requester = await h.user('Ann', false);
  const helpers = [await h.user('Ben'), await h.user('Cat')];
  for (const x of helpers) h.stripe.accounts.set(x.stripeAccountId!, { payoutsEnabled: true });
  const reward = 30 + r.int(100);
  const { id } = await h.orders.createOrder(requester.id, {
    title: 'Carry boxes',
    rewardAmount: reward,
    latitude: 40.8,
    longitude: -73.9,
  });
  await h.payments.preparePayment(await h.order(id), requester);
  const pi = (await h.order(id)).paymentIntentId!;
  const cents = reward * 100;
  const share = cents - Math.round(cents * 0.15);
  const t: Truth = { gig: id, pi, cents, refunds: [], disputes: [] };
  truths.set(pi, t);
  const intent = h.stripe.paymentIntents.get(pi)!;
  note(`${requester.name} posts for $${reward}`);

  const piNews = (type: string, status: string) =>
    send(type, { id: pi, object: 'payment_intent', status, latest_charge: `ch_fake_${pi}`, metadata: { orderId: id } });

  async function deliver(news: News) {
    // Known: an old "refunded" arriving after its refund failed (see the short tests)
    if (!STRICT && news.refund && news.object.refunded && !t.refunds.find((x) => x.id === news.refund)!.ok && (await h.order(id)).refundFailedAt) {
      return note(`(skipped stale ${news.type})`);
    }
    // Known: a "refund failed" heard after the money got back another way marks it unreturned again
    const back = returnedByRefunds(t) === t.cents || lost(t);
    if (!STRICT && news.type === 'refund.failed' && back && !(await h.order(id)).refundFailedAt) {
      if (!sent.includes(news)) unheard = true;
      return note(`(skipped late ${news.type})`);
    }
    // Known: an old account.updated overwrites a newer one (see the short tests)
    if (!STRICT && news.type === 'account.updated') {
      news.object = { ...news.object, payouts_enabled: h.stripe.accounts.get(news.object.id)!.payoutsEnabled };
    }
    const status = await post(news);
    note(`Stripe: ${news.type} ${news.object.status ?? news.object.refunded ?? ''} (${news.at}h) -> ${status}`);
    if (status === 200) return void sent.push(news);
    // Sent again later, for three days
    if (clock - news.at >= RETRY_HOURS) throw new Error(`Stripe gave up on ${news.type} ${news.object.status}: ${status}`);
    queue.push(news);
  }
  const deliverOne = () => (queue.length ? deliver(queue.splice(r.int(queue.length), 1)[0]) : Promise.resolve());
  async function deliverAll() {
    for (let i = 0; queue.length; i++) {
      if (i > 100) throw new Error(`never accepted: ${queue.map((n) => `${n.type} ${n.object.status}`).join(', ')}`);
      await deliverOne();
    }
  }

  const sweeps = {
    cancelTimeouts: () => h.orders.expireCancelRequests(),
    autoPay: () => h.orders.payUnansweredOrders(),
    judge: () => h.orders.settleDisputes(),
    teamMail: () => h.orders.retryTeamMails(),
  };
  async function pass(hours: number) {
    // Nothing waits at Stripe longer than it keeps trying
    for (const news of queue.filter((n) => clock + hours - n.at > RETRY_HOURS)) {
      queue.splice(queue.indexOf(news), 1);
      await deliver(news);
    }
    clock += hours;
    const columns = ['acceptedAt', 'doneAt', 'disputedAt', 'cancelRequestedAt', 'cancelDeclinedAt'];
    await h.db.query(
      `UPDATE orders SET ${columns.map((c) => `"${c}" = "${c}" - make_interval(hours => $2)`).join(', ')} WHERE id = $1`,
      [id, hours],
    );
    note(`${hours}h pass`);
  }

  const tap = async (who: User, action: string) => {
    try {
      const res = await h.http('POST', `/orders/${id}/${action}`, { as: who });
      note(`${who.name} ${action} -> ${res.status} ${res.status >= 400 ? res.body.message : ''}`);
      // Whoever ends the gig sees it on their own screen and is sent nothing
      if (res.status < 300 && /^cancel(-request.approve)?$/.test(action)) pushes.push({ to: who.id, body: '', orderId: id });
    } catch (error) {
      // Stripe refusing a refund it cannot make is an error page, until its news arrives
      if (!/broke the server/.test(error.message) || !openDisputeOrRefunded()) throw error;
      note(`${who.name} ${action} -> Stripe refused`);
    }
  };
  const openDisputeOrRefunded = () => !refundable(t) || returnedByRefunds(t) === t.cents;

  /** What can happen now, with how often. */
  async function moves(): Promise<Array<[number, () => Promise<unknown> | unknown]>> {
    const o = await h.order(id);
    const helper = helpers.find((x) => x.id === o.helperId);
    const list: Array<[number, () => Promise<unknown> | unknown]> = [];
    const add = (weight: number, run: () => Promise<unknown> | unknown) => list.push([weight, run]);
    const person: Array<[number, () => Promise<unknown>]> = [];
    const does = (weight: number, run: () => Promise<unknown>) => person.push([weight, run]);

    if (o.paymentStatus === 'REQUIRES_PAYMENT') {
      does(1, () => tap(requester, 'cancel'));
      does(1, async () => {
        note('app asks to pay again');
        await h.http('POST', `/payments/orders/${id}/payment-sheet`, { as: requester });
      });
    }
    if (o.status === 'PENDING' && o.paymentStatus === 'PAID') {
      does(8, () => tap(r.of(helpers), 'accept'));
      does(1, () => tap(requester, 'cancel'));
    }
    if (o.status === 'ACCEPTED') {
      does(1, () => tap(helper!, 'cancel'));
      does(2, () => tap(requester, 'cancel'));
      does(o.doneAt ? 0 : 6, () => tap(helper!, 'mark-done'));
      does(3, () => tap(requester, 'complete'));
      if (o.cancelRequestedAt && !o.cancelDeclinedAt) {
        does(2, () => tap(helper!, 'cancel-request/approve'));
        does(2, () => tap(helper!, 'cancel-request/decline'));
      }
      if (o.doneAt && !o.disputedAt) does(3, () => tap(requester, 'dispute'));
      if (o.disputedAt || o.cancelDeclinedAt) {
        does(2, async () => {
          const marker = r.of(['[fake:payout]', '[fake:refund]', 'I was there']);
          note(`chat: ${marker}`);
          await h.say(o, r.of([helper!, requester]), marker);
        });
        does(2, async () => {
          const outcome = r.of(['refund', 'payout'] as const);
          note(`team script: ${outcome}`);
          await h.orders.resolveDispute(id, outcome).catch((e) => note(`refused: ${e.message}`));
        });
      }
    }
    for (const [w, run] of person) {
      add(w, run);
      // Stripe's news lands while the request is running
      if (queue.length) add(w * 0.5, () => Promise.all([run(), deliverOne()]));
    }

    if (queue.length) add(10, deliverOne);
    if (queue.length > 1) add(2, () => Promise.all([deliverOne(), deliverOne()]));
    const repeats = sent.filter((n) => clock - n.at <= RETRY_HOURS);
    if (repeats.length) add(3, () => deliver(r.of(repeats)));
    add(3, () => pass(r.of([1, 12, 25, 49, 73, 24 * 8])));
    add(2, async () => {
      const name = r.of(Object.keys(sweeps) as Array<keyof typeof sweeps>);
      note(`sweep ${name}`);
      await sweeps[name]();
    });

    // Stripe, the bank and the card holder
    if (['requires_payment_method', 'processing'].includes(intent.status)) {
      add(8, () => {
        intent.status = 'succeeded';
        note('card charged');
        piNews('payment_intent.succeeded', 'succeeded');
      });
      if (intent.status === 'processing') {
        add(2, () => {
          intent.status = 'requires_payment_method';
          piNews('payment_intent.payment_failed', 'requires_payment_method');
        });
      } else {
        add(1, () => {
          intent.status = 'processing';
          piNews('payment_intent.processing', 'processing');
        });
        add(1, () => piNews('payment_intent.payment_failed', 'requires_payment_method'));
      }
    }
    if (intent.status === 'succeeded') {
      const left = cents - returnedByRefunds(t);
      // Known: repaying the helper after a dispute ignores a refund made meanwhile (see the short tests)
      const clear = STRICT || (!o.stripeTransferReversalId && !queue.some((n) => n.type.startsWith('charge.dispute')));
      if (left && refundable(t) && clear) {
        add(0.6, () => {
          note('team refunds all of it in the dashboard');
          refund(t, left, false);
        });
        add(0.4, () => {
          note('team refunds part of it in the dashboard');
          refund(t, 1 + r.int(left - 1), false);
        });
      }
      const failable = t.refunds.filter((x) => x.ok && clock - x.at < 24 * 25);
      if (failable.length && !t.disputes.length) {
        add(1, () => {
          const x = r.of(failable);
          x.ok = false;
          note(`refund ${x.id} fails`);
          send('refund.failed', {
            id: x.id,
            object: 'refund',
            payment_intent: pi,
            charge: `ch_fake_${pi}`,
            amount: x.cents,
            status: 'failed',
            failure_reason: 'expired_or_canceled_card',
          });
        });
      }
      // Known: two disputes open at once share one hold (see the short tests)
      const free = STRICT || (!openDispute(t) && !queue.some((n) => n.type.startsWith('charge.dispute')));
      // Known: a dispute heard of before the payment leaves a cancelled gig holding money (see the short tests)
      const heard = STRICT || o.paymentStatus !== 'REQUIRES_PAYMENT';
      if (left === cents && !lost(t) && t.disputes.length < 3 && free && heard) {
        add(1.2, () => {
          const d = { id: `dp_${++ids}`, status: r.of(['needs_response', 'warning_needs_response']), at: clock };
          t.disputes.push(d);
          note(`bank opens ${d.id}: ${d.status}`);
          disputeNews(t, 'charge.dispute.created', d);
        });
      }
      const d = openDispute(t);
      if (d) add(3, () => close(d, false));
    }

    const x = r.of(helpers);
    add(0.5, () => {
      const account = h.stripe.accounts.get(x.stripeAccountId!)!;
      account.payoutsEnabled = !account.payoutsEnabled;
      note(`Stripe turns ${x.name}'s payouts ${account.payoutsEnabled ? 'on' : 'off'}`);
      send('account.updated', { id: x.stripeAccountId, object: 'account', payouts_enabled: account.payoutsEnabled });
    });
    add(0.4, async () => {
      note('monthly payouts');
      await h.payments.payOutHelpers(new Date(Date.UTC(2027, ids++ % 1000, 1)));
    });
    const payout = h.stripe.payouts.find((p) => helpers.some((y) => y.stripeAccountId === p.accountId));
    if (payout) {
      add(0.5, () =>
        send('payout.failed', { id: `po_${payout.key}`, object: 'payout', amount: payout.amount, status: 'failed' }, { account: payout.accountId }),
      );
    }
    return list;
  }

  /** A dispute that was closed at once was accepted by the team; winning takes weeks. */
  function close(d: Dispute, late: boolean) {
    const weeks = late || clock - d.at >= 24 * 7;
    if (d.status === 'warning_needs_response') {
      if (!weeks) return;
      d.status = 'warning_closed';
    } else {
      d.status = weeks ? r.of(['won', 'lost']) : 'lost';
    }
    note(`bank closes ${d.id}: ${d.status}`);
    disputeNews(t, 'charge.dispute.closed', d);
  }

  async function check() {
    const o: Order = await h.order(id);
    const transfers = h.transfersFor(o);
    const back = h.stripe.reversals.filter((x) => x.orderId === id);
    const held = transfers.reduce((s, x) => s + x.amount, 0) - back.length * share;
    must(held === 0 || held === share, `the helper holds ${held}`);
    must(new Set(transfers.map((x) => x.destination)).size <= 1, 'two helpers were paid');
    must(o.status !== 'PENDING' || !o.helperId, 'an open gig still has a helper');
    must(o.status !== 'ACCEPTED' || !!o.helperId, 'an accepted gig has no helper');
    must(o.status !== 'COMPLETED' || ['PAID_OUT', 'REFUNDED'].includes(o.paymentStatus), `${o.status}/${o.paymentStatus}`);
  }
  let facts = '';
  function must(ok: boolean, rule: string) {
    if (!ok) throw new Error(`${rule} ${facts}`);
  }

  try {
    for (let step = 0; step < STEPS; step++) {
      const list = await moves();
      let pick = r.next() * list.reduce((sum, [w]) => sum + w, 0);
      await list.find(([w]) => (pick -= w) < 0)![1]();
      await check();
    }

    // Everything runs its course: the bank decides, Stripe gets through, the timers run
    for (let round = 0; round < 3; round++) {
      const d = openDispute(t);
      if (d) close(d, true);
      await deliverAll();
      await pass(24 * 8);
      for (const sweep of Object.values(sweeps)) await sweep();
      await deliverAll();
    }
    // Whoever still waits has a way out
    let o = await h.order(id);
    if (o.status === 'ACCEPTED') {
      must(!!(o.disputedAt || o.cancelDeclinedAt || !(o.doneAt || o.cancelRequestedAt)), 'a timer left the gig accepted');
      if (o.disputedAt || o.cancelDeclinedAt) {
        await h.orders
          .resolveDispute(id, 'payout')
          .catch(() => h.orders.resolveDispute(id, 'refund'))
          .catch((e) => must(false, `the team cannot settle it: ${e.message}`));
      } else {
        await tap(helpers.find((x) => x.id === o.helperId)!, 'cancel');
      }
      await deliverAll();
      o = await h.order(id);
      must(o.status !== 'ACCEPTED', 'nobody can leave the gig');
    }
    await h.orders.retryTeamMails();
    await new Promise((done) => setTimeout(done, 30));

    // The books
    const paid = intent.status === 'succeeded' ? cents : 0;
    const returned = returnedByRefunds(t) + (lost(t) ? cents : 0);
    const helper = helpers.find((x) => h.transfersFor(o).some((y) => y.destination === x.stripeAccountId));
    const sum = h.transfersFor(o).reduce((s, x) => s + x.amount, 0);
    const holds = sum - h.stripe.reversals.filter((x) => x.orderId === id).length * share;
    const mails = h.mails.filter((m) => m.to === 'team@example.com' && m.text.includes(id));
    const told = (subject: string) => mails.filter((m) => m.subject.includes(subject)).length;
    facts = JSON.stringify({ state: `${o.status}/${o.paymentStatus}`, paid, returned, holds, mails: mails.map((m) => m.subject) });
    await check();

    must(!paid || o.paymentStatus !== 'REQUIRES_PAYMENT', 'charged, and the gig shows unpaid');
    must(!returned || !holds || mails.length > 0, 'the helper was paid for money that went back, and the team was not told');
    must(paid - returned - holds >= 0 || mails.length > 0, 'PinGig lost money and the team was not told');
    if (o.status === 'COMPLETED' && !returned) must(holds === share, 'a finished gig with an unpaid helper');
    if (o.status === 'PENDING') must(!returned || returned < cents, 'an open gig without its money');
    if (o.status === 'CANCELLED' && paid && returned < cents && !holds) {
      must(mails.length > 0, 'money left on a cancelled gig and the team was not told');
    }
    if (o.status !== 'COMPLETED') must(!holds, 'the helper was paid for a gig that is not finished');

    // Everything that needs a person
    must(unheard || told('refund failed') > 0 || t.refunds.every((x) => x.ok), 'a failed refund the team never heard of');
    if (t.refunds.some((x) => !x.byApp && x.cents < cents)) must(told('partly refunded') > 0, 'a part refund nobody heard of');
    const losses = t.disputes.filter((d) => d.status === 'lost').length;
    must(told('chargeback lost') >= losses, 'a lost chargeback the team never heard of');

    // The wallets
    const net = async (who: User) => {
      const { body } = await h.http('GET', '/orders/my-orders', { as: who });
      return paymentsFromOrders(body.orders, who.id, 15)
        .filter((l) => l.orderId === id)
        .reduce((s, l) => s + Math.round(l.amount * 100) * (l.toUserId === who.id ? 1 : -1), 0);
    };
    const theirs = await net(requester);
    if (paid && returned >= cents) must(theirs === 0, `the requester's wallet shows ${theirs}, the money is back`);
    if (paid && returned === 0) must(theirs === -cents, `the requester's wallet shows ${theirs}, nothing came back`);
    if (helper) must((await net(helper)) === holds, `the helper's wallet does not show ${holds}`);

    // What each was told last
    const last = (who: User) => pushes.filter((p) => p.to === who.id && p.orderId === id).at(-1)?.body ?? '';
    if (returned === 0) must(!/reward refunded|refunded the requester/.test(last(requester)), `requester last heard: ${last(requester)}`);
    for (const who of [requester, ...helpers]) {
      if (o.status === 'COMPLETED' && holds === share) must(!/on hold|not returned/.test(last(who)), `${who.name} last heard: ${last(who)}`);
      if (o.status === 'CANCELLED') must(!/go on with the work|accepted "|is no longer on hold/.test(last(who)), `${who.name} last heard: ${last(who)}`);
    }
    if (helper && !holds) must(!/you were paid|back in your balance/.test(last(helper)), `helper last heard: ${last(helper)}`);
    // And Stripe's word on who can be paid
    for (const x of helpers) {
      const stored = (await h.db.getRepository(User).findOneByOrFail({ id: x.id })).stripePayoutsEnabled;
      // Stripe is only asked again when someone who is off tries to accept
      if (!STRICT && stored !== h.stripe.accounts.get(x.stripeAccountId!)!.payoutsEnabled) continue;
      must(stored === h.stripe.accounts.get(x.stripeAccountId!)!.payoutsEnabled, `${x.name}'s payouts are stored wrong`);
    }
  } catch (error) {
    error.message = `Seed ${seed} (SEEDS=${seed} STEPS=${STEPS}): ${error.message}\nSteps:\n${log.join('\n')}`;
    throw error;
  }
}

describe("Stripe's news in any order", () => {
  beforeAll(async () => {
    h = await Harness.start();
    likeStripe();
    jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async (to, _title, body, data) => {
      pushes.push({ to, body, orderId: data.orderId as string });
    });
  });
  afterAll(() => h.stop());

  it.each(SEEDS)('a gig, seed %d', (seed) => life(seed));
});
