/**
 * Every call to Stripe, in every operation that makes it, going wrong in every
 * way. Then things recover as in production, and the money, the gig, the wallet
 * and what people were told must be right.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
import { NotificationsService } from '../src/notifications/notifications.service';
import { CancelAnswer } from '../src/orders/orders.service';
import { FakeStripeGateway, StripeGateway } from '../src/payments/stripe-gateway';
import { UsersService } from '../src/users/users.service';
import { User } from '../src/users/user.entity';
import { Harness, HOUR, stripeError } from './harness';

jest.setTimeout(20000);

/** The wallet in Stripe mode is worked out by the app, so run the app's own code (as books does). */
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
/** What the app showed someone who tapped. */
let errors: string[] = [];

interface Ctx {
  ann: User;
  ben: User;
  id: string;
}

/** The stand-in says no where Stripe would. */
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
/** A tap, or a script run by the team: a failure is what they see. */
const tap = (work: () => Promise<unknown>) => work().catch((error) => void errors.push(error.message));

const cardPays = async (id: string) => {
  h.stripe.paymentIntents.get((await h.order(id)).paymentIntentId)!.status = 'succeeded';
};
async function people(): Promise<Ctx> {
  return { ann: await h.user('Ann', false), ben: await h.user('Ben'), id: '' };
}
/** A $20 gig, paid, and as far along as said. */
async function gig(stage: 'paid' | 'accepted' | 'done' | 'completed' = 'accepted'): Promise<Ctx> {
  const c = await people();
  c.id = (await h.paidOrder(c.ann)).id;
  await cardPays(c.id);
  if (stage !== 'paid') await h.orders.acceptOrder(c.id, c.ben.id);
  if (stage === 'done' || stage === 'completed') await h.orders.markDone(c.id, c.ben.id);
  if (stage === 'completed') await h.orders.completeOrder(c.id, c.ann.id);
  return c;
}
async function posted(sheet = true): Promise<Ctx> {
  const c = await people();
  c.id = (await h.orders.createOrder(c.ann.id, { title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9 })).id;
  if (sheet) await h.payments.preparePayment(await h.order(c.id), c.ann);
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
/** Stripe sends an event until it is taken. */
const deliver = async (event: () => Promise<number>) => {
  if ((await event()) >= 300) throw new Error('webhook not taken');
};
async function disputed(verdict: 'refund' | 'payout') {
  const c = await gig('done');
  await h.orders.disputeOrder(c.id, c.ann.id);
  await h.set(c.id, { disputedAt: ago(25) });
  await h.say(await h.order(c.id), c.ann, `[fake:${verdict}]`);
  return c;
}
const payday = (day: string) => {
  orders.payoutsDoneFor = null;
  return orders.monthlyHelperPayouts(new Date(`${day}T10:00:00Z`));
};

interface Operation {
  setup: () => Promise<Ctx>;
  act: (c: Ctx) => Promise<unknown>;
  /** The gateway methods a run without trouble calls. */
  calls: string[];
  /** Where it must end: the gig, the helper's cents, refunds. */
  end: [state: string, helper: number, refunds: number];
  /** Cents the card network took back from PinGig. */
  bank?: number;
  monthly?: { toBank: number };
}

const PAID_OUT = 'COMPLETED/PAID_OUT';
const REFUNDED = 'CANCELLED/REFUNDED';
const hook = 'constructWebhookEvent';
const paysHelper = ['setManualPayouts', 'findTransfer', 'isRefunded', 'createTransfer'];
const refunds = ['findTransfer', 'refundPaymentIntent'];
const bankPayout = ['setManualPayouts', 'getAvailableBalanceCents', 'hasPayout', 'createPayout'];

const operations: Record<string, Operation> = {
  'post and pay': {
    setup: () => posted(false),
    act: async (c) => {
      if ((await h.order(c.id)).paymentStatus !== 'REQUIRES_PAYMENT') return;
      const sheet = await h.payments.preparePayment(await h.order(c.id), await h.db.getRepository(User).findOneByOrFail({ id: c.ann.id }));
      const intent = h.stripe.paymentIntents.get(sheet.paymentIntentClientSecret.split('_secret')[0])!;
      intent.status = 'succeeded';
      await deliver(() => paidNews(c.id));
    },
    calls: ['createCustomer', 'createPaymentIntent', 'createEphemeralKey', hook],
    end: ['PENDING/PAID', 0, 0],
  },
  'pay again when the news of the payment got lost': {
    setup: async () => {
      const c = await posted();
      await cardPays(c.id);
      return c;
    },
    act: async (c) => {
      const order = await h.order(c.id);
      if (order.paymentStatus !== 'REQUIRES_PAYMENT') return;
      await h.payments.preparePayment(order, await h.db.getRepository(User).findOneByOrFail({ id: c.ann.id }));
    },
    calls: ['getPaymentIntent'],
    end: ['PENDING/PAID', 0, 0],
  },
  'set up payouts and accept': {
    setup: async () => {
      const c = await gig('paid');
      c.ben = await h.user('New', false);
      return c;
    },
    act: async (c) => {
      const me = () => h.db.getRepository(User).findOneByOrFail({ id: c.ben.id });
      await h.payments.startOnboarding(await me());
      const account = (await me()).stripeAccountId;
      h.stripe.accounts.set(account, { payoutsEnabled: true, manualPayouts: true });
      await deliver(() => h.webhook('account.updated', { id: account, payouts_enabled: true }));
      await h.db.getRepository(User).update(c.ben.id, { stripePayoutsEnabled: false }); // the news is not in yet
      await h.orders.acceptOrder(c.id, c.ben.id);
    },
    calls: ['createExpressAccount', 'createAccountLink', 'getAccountStatus', hook],
    end: ['ACCEPTED/PAID', 0, 0],
  },
  'change the bank account': {
    setup: async () => {
      const c = await gig('accepted');
      h.stripe.accounts.set(c.ben.stripeAccountId, { payoutsEnabled: true, manualPayouts: true });
      return c;
    },
    act: async (c) => {
      const url = await h.payments.startOnboarding(await h.db.getRepository(User).findOneByOrFail({ id: c.ben.id }));
      expect(url).toContain('/express/');
    },
    calls: ['setManualPayouts', 'getAccountStatus', 'createDashboardLink'],
    end: ['ACCEPTED/PAID', 0, 0],
  },
  'cancel unpaid': {
    setup: () => posted(),
    act: (c) => h.orders.cancelOrder(c.id, c.ann.id),
    calls: ['cancelPaymentIntent'],
    end: ['CANCELLED/CANCELLED', 0, 0],
  },
  'cancel while the news of the payment is missing': {
    setup: async () => {
      const c = await posted();
      await cardPays(c.id);
      return c;
    },
    act: (c) => h.orders.cancelOrder(c.id, c.ann.id),
    calls: ['cancelPaymentIntent', 'getPaymentIntent', 'refundPaymentIntent'],
    end: [REFUNDED, 0, 1],
  },
  'payment lands after the cancel': {
    setup: async () => {
      const c = await posted();
      await cardPays(c.id);
      await h.set(c.id, { status: 'CANCELLED' as any, paymentStatus: 'CANCELLED' as any });
      return c;
    },
    act: (c) => deliver(() => paidNews(c.id)),
    calls: [hook, 'refundPaymentIntent'],
    end: [REFUNDED, 0, 1],
  },
  'cancel paid': {
    setup: () => gig('paid'),
    act: (c) => h.orders.cancelOrder(c.id, c.ann.id),
    calls: refunds,
    end: [REFUNDED, 0, 1],
  },
  'helper drops out': {
    setup: () => gig(),
    act: (c) => h.orders.cancelOrder(c.id, c.ben.id),
    calls: ['findTransfer'],
    end: ['PENDING/PAID', 0, 0],
  },
  'agreed cancellation': {
    setup: async () => {
      const c = await gig();
      await h.orders.cancelOrder(c.id, c.ann.id);
      return c;
    },
    act: (c) => h.orders.answerCancelRequest(c.id, c.ben.id, CancelAnswer.APPROVE),
    calls: refunds,
    end: [REFUNDED, 0, 1],
  },
  '48-hour refund': {
    setup: async () => {
      const c = await gig();
      await h.orders.cancelOrder(c.id, c.ann.id);
      await h.set(c.id, { cancelRequestedAt: ago(49) });
      return c;
    },
    act: () => h.orders.expireCancelRequests(),
    calls: refunds,
    end: [REFUNDED, 0, 1],
  },
  confirm: {
    setup: () => gig('done'),
    act: (c) => h.orders.completeOrder(c.id, c.ann.id),
    calls: paysHelper,
    end: [PAID_OUT, 1700, 0],
  },
  'confirm, the charge never noted': {
    setup: async () => {
      const c = await gig('done');
      await h.set(c.id, { stripeChargeId: null });
      return c;
    },
    act: (c) => h.orders.completeOrder(c.id, c.ann.id),
    calls: ['getLatestChargeId', ...paysHelper],
    end: [PAID_OUT, 1700, 0],
  },
  '72-hour payment': {
    setup: async () => {
      const c = await gig('done');
      await h.set(c.id, { doneAt: ago(73) });
      return c;
    },
    act: () => h.orders.payUnansweredOrders(),
    calls: paysHelper,
    end: [PAID_OUT, 1700, 0],
  },
  'dispute to refund': {
    setup: () => disputed('refund'),
    act: () => h.orders.settleDisputes(),
    calls: refunds,
    end: [REFUNDED, 0, 1],
  },
  'dispute to payout': {
    setup: () => disputed('payout'),
    act: () => h.orders.settleDisputes(),
    calls: paysHelper,
    end: [PAID_OUT, 1700, 0],
  },
  'chargeback opened during the work': {
    setup: () => gig(),
    act: (c) => deliver(() => bankNews(c, 'created')),
    calls: [hook, 'findTransfer'],
    end: ['ACCEPTED/PAID', 0, 0],
  },
  'chargeback opened after payment': {
    setup: () => gig('completed'),
    act: (c) => deliver(() => bankNews(c, 'created')),
    calls: [hook, 'reverseTransfer'],
    end: [PAID_OUT, 0, 0],
  },
  'chargeback won': {
    setup: async () => {
      const c = await gig('completed');
      await bankNews(c, 'created');
      return c;
    },
    act: (c) => deliver(() => bankNews(c, 'closed', 'won')),
    calls: [hook, 'isRefunded', 'findTransfer', 'createTransfer'],
    end: [PAID_OUT, 1700, 0],
  },
  'chargeback lost': {
    setup: async () => {
      const c = await gig('completed');
      await bankNews(c, 'created');
      return c;
    },
    act: (c) => deliver(() => bankNews(c, 'closed', 'lost')),
    calls: [hook],
    end: [PAID_OUT, 0, 0],
    bank: 2000,
  },
  'monthly bank payout': {
    setup: async () => {
      const c = await gig('completed');
      const second = (await h.paidOrder(c.ann)).id;
      await cardPays(second);
      await h.orders.acceptOrder(second, c.ben.id);
      await h.orders.completeOrder(second, c.ann.id);
      return c;
    },
    act: () => payday('2031-01-01'),
    calls: bankPayout,
    end: [PAID_OUT, 1700, 0],
    monthly: { toBank: 3400 },
  },
  'account deletion, then payday': {
    setup: () => gig('completed'),
    act: async (c) => {
      await tap(() => h.get(UsersService).deleteAccount(c.ben.id));
      await payday('2031-01-01');
    },
    calls: bankPayout,
    end: [PAID_OUT, 1700, 0],
    monthly: { toBank: 1700 },
  },
};

const methods = Object.getOwnPropertyNames(FakeStripeGateway.prototype).filter(
  (name) => !['constructor', 'hear', 'once'].includes(name),
);

type Kind = 'down' | 'lost' | 'lost, news first' | 'once' | 'slow';
const KINDS: Kind[] = ['down', 'lost', 'lost, news first', 'once', 'slow'];
/** The signature check is local, so it has no answer to lose or to wait for. */
const table = Object.entries(operations).flatMap(([name, op]) =>
  op.calls.flatMap((method) => (method === hook ? (['down', 'once'] as Kind[]) : KINDS).map((kind) => [name, method, kind] as const)),
);

beforeAll(async () => {
  h = await Harness.start();
  orders = h.orders;
  likeStripe(h.stripe);
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async (to, _title, text) => {
    pushes.push({ to, text });
  });
});
afterAll(() => h.stop());
beforeEach(async () => {
  // The sweeps look at everything, so nothing of an earlier case may remain
  await h.db.query('TRUNCATE users, orders, monthly_payouts, team_notices CASCADE');
});

