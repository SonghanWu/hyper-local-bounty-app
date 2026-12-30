/**
 * Two things going wrong with one gig (every-step has one at a time): two Stripe
 * calls, news from Stripe while a sweep is half way, a failure and then a
 * restart, a payday and then the bank. Afterwards the books must be right.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
import { MailService } from '../src/mail/mail.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { CancelAnswer } from '../src/orders/orders.service';
import { UsersService } from '../src/users/users.service';
import { User } from '../src/users/user.entity';
import { Harness, HOUR, stripeError } from './harness';

jest.setTimeout(20000);

/** The wallet in Stripe mode is worked out by the app, so run the app's own code. */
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

let h: Harness;
let orders: any;
let pushes: Array<{ to: string; text: string }> = [];
let errors: string[] = [];
let sendMail: any;

interface Ctx {
  ann: User;
  ben: User;
  id: string;
}

/** The stand-in says no where Stripe would (as in every-step). */
function likeStripe(s: any) {
  const no = () => {
    throw stripeError('StripeInvalidRequestError', 'Stripe says no');
  };
  const { cancelPaymentIntent, refundPaymentIntent, reverseTransfer, createPayout } = s;
  s.cancelPaymentIntent = async (id: string) =>
    s.paymentIntents.get(id)?.status === 'succeeded' ? no() : cancelPaymentIntent.call(s, id);
  s.refundPaymentIntent = async (pi: string, orderId: string) => {
    if (s.paymentIntents.get(pi)?.status !== 'succeeded') no();
    if (!s.usedKeys.has(`refund-${orderId}`) && s.refunds.some((r) => r.paymentIntentId === pi)) no();
    return refundPaymentIntent.call(s, pi, orderId);
  };
  s.reverseTransfer = async (transferId: string, orderId: string) => {
    const before = s.reversals.length;
    if (!s.usedKeys.has(`reversal-${transferId}`) && s.reversals.some((r) => r.transferId === transferId)) no();
    const id = await reverseTransfer.call(s, transferId, orderId);
    if (s.reversals.length > before) {
      const t = s.transfers.find((x) => x.id === transferId);
      s.balances.set(t.destination, s.balances.get(t.destination) - t.amount);
    }
    return id;
  };
  s.createPayout = async (account: string, amount: number, key: string) =>
    !s.usedKeys.has(key) && amount > (s.balances.get(account) ?? 0) ? no() : createPayout.call(s, account, amount, key);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const tap = (work: () => Promise<unknown>) => work().catch((error) => void errors.push(error.message));

const cardPays = async (id: string) => {
  h.stripe.paymentIntents.get((await h.order(id)).paymentIntentId)!.status = 'succeeded';
};
async function gig(stage: 'paid' | 'accepted' | 'done' | 'completed' = 'accepted'): Promise<Ctx> {
  const c = { ann: await h.user('Ann', false), ben: await h.user('Ben'), id: '' };
  c.id = (await h.paidOrder(c.ann)).id;
  await cardPays(c.id);
  if (stage !== 'paid') await h.orders.acceptOrder(c.id, c.ben.id);
  if (stage === 'done' || stage === 'completed') await h.orders.markDone(c.id, c.ben.id);
  if (stage === 'completed') await h.orders.completeOrder(c.id, c.ann.id);
  return c;
}
async function disputed(verdict: 'refund' | 'payout') {
  const c = await gig('done');
  await h.orders.disputeOrder(c.id, c.ann.id);
  await h.set(c.id, { disputedAt: ago(25) });
  await h.say(await h.order(c.id), c.ann, `[fake:${verdict}]`);
  return c;
}
async function cancelDue() {
  const c = await gig();
  await h.orders.cancelOrder(c.id, c.ann.id);
  await h.set(c.id, { cancelRequestedAt: ago(49) });
  return c;
}
async function payDue() {
  const c = await gig('done');
  await h.set(c.id, { doneAt: ago(73) });
  return c;
}
async function unpaidNewsMissing() {
  const c = { ann: await h.user('Ann', false), ben: await h.user('Ben'), id: '' };
  c.id = (await h.orders.createOrder(c.ann.id, { title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9 })).id;
  await h.payments.preparePayment(await h.order(c.id), c.ann);
  await cardPays(c.id);
  return c;
}
const paidNews = async (id: string) => {
  const { paymentIntentId } = await h.order(id);
  return h.webhook('payment_intent.succeeded', { id: paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } });
};
const bankNews = async (c: Ctx, type: 'created' | 'closed', status = 'needs_response') => {
  const { paymentIntentId } = await h.order(c.id);
  return h.webhook(`charge.dispute.${type}`, { id: `dp_${c.id}`, payment_intent: paymentIntentId, status });
};
const deliver = async (event: () => Promise<number>) => {
  if ((await event()) >= 300) throw new Error('webhook not taken');
};
const payday = (day: string) => {
  orders.payoutsDoneFor = null;
  return orders.monthlyHelperPayouts(new Date(`${day}T10:00:00Z`));
};
/** A new process remembers nothing. */
const restart = () => {
  Object.assign(orders, { payoutsDoneFor: null, payoutFailuresReportedFor: null });
  orders.reported.clear();
};

