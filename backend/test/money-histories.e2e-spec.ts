/**
 * Random histories of everything that moves money or can go wrong with it,
 * through the gateway production runs, checked after every step against the
 * stand-in's own books (charges, refunds, transfers, reversals, payouts).
 * A failure prints its seed and steps: MONEY_SEEDS=17 replays it.
 */
import { HttpException } from '@nestjs/common';
import axios from 'axios';
import { readFileSync } from 'fs';
import { join } from 'path';
import Stripe from 'stripe';
import * as ts from 'typescript';
import { Order } from '../src/orders/order.entity';
import { CancelAnswer } from '../src/orders/orders.service';
import { StripeGateway } from '../src/payments/stripe-gateway';
import { UsersService } from '../src/users/users.service';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';
import { StripeStandIn } from './stripe-stand-in';
import { secondServer } from './two-servers';

jest.setTimeout(30000);

const SECRET = 'whsec_platform_unit_test';
const CONNECT = 'whsec_connect_unit_test';
const SEEDS = process.env.MONEY_SEEDS?.split(',').map(Number) ?? Array.from({ length: 60 }, (_, i) => i + 1);

/** mulberry32, as in money-journeys */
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

/** The app's own wallet, worked out from GET my-orders. */
const paymentsFromOrders = (() => {
  const src = (file: string) => readFileSync(join(__dirname, '../../mobile/src', file), 'utf8');
  const screen = src('screens/WalletScreen.tsx');
  const code = [
    src('utils/reward.ts').replace(/^import .*$/gm, ''),
    screen.slice(screen.indexOf('function paymentsFromOrders'), screen.indexOf('export default function WalletScreen')),
  ].join('\n');
  const js = ts.transpile(code.replace(/^export /gm, ''), { target: ts.ScriptTarget.ES2021 });
  return new Function(`${js}; return paymentsFromOrders;`)();
})();

const stripe = new StripeStandIn();
const post = async (server: Harness, event: Event) => {
  const { payload, signature } = stripe.signed(event.type, event.object, event.account ? CONNECT : SECRET, event.account);
  const { status } = await axios.post(`${server.url}/payments/webhook`, payload, {
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature },
    validateStatus: () => true,
  });
  return status;
};
let h: Harness;
let other: Harness;

beforeAll(async () => {
  stripe.writeMs = 0;
  await stripe.start();
  h = await Harness.start();
  other = await secondServer(h);
  // Paydays and sweeps are for everybody, and other files leave hundreds of helpers whose accounts this Stripe doesn't know
  await h.db.query('TRUNCATE users CASCADE');
  for (const server of [h, other]) {
    const gateway = new StripeGateway('sk_unit_test', SECRET, CONNECT);
    (gateway as any).stripe = new Stripe('sk_unit_test', {
      host: '127.0.0.1',
      port: stripe.port,
      protocol: 'http',
      // Lost is lost: no quiet second try
      maxNetworkRetries: 0,
      timeout: 10_000,
    });
    (server.payments as any).gateway = gateway;
  }
});
afterAll(async () => {
  await other.stop();
  await h.stop();
  await stripe.stop();
});
afterEach(() => expect(stripe.unaccepted).toEqual([]));

interface Gig {
  id: string;
  requester: User;
  helpers: User[];
  cents: number;
  /** The open chargeback, and how much of the payment it asks for */
  dispute?: { id: string; amount: number };
  /** Taken by the bank for good */
  bankCents: number;
  disputes: number;
  dashboardRefunded: boolean;
  refundFailed: boolean;
}

interface Event {
  type: string;
  object: any;
  account?: string;
}

const ROUTES = [
  'POST /v1/transfers',
  'GET /v1/transfers',
  'POST /v1/transfers/:id/reversals',
  'POST /v1/refunds',
  'GET /v1/refunds',
  'GET /v1/payment_intents/:id',
  'POST /v1/payment_intents/:id/cancel',
  'POST /v1/payouts',
  'GET /v1/payouts',
  'GET /v1/accounts/:id',
  'POST /v1/accounts/:id',
  'GET /v1/balance',
];