/** What Stripe's own records make it send, each event twice. */
async function news(c: Ctx) {
  const order = await h.order(c.id);
  const intent = h.stripe.paymentIntents.get(order.paymentIntentId);
  for (let i = 0; i < 2; i++) {
    if (intent?.status === 'succeeded') await paidNews(c.id);
    if (h.refundsFor(order).length) {
      await h.webhook('charge.refunded', { payment_intent: order.paymentIntentId, refunded: true });
    }
  }
}
async function sweeps(op: Operation) {
  if (op.monthly) {
    for (const day of ['2031-01-01', '2031-01-02', '2031-02-01']) await payday(day);
    return;
  }
  await h.orders.settleDisputes();
  await h.orders.expireCancelRequests();
  await h.orders.payUnansweredOrders();
  await h.orders.retryTeamMails();
}

/** Runs `act` with `method` going wrong, then lets everything recover. */
async function troubled(op: Operation, c: Ctx, method: string, kind: Kind) {
  const target = h.stripe as any;
  const real = target[method];
  let hit = 0;
  let down = true;
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => (release = r));
  const fail = () => {
    throw stripeError(kind.startsWith('lost') ? 'StripeConnectionError' : 'StripeAPIError', 'Stripe did not answer');
  };
  const spy = jest.spyOn(target, method).mockImplementation(
    method === hook
      ? (...args: any[]) => (++hit === 1 || (kind === 'down' && down) ? fail() : real.apply(target, args))
      : async (...args: any[]) => {
          const first = ++hit === 1;
          if (kind === 'down' && down) fail();
          if (kind === 'once' && first) fail();
          const answer = await real.apply(target, args);
          if (kind.startsWith('lost') && first) fail();
          if (kind === 'slow' && first) await held; // done at Stripe, the answer still on its way
          return answer;
        },
  );
  const again = async () => {
    await tap(() => op.act(c));
    await sweeps(op);
  };

  const running = tap(() => op.act(c));
  if (kind === 'slow') {
    for (let i = 0; i < 200 && !hit; i++) await sleep(5);
    const meanwhile = (async () => {
      await news(c);
      await again();
    })();
    await sleep(60);
    release();
    await meanwhile;
  }
  await running;
  expect(hit).toBeGreaterThan(0);
  // A day passes before anyone gets through again, and Stripe forgets its keys (as in crashes)
  target.usedKeys.clear();
  if (kind === 'down') {
    await again();
    await news(c);
    target.usedKeys.clear();
    down = false;
  }
  spy.mockRestore();
  if (kind === 'lost, news first') await news(c);
  await again();
  await news(c);
  await again();
}