type Who = 'ann' | 'ben';
interface Operation {
  setup: () => Promise<Ctx>;
  act: (c: Ctx) => Promise<unknown>;
  end: [state: string, helper: number, refunds: number];
  /** Who must have been told by the end; whoever tapped needs no message. */
  told: Who[];
  monthly?: { toBank: number };
}
const PAID_OUT = 'COMPLETED/PAID_OUT';
const REFUNDED = 'CANCELLED/REFUNDED';

const operations: Record<string, Operation> = {
  'cancel paid': { setup: () => gig('paid'), act: (c) => h.orders.cancelOrder(c.id, c.ann.id), end: [REFUNDED, 0, 1], told: [] },
  'agreed cancellation': {
    setup: async () => {
      const c = await gig();
      await h.orders.cancelOrder(c.id, c.ann.id);
      return c;
    },
    act: (c) => h.orders.answerCancelRequest(c.id, c.ben.id, CancelAnswer.APPROVE),
    end: [REFUNDED, 0, 1],
    told: ['ann'],
  },
  '48-hour refund': { setup: cancelDue, act: () => h.orders.expireCancelRequests(), end: [REFUNDED, 0, 1], told: ['ann', 'ben'] },
  'dispute to refund': { setup: () => disputed('refund'), act: () => h.orders.settleDisputes(), end: [REFUNDED, 0, 1], told: ['ann', 'ben'] },
  confirm: { setup: () => gig('done'), act: (c) => h.orders.completeOrder(c.id, c.ann.id), end: [PAID_OUT, 1700, 0], told: ['ben'] },
  '72-hour payment': { setup: payDue, act: () => h.orders.payUnansweredOrders(), end: [PAID_OUT, 1700, 0], told: ['ann', 'ben'] },
  'dispute to payout': { setup: () => disputed('payout'), act: () => h.orders.settleDisputes(), end: [PAID_OUT, 1700, 0], told: ['ann', 'ben'] },
  'cancel, payment news missing': {
    setup: unpaidNewsMissing,
    act: (c) => h.orders.cancelOrder(c.id, c.ann.id),
    end: [REFUNDED, 0, 1],
    told: [],
  },
  'chargeback after payment': {
    setup: () => gig('completed'),
    act: (c) => deliver(() => bankNews(c, 'created')),
    end: [PAID_OUT, 0, 0],
    told: ['ben'],
  },
  'chargeback won': {
    setup: async () => {
      const c = await gig('completed');
      await bankNews(c, 'created');
      return c;
    },
    act: (c) => deliver(() => bankNews(c, 'closed', 'won')),
    end: [PAID_OUT, 1700, 0],
    told: ['ben'],
  },
  'monthly payout': {
    setup: () => gig('completed').then(async (c) => {
      const second = (await h.paidOrder(c.ann)).id;
      await cardPays(second);
      await h.orders.acceptOrder(second, c.ben.id);
      await h.orders.completeOrder(second, c.ann.id);
      return c;
    }),
    act: () => payday('2035-01-01'),
    end: [PAID_OUT, 1700, 0],
    told: [],
    monthly: { toBank: 3400 },
  },
};

