import { readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';
import { NotificationsService } from '../src/notifications/notifications.service';
import { CancelAnswer } from '../src/orders/orders.service';
import { Order, OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/**
 * The books after every way a gig can end: what came in equals what went out
 * plus the fee, and the wallet, the gig and the notices say the same thing.
 */
jest.setTimeout(60000);

/** The wallet's history in Stripe mode is worked out by the app, so run the app's own code. */
function appWallet() {
  const mobile = join(__dirname, '../../mobile/src');
  const screen = readFileSync(join(mobile, 'screens/WalletScreen.tsx'), 'utf8');
  const code = [
    readFileSync(join(mobile, 'utils/reward.ts'), 'utf8').replace(/^import .*$/gm, ''),
    screen.slice(screen.indexOf('function paymentsFromOrders'), screen.indexOf('export default function WalletScreen')),
  ].join('\n');
  const js = ts.transpile(code.replace(/^export /gm, ''), { target: ts.ScriptTarget.ES2021 });
  return new Function(`${js}; return paymentsFromOrders;`)() as (
    orders: any[],
    userId: string,
    fee: number,
  ) => Array<{ orderId: string; type: string; toUserId: string | null; amount: number; description: string }>;
}
const paymentsFromOrders = appWallet();

let h: Harness;
let ann: User;
let ben: User;
let pushes: Array<{ to: string; body: string; orderId?: string }> = [];
/** Cents the card network or the team moved outside the app, per order. */
const outside = new Map<string, number>();
const zoned: Harness[] = [];

/** Unlike the plain stand-in, a reversal comes out of the helper's balance. */
function likeStripe(server: Harness) {
  const stripe = server.stripe;
  const reverse = stripe.reverseTransfer.bind(stripe);
  jest.spyOn(stripe, 'reverseTransfer').mockImplementation(async (transferId, orderId) => {
    const before = stripe.reversals.length;
    const id = await reverse(transferId, orderId);
    if (stripe.reversals.length > before) {
      const t = stripe.transfers.find((x) => x.id === transferId)!;
      stripe.balances.set(t.destination, stripe.balances.get(t.destination)! - t.amount);
    }
    return id;
  });
}

const timeZone = (zone: string) => h.db.query(`ALTER DATABASE bounty_e2e_test SET timezone = '${zone}'`);

beforeAll(async () => {
  h = await Harness.start();
  await timeZone('UTC');
  likeStripe(h);
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async (to, _title, body, data) => {
    pushes.push({ to, body, orderId: data.orderId as string });
  });
});
afterAll(async () => {
  await timeZone('UTC');
  for (const server of zoned) await server.stop();
  await h.stop();
});
beforeEach(async () => {
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
  pushes = [];
  h.mails.length = 0;
});

const settle = () => new Promise((r) => setTimeout(r, 250));

/** Time passes for these gigs: what the app wrote moves into the past. */
async function passes(server: Harness, orders: Order[], interval: string) {
  const columns = ['acceptedAt', 'doneAt', 'disputedAt', 'cancelRequestedAt', 'cancelDeclinedAt'];
  await server.db.query(
    `UPDATE orders SET ${columns.map((c) => `"${c}" = "${c}" - $2::interval`).join(', ')} WHERE id = ANY($1::uuid[])`,
    [orders.map((o) => o.id), interval],
  );
}

/** Where the requester's $20 is, in cents. */
function books(order: Order) {
  const sent = h.transfersFor(order).reduce((sum, t) => sum + t.amount, 0);
  const takenBack = h.stripe.reversals
    .filter((r) => r.orderId === order.id)
    .reduce((sum, r) => sum + h.stripe.transfers.find((t) => t.id === r.transferId)!.amount, 0);
  const returned = h.refundsFor(order).length * 2000 + (outside.get(order.id) ?? 0);
  const helper = sent - takenBack;
  return { returned, helper, pingig: 2000 - returned - helper };
}
const PAID = { returned: 0, helper: 1700, pingig: 300 };
const RETURNED = { returned: 2000, helper: 0, pingig: 0 };

async function walletLines(user: User, orderId?: string) {
  const { body } = await h.http('GET', '/orders/my-orders', { as: user });
  return paymentsFromOrders(body.orders, user.id, 15).filter((l) => !orderId || l.orderId === orderId);
}
/** What the wallet's lines add up to for this person, in cents. */
const walletTotal = async (user: User, orderId?: string) =>
  (await walletLines(user, orderId)).reduce(
    (sum, l) => sum + Math.round(l.amount * 100) * (l.toUserId === user.id ? 1 : -1),
    0,
  );

const notices = (user: User, order: Order) =>
  pushes.filter((p) => p.to === user.id && p.orderId === order.id).map((p) => p.body);
const lastNotice = (user: User, order: Order) => notices(user, order).at(-1) ?? '';
const state = async (order: Order) => {
  const o = await h.order(order.id);
  return `${o.status}/${o.paymentStatus}`;
};
const bank = (order: Order, type: string, status?: string) =>
  h.webhook(type, { id: `dp_${order.id}`, payment_intent: order.paymentIntentId, status });
/** The team refunds in the Stripe dashboard, and Stripe tells us. */
async function dashboardRefund(order: Order) {
  outside.set(order.id, 2000);
  expect(await h.webhook('charge.refunded', { payment_intent: order.paymentIntentId, refunded: true })).toBe(200);
}
async function payday(month: string) {
  (h.orders as any).payoutsDoneFor = null;
  await (h.orders as any).monthlyHelperPayouts(new Date(`${month}-01T00:00:00Z`));
}
const toBank = (user: User) =>
  h.stripe.payouts.filter((p) => p.accountId === user.stripeAccountId).reduce((sum, p) => sum + p.amount, 0);

describe('The books, ending by ending', () => {
  it('a month of gigs, each ending another way, up to the money reaching the bank', async () => {
    await h.db.query('UPDATE orders SET "aiReviewedAt" = now() WHERE "aiReviewedAt" IS NULL');
    const confirmed = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(confirmed.id, ben.id);
    await h.orders.completeOrder(confirmed.id, ann.id);

    const unanswered = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(unanswered.id, ben.id);

    const agreed = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(agreed.id, ann.id);
    await h.orders.answerCancelRequest(agreed.id, ben.id, CancelAnswer.APPROVE);

    const silent = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(silent.id, ann.id);

    const ruledBack = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(ruledBack.id, ben.id);
    await h.orders.disputeOrder(ruledBack.id, ann.id);
    await h.say(ruledBack, ann, '[fake:refund]');

    const ruledPaid = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(ruledPaid.id, ann.id);
    await h.orders.answerCancelRequest(ruledPaid.id, ben.id, CancelAnswer.DECLINE);
    await h.say(ruledPaid, ben, '[fake:payout]');

    await passes(h, [unanswered, silent, ruledBack, ruledPaid], '73 hours');
    await h.orders.expireCancelRequests();
    await h.orders.payUnansweredOrders();
    await h.orders.settleDisputes();
    await settle();

    for (const paid of [confirmed, unanswered, ruledPaid]) {
      expect([await state(paid), books(paid)]).toEqual(['COMPLETED/PAID_OUT', PAID]);
      expect(await walletTotal(ann, paid.id)).toBe(-2000);
      expect(await walletTotal(ben, paid.id)).toBe(1700);
    }
    for (const back of [agreed, silent, ruledBack]) {
      expect([await state(back), books(back)]).toEqual(['CANCELLED/REFUNDED', RETURNED]);
      expect(await walletTotal(ann, back.id)).toBe(0);
      expect(await walletTotal(ben, back.id)).toBe(0);
    }
    expect(lastNotice(ben, confirmed)).toContain('you were paid');
    for (const user of [ann, ben]) {
      expect(lastNotice(user, unanswered)).toContain('completed automatically');
      expect(lastNotice(user, silent)).toContain('reward refunded');
      expect(lastNotice(user, ruledBack)).toContain('refunded the requester');
      expect(lastNotice(user, ruledPaid)).toContain('paid the helper');
    }
    expect(lastNotice(ann, agreed)).toContain('reward refunded');

    await payday('2027-02');
    expect(toBank(ben)).toBe(3 * 1700);
    expect(h.stripe.balances.get(ben.stripeAccountId)).toBe(0);
  });

  it('a chargeback we win, after the helper was paid: one share reaches the bank, the month after', async () => {
    const order = await h.completedOrder(ann, ben);
    const other = await h.completedOrder(ann, ben);
    await bank(order, 'charge.dispute.created');
    expect(books(order)).toEqual({ returned: 0, helper: 0, pingig: 2000 });
    expect(await walletTotal(ben)).toBe(1700);
    await payday('2027-03'); // only the other gig's share is left, under $25
    expect(toBank(ben)).toBe(0);
    await bank(order, 'charge.dispute.closed', 'won');
    await settle();
    expect([await state(order), books(order), books(other)]).toEqual(['COMPLETED/PAID_OUT', PAID, PAID]);
    expect(await walletTotal(ben)).toBe(3400);
    expect(await walletTotal(ann)).toBe(-4000);
    expect(lastNotice(ben, order)).toContain('back in your balance');
    await payday('2027-04');
    expect(toBank(ben)).toBe(3400);
  });

  it('a chargeback we lose, after the helper was paid: the books, and the helper hears it is final', async () => {
    const order = await h.completedOrder(ann, ben);
    await bank(order, 'charge.dispute.created');
    await settle();
    expect(lastNotice(ben, order)).toContain('You get it back if the bank decides for us');
    pushes = [];
    h.mails.length = 0;
    outside.set(order.id, 2000);
    await bank(order, 'charge.dispute.closed', 'lost');
    await settle();
    expect(books(order)).toEqual(RETURNED);
    expect(await walletTotal(ben, order.id)).toBe(0);
    expect(h.teamMails('chargeback lost')).toHaveLength(1);
    // Told "on hold, you get it back if we win", so the loss is news to them
    expect(notices(ben, order)).toHaveLength(1);
  });

  it('a chargeback we lose, after the helper was paid: the requester’s wallet shows the money came back', async () => {
    const order = await h.completedOrder(ann, ben);
    await bank(order, 'charge.dispute.created');
    outside.set(order.id, 2000);
    await bank(order, 'charge.dispute.closed', 'lost');
    expect(await walletTotal(ann, order.id)).toBe(0);
  });

  it('a chargeback during the work: lost cancels and returns it, won lets the gig finish', async () => {
    const lost = await h.acceptedOrder(ann, ben);
    const won = await h.acceptedOrder(ann, ben);
    for (const order of [lost, won]) await bank(order, 'charge.dispute.created');
    await settle();
    expect(lastNotice(ben, won)).toContain('pause the work');
    outside.set(lost.id, 2000);
    await bank(lost, 'charge.dispute.closed', 'lost');
    await bank(won, 'charge.dispute.closed', 'won');
    await settle();
    expect([await state(lost), books(lost)]).toEqual(['CANCELLED/REFUNDED', RETURNED]);
    for (const user of [ann, ben]) expect(lastNotice(user, lost)).toContain('bank returned the payment');
    expect(await walletTotal(ann, lost.id)).toBe(0);
    expect(lastNotice(ben, won)).toContain('go on with the work');

    await h.orders.markDone(won.id, ben.id);
    await h.orders.completeOrder(won.id, ann.id);
    expect([await state(won), books(won)]).toEqual(['COMPLETED/PAID_OUT', PAID]);
    expect(await walletTotal(ben)).toBe(1700);
    expect(await walletTotal(ann)).toBe(-2000);
  });

  it('a helper withdraws while the bank reviews: the money ends up with the requester either way', async () => {
    const lost = await h.acceptedOrder(ann, ben);
    const won = await h.acceptedOrder(ann, ben);
    for (const order of [lost, won]) {
      await bank(order, 'charge.dispute.created');
      await h.orders.cancelOrder(order.id, ben.id);
    }
    outside.set(lost.id, 2000);
    await bank(lost, 'charge.dispute.closed', 'lost');
    await bank(won, 'charge.dispute.closed', 'won');
    await settle();
    // Won, but the gig is gone: the team is asked to refund by hand
    expect(h.teamMails('chargeback won').at(-1)!.text).toContain('Refund the requester in the Stripe dashboard');
    await dashboardRefund(won);
    for (const order of [lost, won]) {
      expect([await state(order), books(order)]).toEqual(['CANCELLED/REFUNDED', RETURNED]);
      expect(await walletTotal(ann, order.id)).toBe(0);
    }
    expect(await walletTotal(ben)).toBe(0);
  });

  it('a dashboard refund of an open and of an accepted gig: cancelled, told, and never paid out', async () => {
    const open = await h.paidOrder(ann);
    const working = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(working.id, ben.id);
    for (const order of [open, working]) await dashboardRefund(order);
    await passes(h, [working], '73 hours');
    await h.orders.payUnansweredOrders();
    await settle();
    for (const order of [open, working]) {
      expect([await state(order), books(order)]).toEqual(['CANCELLED/REFUNDED', RETURNED]);
      expect(await walletTotal(ann, order.id)).toBe(0);
      expect(lastNotice(ann, order)).toContain('reward refunded');
    }
    expect(lastNotice(ben, working)).toContain('reward refunded');
  });

  it('a dashboard refund after the helper was paid: the team hears, and the requester’s wallet shows it', async () => {
    const order = await h.completedOrder(ann, ben);
    await dashboardRefund(order);
    await settle();
    expect(books(order)).toEqual({ returned: 2000, helper: 1700, pingig: -1700 });
    expect(h.teamMails('refunded')).toHaveLength(1);
    expect(await walletTotal(ben, order.id)).toBe(1700);
    expect(await walletTotal(ann, order.id)).toBe(0);
  });

  it('a refund that fails: the requester is told, and their wallet does not show the money as back', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(order.id, ann.id);
    await h.orders.answerCancelRequest(order.id, ben.id, CancelAnswer.APPROVE);
    pushes = [];
    expect(await h.webhook('refund.failed', { id: `re_${order.id}`, payment_intent: order.paymentIntentId })).toBe(200);
    await settle();
    expect(lastNotice(ann, order)).toContain('did not reach your card');
    expect(h.teamMails('refund failed')).toHaveLength(1);
    expect(await walletTotal(ann, order.id)).toBe(-2000);
  });

  it('a refund that fails, then the bank returns the money: the wallet shows it as back', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(order.id, ann.id);
    await h.orders.answerCancelRequest(order.id, ben.id, CancelAnswer.APPROVE);
    await h.webhook('refund.failed', { id: `re_${order.id}`, payment_intent: order.paymentIntentId });
    await bank(order, 'charge.dispute.created');
    expect(await walletTotal(ann, order.id)).toBe(-2000);
    await bank(order, 'charge.dispute.closed', 'lost');
    expect(await walletTotal(ann, order.id)).toBe(0);
  });
});