let months = 0;

async function history(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T>(of: T[]) => of[Math.floor(r() * of.length)];
  const chance = (p: number) => r() < p;
  let server = h;
  const outbox: Event[] = [];
  const firstMail = h.mails.length;
  const otherFirstMail = other.mails.length;
  const mails = () => [...h.mails.slice(firstMail), ...other.mails.slice(otherFirstMail)];
  stripe.trouble.length = 0;

  const userNow = (id: string) => h.db.getRepository(User).findOneByOrFail({ id });

  const deliver = async () => {
    for (const event of [...outbox]) {
      const status = await post(server, event);
      if (status === 200) outbox.splice(outbox.indexOf(event), 1);
      log.push(`  event ${event.type} ${event.object.status ?? ''} → ${status}`);
    }
  };
  const news = (type: string, object: object, account?: string) =>
    outbox.push({ type, object: JSON.parse(JSON.stringify(object)), account });

  const onboard = async (person: User) => {
    await server.payments.startOnboarding(await userNow(person.id));
    const account = stripe.accounts.get((await userNow(person.id)).stripeAccountId);
    Object.assign(account, { payouts_enabled: true, details_submitted: true });
    news('account.updated', { id: account.id }, account.id);
  };

  const requester = await h.user('Rita', false);
  const helpers = [await h.user('Hank', false), await h.user('Hugo', false)];
  for (const person of helpers) await onboard(person);
  await deliver();

  const gigs: Gig[] = [];
  for (let i = 0; i < (chance(0.3) ? 2 : 1); i++) {
    const cents = pick([1000, 2000, 3333, 4000]);
    const { id } = await h.orders.createOrder(requester.id, {
      title: 'Carry boxes',
      rewardAmount: cents / 100,
      latitude: 40.8,
      longitude: -73.9,
    });
    gigs.push({ id, requester, helpers, cents, bankCents: 0, disputes: 0, dashboardRefunded: false, refundFailed: false });
  }

  const order = (gig: Gig) => h.order(gig.id);
  const intentOf = async (gig: Gig) => stripe.intents.get((await order(gig)).paymentIntentId);
  const accountOf = async (person: User) => stripe.accounts.get((await userNow(person.id)).stripeAccountId);
  const ledger = async (gig: Gig) => {
    const o = await order(gig);
    const intent = stripe.intents.get(o.paymentIntentId);
    const sum = (list: any[]) => list.reduce((s, x) => s + x.amount, 0);
    const transfers = stripe.transfers.filter((t) => t.transfer_group === `order_${gig.id}`);
    return {
      o,
      charged: (intent?.amount_received ?? 0) as number,
      refunded: sum(stripe.refunds.filter((x) => x.payment_intent === o.paymentIntentId && x.status !== 'failed')),
      transfers,
      helper: sum(transfers) - sum(stripe.reversals.filter((x) => transfers.some((t) => t.id === x.transfer))),
    };
  };

  const age = async (gig: Gig, column: 'doneAt' | 'cancelRequestedAt' | 'disputedAt') => {
    const o = await order(gig);
    if (o[column]) await h.set(gig.id, { [column]: new Date(Date.now() - 100 * HOUR) });
  };
  const sweep = async () => {
    await server.orders.expireCancelRequests();
    await server.orders.payUnansweredOrders();
    await server.orders.repayOwedHelpers();
    await server.orders.retryTeamMails();
  };
  const nextPayday = () => Date.UTC(2057 + Math.floor(months / 12), months++ % 12, 1, 12);
  const payday = () => server.payments.payOutHelpers(new Date(nextPayday()));

  const openDispute = async (gig: Gig) => {
    const intent = await intentOf(gig);
    if (!intent?.amount_received || gig.dispute || gig.disputes >= 2) return;
    const left = (await ledger(gig)).charged - (await ledger(gig)).refunded - gig.bankCents;
    if (left <= 0) return;
    const amount = chance(0.3) ? Math.floor(left / 2) : left;
    const event = stripe.dispute(intent.id);
    gig.dispute = { id: `${event.id}_${++gig.disputes}`, amount };
    news('charge.dispute.created', { ...event, id: gig.dispute.id, amount });
  };
  const closeDispute = async (gig: Gig, status: 'won' | 'lost') => {
    if (!gig.dispute) return;
    const intent = await intentOf(gig);
    const { id, amount } = gig.dispute;
    gig.dispute = undefined;
    if (status === 'lost') gig.bankCents += amount;
    else stripe.charges.get(intent.latest_charge).disputed = false;
    news('charge.dispute.closed', { id, object: 'dispute', payment_intent: intent.id, amount, status });
  };

  const actions: Array<[number, string, (gig: Gig) => Promise<unknown>]> = [
    [10, 'pay', async (gig) => {
      await server.payments.preparePayment(await order(gig), requester);
      const intent = await intentOf(gig);
      if (intent.status !== 'requires_payment_method') return;
      news('payment_intent.succeeded', stripe.pay(intent.id));
      // The news is late
      if (chance(0.2)) throw new HttpException('news held back', 400);
    }],
    [3, 'pay news again', async (gig) => {
      const intent = await intentOf(gig);
      if (intent?.status === 'succeeded') news('payment_intent.succeeded', intent);
    }],
    [4, 'requester cancels', (gig) => server.orders.cancelOrder(gig.id, requester.id)],
    [10, 'accept', (gig) => server.orders.acceptOrder(gig.id, pick(helpers).id)],
    [3, 'helper drops out', async (gig) => server.orders.cancelOrder(gig.id, (await order(gig)).helperId)],
    [2, 'helper answers cancel', async (gig) =>
      server.orders.answerCancelRequest(gig.id, (await order(gig)).helperId, pick([CancelAnswer.APPROVE, CancelAnswer.DECLINE]))],
    [8, 'mark done', async (gig) => server.orders.markDone(gig.id, (await order(gig)).helperId)],
    [8, 'confirm', (gig) => server.orders.completeOrder(gig.id, requester.id)],
    [4, '72 hours pass', async (gig) => (await age(gig, 'doneAt'), await age(gig, 'cancelRequestedAt'), sweep())],
    [2, 'dispute', (gig) => server.orders.disputeOrder(gig.id, requester.id)],
    [2, 'team settles', (gig) => server.orders.resolveDispute(gig.id, pick(['refund', 'payout']))],
    [6, 'chargeback', openDispute],
    [4, 'chargeback won', (gig) => closeDispute(gig, 'won')],
    [3, 'chargeback lost', (gig) => closeDispute(gig, 'lost')],
    [2, 'dashboard refund', async (gig) => {
      const intent = await intentOf(gig);
      const { charged, refunded } = await ledger(gig);
      if (!intent || gig.dispute || gig.bankCents || refunded >= charged) return;
      stripe.refunds.push({ id: `re_dash_${gig.id}_${stripe.refunds.length}`, amount: charged - refunded, payment_intent: intent.id, metadata: {}, status: 'succeeded' });
      gig.dashboardRefunded = true;
      news('charge.refunded', { id: intent.latest_charge, payment_intent: intent.id, refunded: true, amount_refunded: charged });
    }],
    [2, 'refund fails', async (gig) => {
      const intent = await intentOf(gig);
      const refund = intent && stripe.refunds.find((x) => x.payment_intent === intent.id && x.status !== 'failed');
      if (!refund) return;
      refund.status = 'failed';
      gig.refundFailed = true;
      news('refund.failed', refund);
    }],
    [2, 'account gone', async () => void stripe.accounts.delete((await userNow(pick(helpers).id)).stripeAccountId)],
    [3, 'transfers refused', async () => {
      const account = await accountOf(pick(helpers));
      if (account) account.refusesTransfers = true;
    }],
    [2, 'payouts paused', async () => {
      const account = await accountOf(pick(helpers));
      if (!account) return;
      account.payouts_enabled = false;
      account.refusesPayouts = true;
      news('account.updated', { id: account.id }, account.id);
    }],
    [4, 'account repaired', async () => {
      const person = pick(helpers);
      const account = await accountOf(person);
      if (account) account.refusesTransfers = account.refusesPayouts = false;
      await onboard(person);
    }],
    [4, 'payday', async () => (stripe.settle(), payday())],
    // A deploy at payday: two servers, whose runs began in different hours
    [3, 'payday on both', async () => {
      stripe.settle();
      const at = nextPayday();
      await Promise.all([h.payments.payOutHelpers(new Date(at)), other.payments.payOutHelpers(new Date(at + pick([0, HOUR])))]);
    }],
    [2, 'bank returns a payout', async () => {
      const payout = pick(stripe.payouts.filter((p) => p.status === 'pending' && stripe.accounts.has(p.account)));
      if (!payout) return;
      stripe.failPayout(payout.id);
      news('payout.failed', payout, payout.account);
    }],
    [1, 'delete account', () => h.get(UsersService).deleteAccount(pick([requester, ...helpers]).id)],
    [1, 'suspend', async () => {
      const person = pick([requester, ...helpers]);
      await h.get(UsersService).suspend(person.id);
      await server.orders.closeGigsOfSuspended(person.id);
      await h.get(UsersService).unsuspend(person.id);
    }],
    [6, 'Stripe trouble', async () => void stripe.trouble.push({ route: pick(ROUTES), status: pick(['lost', 'lost', 500, 429]) })],
    [3, 'other server', async () => void (server = server === h ? other : h)],
    [2, 'sweep', sweep],
    [2, 'sweeps on both', async () => Promise.all([h, other].map(async (s) => {
      await s.orders.repayOwedHelpers();
      await s.orders.payUnansweredOrders();
    }))],
  ];
  const total = actions.reduce((s, a) => s + a[0], 0);

  /** Refusals and Stripe's troubles are part of a history; a bug in the code is not. */
  const attempt = async (work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      if (!(error instanceof HttpException) && !String(error.type).startsWith('Stripe')) throw error;
      log.push(`  ${error.message}`);
    }
  };

  async function check(atEnd: boolean) {
    for (const [i, gig] of gigs.entries()) {
      const { o, charged, refunded, transfers, helper } = await ledger(gig);
      const net = gig.cents - Math.round(gig.cents * 0.15);
      const told = mails().filter((m) => m.text.includes(gig.id));
      const facts = () =>
        JSON.stringify({
          gig: i, status: o.status, payment: o.paymentStatus, charged, refunded, bank: gig.bankCents, helper, net,
          dispute: !!gig.dispute, chargebackAt: !!o.chargebackAt, reversal: !!o.stripeTransferReversalId,
          returnedAt: !!o.returnedAt, bankReturnedAt: !!o.bankReturnedAt, refundFailedAt: !!o.refundFailedAt,
          mails: told.map((m) => m.subject + ': ' + m.text.split('\n').slice(0, 3).join(' ')),
        });
      const must = (ok: boolean, rule: string) => {
        if (!ok) throw new Error(`${rule}: ${facts()}`);
      };
      must(refunded + gig.bankCents <= charged, 'returned to the requester twice');
      must(helper === 0 || helper === net, 'the helper has a wrong amount');
      must(
        !(refunded && helper) || gig.dashboardRefunded,
        'both refunded and paid',
      );
      if (!atEnd) continue;
      const back = refunded + gig.bankCents;
      const allowed: Record<string, string[]> = {
        PENDING: ['REQUIRES_PAYMENT', 'PAID'],
        ACCEPTED: ['PAID'],
        COMPLETED: ['PAID_OUT'],
        CANCELLED: ['REFUNDED', 'CANCELLED'],
      };
      // Won after the gig ended: the team is asked to refund by hand
      const teamRefunds = o.status === 'CANCELLED' && o.paymentStatus === 'PAID' && told.some((m) => m.text.includes('but the order is cancelled. Refund'));
      must(allowed[o.status].includes(o.paymentStatus) || teamRefunds, 'status and payment status disagree');
      must(!o.chargebackAt, 'still on hold with every chargeback decided');
      if (o.paymentStatus === 'PAID_OUT') {
        // Kept from them only where the requester has the money, and the team decides
        must(helper === net || (back > 0 && !!(o.returnedAt || o.bankReturnedAt)), 'the helper is owed');
        must(!gig.bankCents || helper === 0 || told.some((m) => m.text.includes('PinGig bears the loss')), 'a lost chargeback nobody was told of');
      } else {
        must(helper === 0 || (gig.dashboardRefunded && told.some((m) => m.text.includes('already paid'))), 'paid, but the gig does not show it');
      }
      if (o.paymentStatus === 'PAID') must(charged === gig.cents && !back, 'held money is gone');
      if (o.paymentStatus === 'CANCELLED') must(!charged || back === charged, 'charged for an unpaid gig');
      if (o.paymentStatus === 'REFUNDED') {
        const partial = gig.bankCents > 0 && told.some((m) => /PinGig still holds|is still owed/.test(m.text));
        must(back === charged || partial || (gig.refundFailed && !!o.refundFailedAt), 'shown as refunded, but the money is not back');
      }

      // What the two of them see
      const wallet = async (person: User) => {
        const fresh = await userNow(person.id);
        if (fresh.deletedAt) return null;
        let { status, body } = await h.http('GET', '/orders/my-orders', { as: fresh });
        // Suspended a moment ago: a new login counts from the next second
        if (status === 401) body = { orders: JSON.parse(JSON.stringify(await h.orders.findOrdersByUser(person.id))) };
        else expect(status).toBe(200);
        return paymentsFromOrders(body.orders, person.id, 15).filter((t: any) => t.orderId === gig.id);
      };
      const paid = await wallet(requester);
      if (paid && charged) {
        const shownBack = paid.some((t: any) => t.type === 'REFUND');
        if (back === charged && !o.refundFailedAt) must(shownBack, "the requester's wallet misses the refund");
        else if (!back) must(!shownBack, "the requester's wallet shows a refund that never came");
        const sum = paid.reduce((s: number, t: any) => s + (t.type === 'REFUND' ? Math.round(t.amount * 100) : 0), 0);
        // To the cent what Stripe returned
        must(sum === back, `the requester's wallet shows ${sum} back, Stripe returned ${back}`);
      }
      for (const person of helpers) {
        const account = (await userNow(person.id)).stripeAccountId;
        const rows = await wallet(person);
        if (!rows || o.helperId !== person.id) continue;
        const shown = rows.reduce((s: number, t: any) => s + (t.type === 'TRANSFER' ? -1 : 1) * Math.round(t.amount * 100), 0);
        must(shown === helper, `the wallet of the helper shows ${shown}, account ${account}, transfers ${transfers.length}`);
      }
    }
  }

  for (let step = 0; step < 14; step++) {
    let n = r() * total;
    let [, name, act] = actions.find((a) => (n -= a[0]) < 0)!;
    // Most histories should get somewhere
    if (step === 0 && chance(0.9)) [, name, act] = actions[0];
    const gig = pick(gigs);
    // Half the steps take the gig on, or few would ever get as far as a payout
    if (step && chance(0.5)) {
      const o = await order(gig);
      const next = o.paymentStatus === 'REQUIRES_PAYMENT' ? 'pay' : o.status === 'PENDING' ? 'accept' : o.status === 'ACCEPTED' ? (o.doneAt ? 'confirm' : 'mark done') : null;
      if (next) [, name, act] = actions.find((a) => a[1] === next);
    }
    log.push(`${step} ${name} (gig ${gigs.indexOf(gig)}${server === h ? '' : ', second server'})`);
    await attempt(() => act(gig));
    // Now and then Stripe's news takes a while
    if (chance(0.85)) await attempt(deliver);
    await check(false);
  }

  // Everything is repaired, and everything that waits gets its turn
  log.push('repair');
  stripe.trouble.length = 0;
  for (const person of helpers) {
    if ((await userNow(person.id)).deletedAt) continue;
    const account = await accountOf(person);
    if (account) account.refusesTransfers = account.refusesPayouts = false;
    await attempt(() => onboard(person));
  }
  for (const gig of gigs) await closeDispute(gig, chance(0.5) ? 'won' : 'lost');
  for (let round = 0; round < 3; round++) {
    await deliver();
    for (const gig of gigs) {
      await age(gig, 'doneAt');
      await age(gig, 'cancelRequestedAt');
      const o = await order(gig);
      if (o.status === 'ACCEPTED' && (o.disputedAt || o.cancelDeclinedAt)) {
        await attempt(() => server.orders.resolveDispute(gig.id, pick(['refund', 'payout'])));
      }
    }
    await sweep();
  }
  expect(outbox.map((e) => `${e.type} keeps failing`)).toEqual([]);
  stripe.settle();
  const { errors } = await payday();
  const mine = await Promise.all(helpers.map((p) => userNow(p.id)));
  expect(errors.filter((e) => mine.some((p) => e.includes(p.stripeAccountId)))).toEqual([]);
  await check(true);
  for (const person of mine) {
    const account = stripe.accounts.get(person.stripeAccountId);
    if (account?.payouts_enabled) expect(account.available.usd ?? 0).toBeLessThan(person.deletedAt ? 1 : 2500);
  }
}