/** lost = Stripe did it and the answer never came. */
type Kind = 'down' | 'lost' | 'refused';
type Trouble = [method: string, kind: Kind];
type Pair = [Trouble, Trouble];
const refundPairs: Pair[] = [
  [['refundPaymentIntent', 'lost'], ['findTransfer', 'down']],
  [['refundPaymentIntent', 'lost'], ['isRefunded', 'down']],
  [['refundPaymentIntent', 'lost'], ['findRefund', 'down']],
  [['refundPaymentIntent', 'refused'], ['findTransfer', 'down']],
  [['refundPaymentIntent', 'down'], ['findTransfer', 'refused']],
  [['findTransfer', 'down'], ['refundPaymentIntent', 'lost']],
  [['findTransfer', 'refused'], ['refundPaymentIntent', 'refused']],
];
const payPairs: Pair[] = [
  [['createTransfer', 'lost'], ['findTransfer', 'down']],
  [['createTransfer', 'lost'], ['findTransfer', 'refused']],
  [['createTransfer', 'lost'], ['setManualPayouts', 'refused']],
  [['createTransfer', 'refused'], ['isRefunded', 'down']],
  [['isRefunded', 'down'], ['createTransfer', 'lost']],
  [['findTransfer', 'down'], ['createTransfer', 'lost']],
  [['setManualPayouts', 'down'], ['createTransfer', 'refused']],
];
const pairs: Record<string, Pair[]> = {
  'cancel paid': refundPairs,
  'agreed cancellation': refundPairs,
  '48-hour refund': refundPairs,
  'dispute to refund': refundPairs,
  confirm: payPairs,
  '72-hour payment': payPairs,
  'dispute to payout': payPairs,
  'cancel, payment news missing': [
    [['cancelPaymentIntent', 'down'], ['getPaymentIntent', 'down']],
    [['getPaymentIntent', 'down'], ['refundPaymentIntent', 'lost']],
    [['refundPaymentIntent', 'lost'], ['getPaymentIntent', 'down']],
    [['refundPaymentIntent', 'refused'], ['cancelPaymentIntent', 'down']],
  ],
  'chargeback after payment': [
    [['reverseTransfer', 'lost'], ['findReversal', 'down']],
    [['reverseTransfer', 'lost'], ['findReversal', 'refused']],
    [['reverseTransfer', 'down'], ['findReversal', 'down']],
  ],
  'chargeback won': [
    [['createTransfer', 'lost'], ['findTransfer', 'down']],
    [['createTransfer', 'lost'], ['findTransfer', 'refused']],
    [['createTransfer', 'lost'], ['isRefunded', 'down']],
    [['isRefunded', 'down'], ['createTransfer', 'lost']],
  ],
  'monthly payout': [
    [['createPayout', 'lost'], ['hasPayout', 'down']],
    [['createPayout', 'lost'], ['getAvailableBalanceCents', 'down']],
    [['createPayout', 'refused'], ['hasPayout', 'down']],
    [['hasPayout', 'down'], ['createPayout', 'lost']],
    [['setManualPayouts', 'down'], ['createPayout', 'refused']],
    [['getAvailableBalanceCents', 'refused'], ['createPayout', 'lost']],
  ],
};
const pairTable = Object.entries(pairs).flatMap(([name, list]) =>
  list.flatMap(([a, b]) => [false, true].map((restarts) => [name, a.join(' '), b.join(' '), restarts ? 'a restart' : 'no restart', a, b, restarts] as const)),
);

/** Returns the way to mend it. */
function breakIt([method, kind]: Trouble) {
  const target = h.stripe as any;
  const real = target[method];
  let first = true;
  const spy = jest.spyOn(target, method).mockImplementation(async (...args: any[]) => {
    if (kind === 'lost') {
      const answer = await real.apply(target, args);
      if (!first) return answer;
      first = false;
      throw stripeError('StripeConnectionError', 'the answer got lost');
    }
    throw stripeError(kind === 'refused' ? 'StripeInvalidRequestError' : 'StripeAPIError', 'Stripe did not do it');
  });
  return () => spy.mockRestore();
}
const aDayPasses = () => (h.stripe as any).usedKeys.clear();