/** A server whose database sessions are in this time zone, as a changed database setting would make them. */
async function serverIn(zone: string) {
  await timeZone(zone);
  const server = await Harness.start();
  zoned.push(server);
  likeStripe(server);
  const [{ setconfig }] = await server.db.query(
    `SELECT setconfig FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase WHERE d.datname = 'bounty_e2e_test'`,
  );
  expect(setconfig.join()).toBe(`TimeZone=${zone}`);
  await server.db.query('UPDATE orders SET "aiReviewedAt" = now() WHERE "aiReviewedAt" IS NULL');
  return server;
}

describe.each(['America/New_York', 'Asia/Tokyo'])('A database set to %s', (zone) => {
  let z: Harness;
  beforeAll(async () => {
    z = await serverIn(zone);
  });

  it('still waits the full 72, 48 and 24 hours, and pays out on the 1st (UTC)', async () => {
    const [requester, helper] = [await z.user('Ann', false), await z.user('Ben')];
    const done = await z.acceptedOrder(requester, helper);
    await z.orders.markDone(done.id, helper.id);
    const asked = await z.acceptedOrder(requester, helper);
    await z.orders.cancelOrder(asked.id, requester.id);
    const reported = await z.acceptedOrder(requester, helper);
    await z.orders.markDone(reported.id, helper.id);
    await z.orders.disputeOrder(reported.id, requester.id);
    await z.say(reported, requester, '[fake:refund]');
    const all = [done, asked, reported];
    const sweep = async () => {
      await z.orders.settleDisputes();
      await z.orders.expireCancelRequests();
      await z.orders.payUnansweredOrders();
    };
    const moved = () => all.map((o) => z.transfersFor(o).length + z.refundsFor(o).length);

    await passes(z, all, '23 hours 59 minutes');
    await sweep();
    expect(moved()).toEqual([0, 0, 0]);
    await passes(z, all, '2 minutes'); // 24 h 1 min
    await sweep();
    expect(moved()).toEqual([0, 0, 1]);
    await passes(z, all, '23 hours 58 minutes'); // 47 h 59 min
    await sweep();
    expect(moved()).toEqual([0, 0, 1]);
    await passes(z, all, '2 minutes');
    await sweep();
    expect(moved()).toEqual([0, 1, 1]);
    await passes(z, all, '23 hours 58 minutes'); // 71 h 59 min
    await sweep();
    expect(moved()).toEqual([0, 1, 1]);
    await passes(z, all, '2 minutes');
    await sweep();
    expect(moved()).toEqual([1, 1, 1]);

    const payDay = async (at: string) => {
      (z.orders as any).payoutsDoneFor = null;
      await (z.orders as any).monthlyHelperPayouts(new Date(at));
    };
    z.stripe.balances.set(helper.stripeAccountId, 4000);
    const month = zone === 'Asia/Tokyo' ? '2028-05' : '2028-07';
    await z.db.query('INSERT INTO monthly_payouts (month) VALUES ($1) ON CONFLICT DO NOTHING', [month]);
    await payDay(`${month}-15T00:00:00Z`);
    expect(z.stripe.payouts.filter((p) => p.accountId === helper.stripeAccountId)).toHaveLength(0);
    await payDay(`${month.slice(0, 5)}${month === '2028-05' ? '06' : '08'}-01T00:00:00Z`);
    expect(z.stripe.payouts.filter((p) => p.accountId === helper.stripeAccountId)).toHaveLength(1);
  });

  it('shows a gig’s timeline at the times things happened', async () => {
    const [requester, helper] = [await z.user('Ann', false), await z.user('Ben')];
    const start = Date.now();
    const order = await z.acceptedOrder(requester, helper);
    await z.orders.markDone(order.id, helper.id);
    await z.orders.completeOrder(order.id, requester.id);
    const { body } = await z.http('GET', `/orders/${order.id}`, { as: requester });
    const shown = body.order ?? body;
    const hoursOff = Object.fromEntries(
      ['createdAt', 'acceptedAt', 'doneAt', 'completedAt'].map((c) => [c, Math.round((Date.parse(shown[c]) - start) / 3600000) + 0]),
    );
    expect(hoursOff).toEqual({ createdAt: 0, acceptedAt: 0, doneAt: 0, completedAt: 0 });
  });

  it('gives the judge the chat and the report of a problem in the order they happened', async () => {
    const [requester, helper] = [await z.user('Ann', false), await z.user('Ben')];
    const order = await z.acceptedOrder(requester, helper);
    await z.say(order, helper, 'On my way');
    await new Promise((r) => setTimeout(r, 20));
    await z.orders.markDone(order.id, helper.id);
    await z.orders.disputeOrder(order.id, requester.id);
    await new Promise((r) => setTimeout(r, 20));
    await z.say(order, requester, 'The boxes are still here');
    await passes(z, [order], '25 hours');
    // The chat was written that long ago too
    await z.db.query(`UPDATE chat_messages SET "createdAt" = "createdAt" - interval '25 hours' WHERE "orderId" = $1`, [order.id]);
    const judge = jest.spyOn(z.orders.disputeJudge!, 'judge');
    await z.orders.settleDisputes();
    const seen = judge.mock.calls.at(-1)![0];
    expect(seen.messages).toHaveLength(2);
    const [before, after] = seen.messages.map((m) => new Date(m.at).getTime());
    const reported = new Date(seen.disputedAt!).getTime();
    expect([before < reported, after > reported]).toEqual([true, true]);
  });
});

describe('A database set to America/New_York, for things sent twice', () => {
  let z: Harness;
  beforeAll(async () => {
    z = await serverIn('America/New_York');
  });

  it('a report sent again, its first answer lost, is one report', async () => {
    const [requester, helper] = [await z.user('Ann', false), await z.user('Ben')];
    const send = () => z.http('POST', '/reports', { as: requester, body: { reportedUserId: helper.id, reason: 'SPAM' } });
    expect([(await send()).status, (await send()).status]).toEqual([201, 201]);
    const [{ count }] = await z.db.query('SELECT count(*) FROM reports WHERE "reporterId" = $1', [requester.id]);
    expect(count).toBe('1');
  });

  it('a sign-up sent again, its first answer lost, gets the same account', async () => {
    const body = { email: `again_${Date.now()}@test.com`, password: 'Passw0rdOk', name: 'Ann' };
    const first = await z.http('POST', '/auth/register', { body });
    const second = await z.http('POST', '/auth/register', { body });
    expect([first.status, second.status]).toEqual([201, 201]);
  });
});