async function check(op: Operation, c: Ctx) {
  await sleep(30); // messages are sent without being waited for
  const order = await h.order(c.id);
  const [state, helper, refunded] = op.end;
  const sum = (list: Array<{ amount: number }>) => list.reduce((total, x) => total + x.amount, 0);
  const mine = await h.db.query('SELECT id FROM orders');
  const chargesFor = (id: string) =>
    [...h.stripe.paymentIntents.values()].filter((p) => p.orderId === id && p.status === 'succeeded').length;
  const charged = chargesFor(c.id);
  const sent = sum(h.transfersFor(order));
  const takenBack = sum(
    h.stripe.reversals.filter((r) => r.orderId === c.id).map((r) => h.stripe.transfers.find((t) => t.id === r.transferId)!),
  );
  const helperHas = sent - takenBack;
  const returned = h.refundsFor(order).length * 2000 + (op.bank ?? 0);
  const walletOf = async (user: User) =>
    paymentsFromOrders(JSON.parse(JSON.stringify(await h.orders.findOrdersByUser(user.id))), user.id, 15)
      .filter((l) => l.orderId === c.id)
      .reduce((total, l) => total + Math.round(l.amount * 100) * (l.toUserId === user.id ? 1 : -1), 0);

  // What anyone was told, and whether Stripe's records bear it out
  const told = [...pushes.map((p) => p.text), ...h.mails.filter((m) => !m.to.startsWith('team@')).map((m) => m.text), ...errors];
  const claims: Array<[RegExp, boolean]> = [
    [/reward refunded|refunded the requester|already refunded|bank returned the payment/, returned > 0],
    [/you were paid|helper was paid|paid the helper|back in your balance|already paid you|helper was already paid/, sent > 0],
    [/gig was cancelled|already cancelled|has been cancelled|so it was cancelled/, order.status === 'CANCELLED'],
    [/already completed|was completed/, order.status === 'COMPLETED'],
    [/not returned to your balance/, helperHas === 0],
  ];
  const lies = told.filter((text) => claims.some(([says, true_]) => says.test(text) && !true_));

  const account = (await h.db.getRepository(User).findOneByOrFail({ id: c.ben.id })).stripeAccountId;
  const toBank = sum(h.stripe.payouts.filter((p) => p.accountId === account));

  expect({
    chargedTwice: mine.some(({ id }) => chargesFor(id) > 1),
    gig: `${order.status}/${order.paymentStatus}`,
    helperCents: helperHas,
    refunds: h.refundsFor(order).length,
    // Never more out than came in, and never both ways
    overspent: returned + helperHas > charged * 2000,
    requesterWallet: await walletOf(c.ann),
    helperWallet: await walletOf(c.ben),
    lies,
    ...(op.monthly && { toBank, left: h.stripe.balances.get(account) }),
  }).toEqual({
    chargedTwice: false,
    gig: state,
    helperCents: helper,
    refunds: refunded,
    overspent: false,
    requesterWallet: returned - charged * 2000 || 0,
    helperWallet: helperHas,
    lies: [],
    ...(op.monthly && { toBank: op.monthly.toBank, left: 0 }),
  });
}