async function news(c: Ctx) {
  const order = await h.order(c.id);
  const intent = h.stripe.paymentIntents.get(order.paymentIntentId);
  for (let i = 0; i < 2; i++) {
    if (intent?.status === 'succeeded') await paidNews(c.id);
    if (h.refundsFor(order).length) await h.webhook('charge.refunded', { payment_intent: order.paymentIntentId, refunded: true });
  }
}
async function sweeps(op: Operation) {
  if (op.monthly) {
    for (const day of ['2035-01-01', '2035-01-02', '2035-02-01']) await payday(day);
    return;
  }
  await h.orders.settleDisputes();
  await h.orders.expireCancelRequests();
  await h.orders.payUnansweredOrders();
  await h.orders.retryTeamMails();
}

const sum = (list: Array<{ amount: number }>) => list.reduce((total, x) => total + x.amount, 0);
async function books(c: Ctx) {
  await sleep(30);
  const order = await h.order(c.id);
  const sent = sum(h.transfersFor(order));
  const takenBack = sum(
    h.stripe.reversals.filter((r) => r.orderId === c.id).map((r) => h.stripe.transfers.find((t) => t.id === r.transferId)!),
  );
  const walletOf = async (user: User) =>
    paymentsFromOrders(JSON.parse(JSON.stringify(await h.orders.findOrdersByUser(user.id))), user.id, 15)
      .filter((l) => l.orderId === c.id)
      .reduce((total, l) => total + Math.round(l.amount * 100) * (l.toUserId === user.id ? 1 : -1), 0);
  return {
    order,
    gig: `${order.status}/${order.paymentStatus}`,
    helperCents: sent - takenBack,
    sent,
    refunds: h.stripe.refunds.filter((r) => r.paymentIntentId === order.paymentIntentId).length,
    requesterWallet: await walletOf(c.ann),
    helperWallet: await walletOf(c.ben),
  };
}
const toPeople = () => [...pushes.map((p) => p.text), ...h.mails.filter((m) => !m.to.startsWith('team@')).map((m) => m.text), ...errors];
function lies(order: any, returned: number, sent: number, helperHas: number) {
  const claims: Array<[RegExp, boolean]> = [
    [/reward refunded|refunded the requester|already refunded|bank returned the payment/, returned > 0],
    [/you were paid|helper was paid|paid the helper|back in your balance|already paid you|helper was already paid/, sent > 0],
    [/gig was cancelled|already cancelled|has been cancelled|so it was cancelled/, order.status === 'CANCELLED'],
    [/already completed|was completed/, order.status === 'COMPLETED'],
    [/not returned to your balance/, helperHas === 0],
  ];
  return toPeople().filter((text) => claims.some(([says, true_]) => says.test(text) && !true_));
}
const twice = () => pushes.map((p) => `${p.to} ${p.text}`).filter((x, i, all) => all.indexOf(x) !== i);
const forget = async () => {
  await sleep(10);
  pushes = [];
  errors = [];
  h.mails.length = 0;
};

beforeAll(async () => {
  h = await Harness.start();
  orders = h.orders;
  likeStripe(h.stripe);
  sendMail = (h.get(MailService).send as jest.Mock).getMockImplementation();
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async (to, _title, text) => {
    pushes.push({ to, text });
  });
});
afterAll(() => h.stop());
beforeEach(async () => {
  await h.db.query('TRUNCATE users, orders, monthly_payouts CASCADE');
  (h.get(MailService).send as jest.Mock).mockImplementation(sendMail);
  restart();
});