/** What the histories found, each as short as it gets. */
describe('Found by the histories', () => {
  /** A paid gig that the helper finished and was paid for. */
  const paidOut = async () => {
    const requester = await h.user('Rita', false);
    const helper = await h.user('Hank', false);
    await h.payments.startOnboarding(helper);
    const { stripeAccountId } = await h.db.getRepository(User).findOneByOrFail({ id: helper.id });
    const account = stripe.accounts.get(stripeAccountId);
    Object.assign(account, { payouts_enabled: true, details_submitted: true });
    const { id } = await h.orders.createOrder(requester.id, {
      title: 'Carry boxes',
      rewardAmount: 20,
      latitude: 40.8,
      longitude: -73.9,
    });
    await h.payments.preparePayment(await h.order(id), requester);
    const intent = stripe.pay((await h.order(id)).paymentIntentId);
    expect(await post(h, { type: 'payment_intent.succeeded', object: intent })).toBe(200);
    const complete = async () => {
      await h.orders.acceptOrder(id, helper.id);
      await h.orders.completeOrder(id, requester.id);
    };
    const dispute = async (status: 'created' | 'won' | 'lost', n = 1, amount = 2000) => {
      const opened = { ...stripe.dispute(intent.id), id: `dp_${id}_${n}`, amount };
      if (status === 'won') stripe.charges.get(intent.latest_charge).disputed = false;
      const event =
        status === 'created'
          ? { type: 'charge.dispute.created', object: opened }
          : { type: 'charge.dispute.closed', object: { ...opened, status } };
      return post(h, event);
    };
    const held = () => {
      const mine = stripe.transfers.filter((t) => t.transfer_group === `order_${id}`);
      const back = stripe.reversals.filter((r) => mine.some((t) => t.id === r.transfer));
      return mine.reduce((s, t) => s + t.amount, 0) - back.reduce((s, r) => s + r.amount, 0);
    };
    const mail = () => h.mails.filter((m) => m.text.includes(id)).map((m) => m.text).join('\n');
    return { id, requester, helper, account, intent, complete, dispute, held, mail };
  };

  /** What the requester's Wallet says about this gig, in cents. */
  const walletOf = async (person: User, id: string) => {
    const as = await h.db.getRepository(User).findOneByOrFail({ id: person.id });
    const { body } = await h.http('GET', '/orders/my-orders', { as });
    const rows: any[] = paymentsFromOrders(body.orders, person.id, 15).filter((t: any) => t.orderId === id);
    const sum = (type: string) => rows.filter((t) => t.type === type).reduce((s, t) => s + Math.round(t.amount * 100), 0);
    return { paid: sum('ESCROW_HOLD'), back: sum('REFUND'), earned: sum('ESCROW_RELEASE'), takenBack: sum('TRANSFER') };
  };
  const told = (person: User) => h.mails.filter((m) => m.to === person.email).map((m) => m.text).join('\n');

  it('shows only the part the bank returned after the payout', async () => {
    const gig = await paidOut();
    await gig.complete();
    await gig.dispute('created', 1, 999);
    expect(await gig.dispute('lost', 1, 999)).toBe(200);

    expect(await walletOf(gig.requester, gig.id)).toMatchObject({ paid: 2000, back: 999 });
    // Nothing was taken from the helper, on Stripe's books or in their Wallet
    expect(gig.held()).toBe(1700);
    expect(await walletOf(gig.helper, gig.id))
      .toMatchObject({ earned: 1700, takenBack: 0 });
  });

  it('shows the part the bank returned of a held payment, then what the team refunded too', async () => {
    const gig = await paidOut();
    await gig.dispute('created', 1, 999);
    expect(await gig.dispute('lost', 1, 999)).toBe(200);

    expect(await walletOf(gig.requester, gig.id)).toMatchObject({ paid: 2000, back: 999 });
    // Taken down when the chargeback opened, so this is the news of the money
    // The webhook is answered before the mail is on its way
    for (let i = 0; i < 50 && !told(gig.requester); i++) await new Promise((r) => setTimeout(r, 100));
    expect(told(gig.requester)).toContain('returned $9.99 of the $20.00');
    expect(told(gig.requester)).not.toContain('has been refunded');

    const charge = { ...stripe.charges.get(gig.intent.latest_charge), amount_refunded: 501, refunded: false };
    expect(await post(h, { type: 'charge.refunded', object: charge })).toBe(200);
    expect(await walletOf(gig.requester, gig.id)).toMatchObject({ paid: 2000, back: 1500 });
  });

  it('adds up two lost chargebacks of a part each', async () => {
    const gig = await paidOut();
    await gig.complete();
    for (const [n, amount] of [[1, 999], [2, 501]]) {
      await gig.dispute('created', n, amount);
      expect(await gig.dispute('lost', n, amount)).toBe(200);
    }

    expect(await walletOf(gig.requester, gig.id)).toMatchObject({ paid: 2000, back: 1500 });
  });

  it('shows a part refunded in Stripe before the helper was paid', async () => {
    const gig = await paidOut();
    const charge = { ...stripe.charges.get(gig.intent.latest_charge), amount_refunded: 501, refunded: false };
    expect(await post(h, { type: 'charge.refunded', object: charge })).toBe(200);
    await gig.complete();
    expect(await walletOf(gig.requester, gig.id)).toMatchObject({ paid: 2000, back: 501 });
  });

  it('keeps what a failed refund still owes when the bank returns only a part', async () => {
    const gig = await paidOut();
    await h.orders.cancelOrder(gig.id, gig.requester.id);
    const refund = stripe.failRefund(gig.intent.id);
    expect(await post(h, { type: 'refund.failed', object: refund })).toBe(200);
    expect(await gig.dispute('created', 1, 1000)).toBe(200);
    expect(await gig.dispute('lost', 1, 1000)).toBe(200);

    expect((await h.order(gig.id)).refundFailedAt).not.toBeNull();
    expect(gig.mail()).toContain('still owed the other $10.00');
    expect(gig.mail()).not.toContain('after the helper was paid');
  });

  it('a part refunded again after the first try failed is known, and old news of the first try changes nothing', async () => {
    const gig = await paidOut();
    const part = (id: string) => {
      const refund: any = { id, payment_intent: gig.intent.id, amount: 500, status: 'succeeded', metadata: {} };
      stripe.refunds.push(refund);
      return refund;
    };
    const refunded = () =>
      post(h, { type: 'charge.refunded', object: { ...stripe.charges.get(gig.intent.latest_charge), amount_refunded: 500, refunded: false } });
    const first = part('re_first');
    expect(await refunded()).toBe(200);
    first.status = 'failed';
    expect(await post(h, { type: 'refund.failed', object: first })).toBe(200);
    expect(await walletOf(gig.requester, gig.id)).toMatchObject({ back: 0 });
    // Stripe says it again, late
    expect(await refunded()).toBe(200);
    expect(await walletOf(gig.requester, gig.id)).toMatchObject({ back: 0 });

    part('re_second');
    expect(await refunded()).toBe(200);
    expect(await walletOf(gig.requester, gig.id)).toMatchObject({ back: 500 });
    await h.orders.cancelOrder(gig.id, gig.requester.id);
  });

  it('a second part lost at the bank after a failed refund: the team reads what is owed now, not the whole rest again', async () => {
    const gig = await paidOut();
    await h.orders.cancelOrder(gig.id, gig.requester.id);
    expect(await post(h, { type: 'refund.failed', object: stripe.failRefund(gig.intent.id) })).toBe(200);
    for (const [n, cents] of [[1, 999], [2, 501]]) {
      await gig.dispute('created', n, cents);
      expect(await gig.dispute('lost', n, cents)).toBe(200);
    }
    expect(gig.mail()).toContain('still owed the other $10.01');
    expect(gig.mail()).toContain('still owed the other $5.00');
    expect(gig.mail()).not.toContain('$14.99');
  });

  it('records a chargeback although the helper’s account is gone', async () => {
    const gig = await paidOut();
    await gig.complete();
    stripe.accounts.delete(gig.account.id);

    expect(await gig.dispute('created')).toBe(200);
    expect((await h.order(gig.id)).chargebackAt).not.toBeNull();
    expect(await gig.dispute('lost')).toBe(200);
  });

  it('tells the team where the money is when a second part is charged back before the first is decided', async () => {
    const gig = await paidOut();
    await gig.complete();
    await gig.dispute('created', 1, 500);
    expect(await gig.dispute('created', 2, 1500)).toBe(200);
    expect(gig.held()).toBe(1700);
    expect(gig.mail()).toContain('another chargeback on the same payment. The helper was already paid and keeps it');
    expect(gig.mail()).not.toContain('stays frozen');
  });

  it('does not claim the money left Stripe at a second chargeback while the share is taken back', async () => {
    const gig = await paidOut();
    await gig.complete();
    await gig.dispute('created');
    gig.account.refusesTransfers = true;
    expect(await gig.dispute('won')).toBe(200);
    expect(await gig.dispute('created', 2)).toBe(200);

    expect(gig.mail()).toContain('still taken back from the last one');
    expect(gig.mail()).not.toContain('had already left Stripe');
  });

  it('takes the share back again when the answer to paying it again was lost', async () => {
    const gig = await paidOut();
    await gig.complete();
    await gig.dispute('created');
    stripe.trouble.push({ route: 'POST /v1/transfers', status: 'lost' });
    await gig.dispute('won');
    expect(gig.held()).toBe(1700);

    expect(await gig.dispute('created', 2)).toBe(200);
    expect(gig.held()).toBe(0);
  });

  it('pays the helper later when PinGig’s Stripe balance is too low at a won chargeback', async () => {
    const gig = await paidOut();
    await gig.complete();
    await gig.dispute('created');
    const balance = stripe.platformAvailable;
    stripe.platformAvailable = 0;

    expect(await gig.dispute('won')).toBe(200);
    expect(gig.held()).toBe(0);
    for (let i = 0; i < 50 && !told(gig.helper).includes('will return'); i++) await new Promise((r) => setTimeout(r, 100));
    expect(told(gig.helper)).toContain('The bank decided for us: PinGig will return your payment for');
    expect(told(gig.helper)).not.toContain('is back in your balance');
    stripe.platformAvailable = balance;
    await h.orders.repayOwedHelpers();
    expect(gig.held()).toBe(1700);
    for (let i = 0; i < 50 && !told(gig.helper).includes('is back in'); i++) await new Promise((r) => setTimeout(r, 100));
    expect(told(gig.helper)).toContain('is back in your balance');
  });
});

it.each(SEEDS)('money history %d', async (seed) => {
  const log: string[] = [];
  try {
    await history(seed, log);
  } catch (error) {
    error.message = `Seed ${seed} (MONEY_SEEDS=${seed}): ${error.message}\n${log.join('\n')}`;
    throw error;
  }
});