async function ready(name: string) {
  const op = operations[name];
  const c = await op.setup();
  await sleep(10);
  pushes = [];
  errors = [];
  h.mails.length = 0;
  return { op, c };
}

describe('The table covers the gateway', () => {
  it('every method of the gateway is called by some operation, and both gateways have the same', () => {
    // Only after a refusal or a failed refund, or when the news of a payout was lost; the lost answers below get there
    const lookUps = ['findRefund', 'findReversal', 'findPayoutCents', 'getRefundedCents'];
    const called = Object.values(operations).flatMap((op) => op.calls);
    expect([...new Set([...called, ...lookUps])].sort()).toEqual([...methods].sort());
    expect(Object.getOwnPropertyNames(StripeGateway.prototype).filter((n) => n !== 'constructor').sort()).toEqual(
      [...methods].sort(),
    );
  });

  it.each(Object.keys(operations))('%s: without trouble, calls what the table says and ends right', async (name) => {
    const { op, c } = await ready(name);
    const spies = methods.map((m) => [m, jest.spyOn(h.stripe, m as any)] as const);
    await tap(() => op.act(c));
    const called = spies.filter(([, spy]) => spy.mock.calls.length).map(([m]) => m);
    spies.forEach(([, spy]) => spy.mockRestore());
    expect(called.sort()).toEqual([...op.calls].sort());
    await check(op, c);
  });
});

describe('Every step going wrong', () => {
  it.each(table)('%s, %s: %s', async (name, method, kind) => {
    const { op, c } = await ready(name);
    await troubled(op, c, method, kind);
    await check(op, c);
  });
});