describe('Two Stripe calls failing for one gig, one day and the next', () => {
  it.each(pairTable)('%s: %s, then %s, %s', async (name, _a, _b, _r, first, second, restarts) => {
    const op = operations[name];
    const c = await op.setup();
    await forget();

    const mendFirst = breakIt(first);
    await tap(() => op.act(c));
    mendFirst();
    aDayPasses();
    if (restarts) restart();

    const mendSecond = breakIt(second);
    await tap(() => op.act(c));
    await sweeps(op);
    mendSecond();
    aDayPasses();

    for (let i = 0; i < 2; i++) {
      await tap(() => op.act(c));
      await sweeps(op);
      await news(c);
    }

    const b = await books(c);
    const [state, helper, refunded] = op.end;
    const account = (await h.db.getRepository(User).findOneByOrFail({ id: c.ben.id })).stripeAccountId!;
    expect({
      gig: b.gig,
      helperCents: b.helperCents,
      refunds: b.refunds,
      requesterWallet: b.requesterWallet,
      helperWallet: b.helperWallet,
      lies: lies(b.order, b.refunds * 2000, b.sent, b.helperCents),
      toldTwice: twice(),
      notTold: op.told.filter((who) => !pushes.some((p) => p.to === c[who].id)),
      ...(op.monthly && {
        toBank: sum(h.stripe.payouts.filter((p) => p.accountId === account)),
        left: h.stripe.balances.get(account),
      }),
    }).toEqual({
      gig: state,
      helperCents: helper,
      refunds: refunded,
      requesterWallet: refunded * 2000 - 2000 || 0,
      helperWallet: helper,
      lies: [],
      toldTwice: [],
      notTold: [],
      ...(op.monthly && { toBank: op.monthly.toBank, left: 0 }),
    });
  });
});

/** Stripe's news arrives while the sweep waits for `method`, which then answers or not. */
async function during(method: string, lost: boolean, event: () => Promise<number>, sweep: () => Promise<unknown>) {
  const target = h.stripe as any;
  const real = target[method];
  let arrived: Promise<number> | undefined;
  const spy = jest.spyOn(target, method).mockImplementationOnce(async (...args: any[]) => {
    const answer = await real.apply(target, args);
    arrived = event();
    await sleep(80); // long enough to queue for the gig
    if (lost) throw stripeError('StripeConnectionError', 'the answer got lost');
    return answer;
  });
  await sweep();
  expect(arrived).toBeDefined();
  expect(await arrived).toBeLessThan(300);
  spy.mockRestore();
}

const sweepCases = [
  ['48-hour refund', 'refundPaymentIntent'],
  ['dispute to refund', 'refundPaymentIntent'],
  ['72-hour payment', 'createTransfer'],
  ['dispute to payout', 'createTransfer'],
] as const;

describe('The bank opens a chargeback while a sweep is half way', () => {
  const table = sweepCases.flatMap(([name, method]) =>
    [false, true].flatMap((lost) =>
      // Only a payment that was not refunded can be lost to the bank afterwards
      (method === 'createTransfer' ? ['won', 'lost'] : ['won']).map(
        (verdict) => [name, lost ? 'answer lost' : 'answered', verdict, method, lost] as const,
      ),
    ),
  );
  it.each(table)('%s, %s, chargeback later %s', async (name, _l, verdict, method, lost) => {
    const op = operations[name];
    const c = await op.setup();
    await forget();
    await during(method, lost, () => bankNews(c, 'created'), () => op.act(c));
    aDayPasses();
    await sweeps(op);
    expect(await bankNews(c, 'closed', verdict)).toBeLessThan(300);
    for (let i = 0; i < 2; i++) {
      await sweeps(op);
      await news(c);
    }
    const b = await books(c);
    const [state, helper, refunded] = op.end;
    const bank = verdict === 'lost' ? 2000 : 0;
    expect({
      gig: b.gig,
      helperCents: b.helperCents,
      refunds: b.refunds,
      requesterWallet: b.requesterWallet,
      helperWallet: b.helperWallet,
      lies: lies(b.order, b.refunds * 2000 + bank, b.sent, b.helperCents),
      toldTwice: twice(),
    }).toEqual({
      gig: state,
      helperCents: bank ? 0 : helper,
      refunds: refunded,
      requesterWallet: refunded * 2000 + bank - 2000 || 0,
      helperWallet: bank ? 0 : helper,
      lies: [],
      toldTwice: [],
    });
  });
});

describe('The team refunds in the dashboard while a payment sweep is half way', () => {
  it.each([
    ['72-hour payment', 'answered', false],
    ['72-hour payment', 'answer lost', true],
    ['dispute to payout', 'answered', false],
    ['dispute to payout', 'answer lost', true],
  ] as const)('%s, %s: the team learns that both now have money', async (name, _l, lost) => {
    const op = operations[name];
    const c = await op.setup();
    await forget();
    const { paymentIntentId } = await h.order(c.id);
    await during(
      'createTransfer',
      lost,
      () => {
        h.stripe.refunds.push({ id: `re_dash_${c.id}`, paymentIntentId, orderId: 'dashboard' });
        return h.webhook('charge.refunded', { payment_intent: paymentIntentId, refunded: true });
      },
      () => op.act(c),
    );
    for (let i = 0; i < 2; i++) {
      aDayPasses();
      await sweeps(op);
    }
    const b = await books(c);
    expect(b.helperCents).toBe(1700); // the transfer was made before the refund
    expect(h.teamMails('refunded').filter((m) => /already paid|was paid|helper.*paid/i.test(m.text))).toHaveLength(1);
  });
});

describe('A lost answer, and then the team refunds in the dashboard', () => {
  it.each([
    ['confirm'],
    ['72-hour payment'],
    ['dispute to payout'],
  ] as const)('%s: the team learns that the helper has the money too', async (name) => {
    const op = operations[name];
    const c = await op.setup();
    await forget();
    const mend = breakIt(['createTransfer', 'lost']);
    await tap(() => op.act(c));
    mend();
    const { paymentIntentId } = await h.order(c.id);
    h.stripe.refunds.push({ id: `re_dash_${c.id}`, paymentIntentId, orderId: 'dashboard' });
    expect(await h.webhook('charge.refunded', { payment_intent: paymentIntentId, refunded: true })).toBe(200);
    await sweeps(op);
    const b = await books(c);
    expect(b.helperCents).toBe(1700);
    expect(h.teamMails('refunded').filter((m) => /already paid|was paid|helper.*paid/i.test(m.text))).toHaveLength(1);
  });
});

describe('The chargeback news fails, and "won" gets through before it is sent again', () => {
  it.each([
    ['reverseTransfer', 'down', false],
    ['reverseTransfer', 'down', true],
    ['reverseTransfer', 'lost', false],
    ['reverseTransfer', 'lost', true],
  ] as const)('%s %s (restart: %s): the helper ends with their $17', async (method, kind, restarts) => {
    const c = await gig('completed');
    await forget();
    const mend = breakIt([method, kind]);
    expect(await bankNews(c, 'created', 'warning_needs_response')).toBe(500);
    mend();
    if (restarts) restart();
    expect(await bankNews(c, 'closed', 'warning_closed')).toBe(200);
    // Stripe sends the first one again
    expect(await bankNews(c, 'created', 'warning_needs_response')).toBe(200);
    await sweeps(operations.confirm);
    expect((await books(c)).helperCents).toBe(1700);
  });
});

describe('Paying the helper again loses its answer, and the payment is refunded before the retry', () => {
  it.each([false, true])('the helper, who was paid again, is not told otherwise (restart: %s)', async (restarts) => {
    const c = await gig('completed');
    await bankNews(c, 'created', 'warning_needs_response');
    await forget();
    const mend = breakIt(['createTransfer', 'lost']);
    expect(await bankNews(c, 'closed', 'warning_closed')).toBe(500);
    mend();
    if (restarts) restart();
    const { paymentIntentId } = await h.order(c.id);
    h.stripe.refunds.push({ id: `re_dash_${c.id}`, paymentIntentId, orderId: 'dashboard' });
    await h.webhook('charge.refunded', { payment_intent: paymentIntentId, refunded: true });
    expect(await bankNews(c, 'closed', 'warning_closed')).toBe(200);
    await h.orders.retryTeamMails();
    const b = await books(c);
    expect(b.helperCents).toBe(1700);
    expect({
      lies: lies(b.order, 2000, b.sent, b.helperCents),
      teamToldNotPaidAgain: h.teamMails('').filter((m) => m.text.includes('helper was not paid again')).length,
    }).toEqual({ lies: [], teamToldNotPaidAgain: 0 });
  });
});

describe('Payday goes wrong, then the bank sends news', () => {
  const account = async (c: Ctx) => (await h.db.getRepository(User).findOneByOrFail({ id: c.ben.id })).stripeAccountId!;
  const toBank = (acct: string) => h.stripe.payouts.filter((p) => p.accountId === acct);
  async function returned(acct: string, amount: number, id: string) {
    h.stripe.balances.set(acct, (h.stripe.balances.get(acct) ?? 0) + amount);
    for (let i = 0; i < 2; i++) {
      expect((await h.payments.handleWebhook(
        Buffer.from(JSON.stringify({ type: 'payout.failed', account: acct, data: { object: { id, amount } } })),
        undefined,
      )).received).toBe(true);
    }
  }

  it.each([
    ['lost', false],
    ['lost', true],
    ['down', false],
    ['down', true],
  ] as const)('createPayout %s (restart: %s), returned by the bank: paid again next month, told once', async (kind, restarts) => {
    const op = operations['monthly payout'];
    const c = await op.setup();
    const acct = await account(c);
    await forget();
    const mend = breakIt(['createPayout', kind]);
    await payday('2035-03-01');
    mend();
    if (restarts) restart();
    await payday('2035-03-01');
    expect(toBank(acct)).toHaveLength(1);
    await returned(acct, 3400, `po_${c.id}`);
    aDayPasses();
    await payday('2035-03-01');
    await payday('2035-03-02');
    expect(toBank(acct)).toHaveLength(1);
    await payday('2035-04-01');
    await payday('2035-04-02');
    expect(toBank(acct)).toHaveLength(2);
    expect(h.stripe.balances.get(acct)).toBe(0);
    expect(pushes.filter((p) => p.text.includes('returned your payout'))).toHaveLength(1);
    expect(h.mails.filter((m) => m.text.includes('returned your payout'))).toHaveLength(1);
  });

  it('a helper who deleted the account, and whose bank returns the last payout: someone hears of the money', async () => {
    const c = await gig('completed');
    const acct = await account(c);
    await h.get(UsersService).deleteAccount(c.ben.id);
    await payday('2035-05-01');
    expect(toBank(acct)).toHaveLength(1);
    await forget();
    await returned(acct, 1700, `po_${c.id}`);
    await h.orders.retryTeamMails();
    await sleep(30);
    // They have no address and no app any more
    const heard = h.mails.filter((m) => m.text.includes('17.00'));
    expect(heard.map((m) => m.to)).toContain('team@example.com');
  });

  it('the last try fails, mail comes back before Stripe does: the team hears once', async () => {
    const acct = await account(await operations['monthly payout'].setup());
    await forget();
    (h.get(MailService).send as jest.Mock).mockImplementation(async () => {
      throw new Error('mail is down');
    });
    const mend = breakIt(['createPayout', 'refused']);
    await payday('2035-08-02');
    (h.get(MailService).send as jest.Mock).mockImplementation(sendMail);
    restart();
    await payday('2035-08-02');
    await payday('2035-08-03');
    mend();
    await payday('2035-08-04');
    expect(toBank(acct)).toHaveLength(0);
    expect(h.teamMails('Monthly payouts had errors')).toHaveLength(1);
  });

  it.each([
    ['the same server', false],
    ['a restarted server', true],
  ] as const)('the last try fails while mail is down, %s: tried again until it works or the team hears', async (_n, restarts) => {
    const op = operations['monthly payout'];
    const acct = await account(await op.setup());
    await forget();
    (h.get(MailService).send as jest.Mock).mockImplementation(async () => {
      throw new Error('mail is down');
    });
    const mend = breakIt(['createPayout', 'refused']);
    await payday('2035-06-02');
    expect(toBank(acct)).toHaveLength(0);
    mend();
    (h.get(MailService).send as jest.Mock).mockImplementation(sendMail);
    if (restarts) restart();
    await payday('2035-06-03');
    await payday('2035-06-04');
    expect(toBank(acct)).toHaveLength(1);
    // Nothing to do for the team any more
    expect(h.teamMails('Monthly payouts had errors')).toHaveLength(0);
  });
});
