import { execFile } from 'child_process';
import * as path from 'path';
import { promisify } from 'util';
import { AuthService } from '../src/auth/auth.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { DisputeCase, DisputeRuling } from '../src/orders/dispute-judge';
import { Order, OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { CancelAnswer } from '../src/orders/orders.service';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { Harness, HOUR, stripeError } from './harness';
import { LIMITS } from '../src/orders/fair-use';

// One person takes and cancels more here than anyone may (fair-use.e2e-spec.ts has the limits)
Object.assign(LIMITS, { gigsToDo: 1000, paidCancels: 1000 });

/** Suspicions nobody had proved either way. */
let h: Harness;
let ann: User;
let ben: User;
jest.setTimeout(60000);

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());
beforeEach(async () => {
  await closeAll();
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
  h.mails.length = 0;
});
afterEach(() => {
  jest.useRealTimers();
});

/** So that the timers of one test find nothing of another's. */
const closeAll = () =>
  h.db.query(`UPDATE orders SET status = 'CANCELLED', "unsentTeamMail" = NULL WHERE status IN ('PENDING', 'ACCEPTED')`);
const freeze = (at = Date.now()) =>
  jest.useFakeTimers({
    now: at,
    doNotFake: [
      'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval',
      'clearInterval', 'setTimeout', 'clearTimeout',
    ],
  });
const bank = (order: Order, type: string, status?: string) =>
  h.webhook(type, { id: `dp_${order.id}`, payment_intent: order.paymentIntentId, status });
const PASSWORD = 'Passw0rdOld';
const signUp = async () => {
  const email = `s_${Date.now()}_${Math.random().toString(36).slice(2)}@test.com`;
  const { body } = await h.http('POST', '/auth/register', { body: { email, password: PASSWORD, name: 'Cara' } });
  return { email, token: body.token as string };
};
const me = async (token: string) => (await h.http('GET', '/users/me', { token })).status;

// ── 1. A server whose own clock is in another time zone ─────────────────

/** The real services in a process of their own: a time zone can't be changed inside jest. */
const CHILD = `
const { NestFactory } = require('@nestjs/core');
const { DataSource } = require('typeorm');
const { AppModule } = require('./src/app.module');
const { AuthService } = require('./src/auth/auth.service');
const { SafetyService } = require('./src/safety/safety.service');
const { OrdersService } = require('./src/orders/orders.service');
const { Order } = require('./src/orders/order.entity');
(async () => {
  console.log = console.warn = () => {};
  const app = await NestFactory.createApplicationContext(AppModule, { logger: false });
  const db = app.get(DataSource);
  const stamp = process.env.TZ.replace(/\\W/g, '') + Date.now();
  const person = (name) => db.getRepository('User').save({ name, email: name + stamp + '@test.com', password: 'x', emailVerified: true });
  const [ann, ben] = [await person('tza'), await person('tzb')];
  const safety = app.get(SafetyService);
  const report = () => safety.createReport(ann.id, { reportedUserId: ben.id, reason: 'SPAM' });
  const count = async () => Number((await db.query('SELECT count(*) FROM reports WHERE "reporterId" = $1', [ann.id]))[0].count);
  await report();
  await report();
  const sentTwice = await count();
  await db.query('UPDATE reports SET "createdAt" = "createdAt" - interval \\'1 hour\\' WHERE "reporterId" = $1', [ann.id]);
  await report();
  const anHourLater = (await count()) - sentTwice;
  const body = { email: 'tzc' + stamp + '@test.com', password: 'Passw0rdOk', name: 'Cara' };
  const auth = app.get(AuthService);
  await auth.register({ ...body });
  const signUpSentTwice = await auth.register({ ...body }).then(() => 'same account', (e) => e.message);
  const order = await app.get(OrdersService).createOrder(ann.id, { title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
  const orders = db.getRepository(Order);
  const createdHoursOff = Math.round(((await orders.findOneByOrFail({ id: order.id })).createdAt.getTime() - Date.now()) / 3600000) + 0;
  const roundTrip = async (iso) => {
    await orders.update(order.id, { doneAt: new Date(iso) });
    return (await orders.findOneByOrFail({ id: order.id })).doneAt.toISOString();
  };
  const summer = await roundTrip('2026-07-01T12:00:00.000Z');
  // 1:30 for the second time on the night the clocks go back in New York
  const fallBack = await roundTrip('2026-11-01T06:30:00.000Z');
  await db.query('UPDATE orders SET status = \\'CANCELLED\\' WHERE id = $1', [order.id]);
  await db.query('UPDATE reports SET "mailedAt" = now() WHERE "reporterId" = $1', [ann.id]);
  process.stdout.write('RESULT ' + JSON.stringify({ sentTwice, anHourLater, signUpSentTwice, createdHoursOff, summer, fallBack }) + '\\n');
  await app.close();
  process.exit(0);
})().catch((e) => { process.stderr.write(String(e.stack || e)); process.exit(1); });
`;

const inZone = async (zone: string) => {
  const { stdout } = await promisify(execFile)(process.execPath, ['-r', 'ts-node/register/transpile-only', '-e', CHILD], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, TZ: zone },
    timeout: 45000,
  });
  return JSON.parse(stdout.split('RESULT ')[1]);
};
const RIGHT = {
  sentTwice: 1,
  anHourLater: 1,
  signUpSentTwice: 'same account',
  createdHoursOff: 0,
  summer: '2026-07-01T12:00:00.000Z',
  fallBack: '2026-11-01T06:30:00.000Z',
};

describe('1. A server process set to another time zone', () => {
  it.each(['UTC', 'America/New_York', 'Asia/Tokyo'])('TZ=%s behaves like any other', async (zone) => {
    expect(await inZone(zone)).toEqual(RIGHT);
  });
});

// ── 2. What was reported ────────────────────────────────────────────────

describe('2. A reported gig', () => {
  it('can still be read by the team after its owner changes the words', async () => {
    const order = await h.paidOrder(ann);
    const words = `Original words ${order.id}`;
    await h.db.getRepository(Order).update(order.id, { title: words, description: words });
    expect((await h.http('POST', '/reports', { as: ben, body: { orderId: order.id, reason: 'SCAM' } })).status).toBe(201);
    await h.http('PUT', `/orders/${order.id}`, { as: ann, body: { title: 'Water plants', description: 'Two pots' } });

    const rows = await h.db.query(
      `SELECT row_to_json(o)::text AS row FROM orders o WHERE id = $1
       UNION ALL SELECT row_to_json(r)::text FROM reports r WHERE "orderId" = $1`,
      [order.id],
    );
    expect(JSON.stringify([rows, h.teamMails('report')])).toContain(words);
  });
});

// ── 3. A failed refund to someone who left ──────────────────────────────

describe('3. A refund that fails after the requester deleted their account', () => {
  it('leaves the team a way to them: the Stripe payment and customer, whose email Stripe has', async () => {
    const customer = jest.spyOn(h.stripe, 'createCustomer');
    const { email } = ann;
    const order = await h.paidOrder(ann);
    await h.orders.cancelOrder(order.id, ann.id);
    expect((await h.http('DELETE', '/users/me', { as: ann })).status).toBe(200);
    await h.webhook('refund.failed', { id: `re_${order.id}`, payment_intent: order.paymentIntentId });

    expect(customer).toHaveBeenCalledWith(email, 'Ann', ann.id);
    const [mail] = h.teamMails('refund failed');
    expect(mail.text).toContain(order.paymentIntentId);
    expect(mail.text).toContain(order.id);
    const gone = await h.db.getRepository(User).findOneByOrFail({ id: ann.id });
    expect([gone.email, gone.phone, !!gone.stripeCustomerId]).toEqual([null, null, true]);
    // Nobody can tell them: no address and no phone are left
    expect(h.mails.filter((m) => m.to === email && /did not reach/.test(m.text))).toEqual([]);
    customer.mockRestore();
  });
});

// ── 4. A gig nobody can finish ──────────────────────────────────────────

describe('4. Ways out of an accepted gig when Stripe refuses to pay the helper', () => {
  type Flag = 'working' | 'done' | 'reported' | 'cancel asked' | 'cancel declined';
  const FLAGS: Flag[] = ['working', 'done', 'reported', 'cancel asked', 'cancel declined'];

  const make = async (flag: Flag, chargeback: boolean) => {
    await closeAll();
    const { id } = await h.acceptedOrder(ann, ben);
    if (flag === 'done' || flag === 'reported') await h.orders.markDone(id, ben.id);
    if (flag === 'reported') await h.orders.disputeOrder(id, ann.id);
    if (flag.startsWith('cancel')) await h.orders.cancelOrder(id, ann.id);
    if (flag === 'cancel declined') await h.orders.answerCancelRequest(id, ben.id, CancelAnswer.DECLINE);
    if (chargeback) await bank(await h.order(id), 'charge.dispute.created');
    return id;
  };
  const later = async (id: string) => {
    await h.db.query(
      `UPDATE orders SET "doneAt" = "doneAt" - interval '100 hours', "disputedAt" = "disputedAt" - interval '100 hours',
       "cancelRequestedAt" = "cancelRequestedAt" - interval '100 hours', "cancelDeclinedAt" = "cancelDeclinedAt" - interval '100 hours'
       WHERE id = $1`,
      [id],
    );
    await h.orders.expireCancelRequests();
    await h.orders.payUnansweredOrders();
    await h.orders.settleDisputes();
  };
  const HELPER = ['helper drops out', 'helper agrees to cancel'];
  const WAYS: Record<string, (id: string) => Promise<unknown>> = {
    'requester confirms': (id) => h.orders.completeOrder(id, ann.id),
    'requester cancels, then time': (id) => h.orders.cancelOrder(id, ann.id).finally(() => later(id)),
    'requester reports, team refunds': async (id) => {
      await h.orders.disputeOrder(id, ann.id);
      await h.orders.resolveDispute(id, 'refund');
    },
    'helper drops out': (id) => h.orders.cancelOrder(id, ben.id),
    'helper agrees to cancel': (id) => h.orders.answerCancelRequest(id, ben.id, CancelAnswer.APPROVE),
    timers: later,
    'script refund': (id) => h.orders.resolveDispute(id, 'refund'),
    'script payout': (id) => h.orders.resolveDispute(id, 'payout'),
  };
  const waysOut = async (flag: Flag, chargeback: boolean) => {
    const open: string[] = [];
    for (const [name, way] of Object.entries(WAYS)) {
      const id = await make(flag, chargeback);
      await way(id).catch(() => undefined);
      if ((await h.order(id)).status !== OrderStatus.ACCEPTED) open.push(name);
    }
    return open;
  };

  it('every state has one, though some only for the helper; a bank review holds three until it ends', async () => {
    const refuse = jest
      .spyOn(h.stripe, 'createTransfer')
      .mockRejectedValue(stripeError('StripeInvalidRequestError', 'transfers are not enabled'));
    try {
      const none: string[] = [];
      const helperOnly: string[] = [];
      for (const flag of FLAGS) {
        for (const chargeback of [false, true]) {
          const open = await waysOut(flag, chargeback);
          const state = `${flag}${chargeback ? ', bank reviewing' : ''}`;
          if (!open.length) none.push(state);
          else if (open.every((way) => HELPER.includes(way))) helperOnly.push(state);
        }
      }
      expect({ none, helperOnly }).toEqual({
        none: ['reported, bank reviewing', 'cancel asked, bank reviewing', 'cancel declined, bank reviewing'],
        helperOnly: ['working, bank reviewing', 'done, bank reviewing'],
      });

      // Finished work, unpayable: once 72 h are over only the helper, the team, or a refund by hand in Stripe ends it
      for (const byHand of [true, false]) {
        const id = await make('done', false);
        await later(id);
        for (const way of ['requester confirms', 'requester cancels, then time', 'script payout']) {
          await WAYS[way](id).catch(() => undefined);
        }
        const order = await h.order(id);
        expect(order.status).toBe(OrderStatus.ACCEPTED);
        if (byHand) await h.webhook('charge.refunded', { payment_intent: order.paymentIntentId, refunded: true });
        else await WAYS['script refund'](id);
        expect((await h.order(id)).status).toBe(OrderStatus.CANCELLED);
      }

      // The bank's answer releases the held ones
      const held = await make('reported', true);
      await bank(await h.order(held), 'charge.dispute.closed', 'won');
      await h.orders.resolveDispute(held, 'refund');
      expect((await h.order(held)).status).toBe(OrderStatus.CANCELLED);
    } finally {
      refuse.mockRestore();
    }
  });
});

// ── 5. The dispute review ───────────────────────────────────────────────

describe('5. The dispute review', () => {
  let judge: jest.SpyInstance<Promise<DisputeRuling>, [DisputeCase]>;
  const ruling = (decision: DisputeRuling['decision']): DisputeRuling => ({
    decision,
    confidence: decision === 'needs_human' ? 0 : 0.95,
    reason: 'Because.',
  });
  beforeEach(() => {
    judge = jest.spyOn(h.orders.disputeJudge!, 'judge');
  });
  afterEach(() => judge.mockRestore());

  it('"needs a person" while the bank opens a review: the team has the gig and can settle it after', async () => {
    const order = await h.disputedOrder(ann, ben);
    judge.mockImplementationOnce(async () => {
      await bank(order, 'charge.dispute.created');
      return ruling('needs_human');
    });
    await h.orders.settleDisputes();
    expect(h.teamMails('Dispute needs a person')[0].text).toContain(order.id);
    await expect(h.orders.resolveDispute(order.id, 'refund')).rejects.toThrow(/bank is reviewing/);
    await bank(order, 'charge.dispute.closed', 'won');
    await h.orders.resolveDispute(order.id, 'refund');
    expect((await h.order(order.id)).paymentStatus).toBe(OrderPaymentStatus.REFUNDED);
  });

  it('a safety report on the gig does not stop the automatic decision', async () => {
    const order = await h.disputedOrder(ann, ben);
    await h.http('POST', '/reports', { as: ben, body: { orderId: order.id, reason: 'SAFETY' } });
    judge.mockResolvedValueOnce(ruling('refund'));
    await h.orders.settleDisputes();
    expect(h.refundsFor(order)).toHaveLength(1);
  });

  it('with an empty chat, a confident answer is carried out', async () => {
    const order = await h.disputedOrder(ann, ben);
    judge.mockResolvedValueOnce(ruling('payout'));
    await h.orders.settleDisputes();
    expect(judge.mock.calls[0][0].messages).toEqual([]);
    expect(h.transfersFor(order)).toHaveLength(1);
  });
});

// ── 6. Positions (poles and the 180° meridian: nearby-truth "Hard places on the globe") ──

describe('6. A position with more digits than the database keeps', () => {
  it('at the very edge of the globe is stored and searched without an error', async () => {
    const at = { latitude: 89.99999999999999, longitude: -179.99999999999999 };
    const posted = await h.http('POST', '/orders', {
      as: ann,
      body: { title: 'Carry boxes', rewardAmount: 20, ...at },
    });
    expect(posted.status).toBe(201);
    const found = await h.http('GET', `/orders/nearby?latitude=${at.latitude}&longitude=${at.longitude}`, { as: ben });
    expect(found.status).toBe(200);
  });
});

// ── 7. Passwords (sign-ups in two letter cases: account-races) ──────────

describe('7. Changes to a password that happen close together', () => {
  const change = (token: string, currentPassword: string, newPassword: string) =>
    h.http('PATCH', '/users/me', { token, body: { currentPassword, newPassword } });

  it('two changes within one second: only the newest login stays', async () => {
    const { token } = await signUp();
    freeze(Math.floor(Date.now() / 1000) * 1000 + 100);
    const first = await change(token, PASSWORD, 'Passw0rdTwo');
    const second = await change(first.body.token, 'Passw0rdTwo', 'Passw0rdThree');
    expect(await me(second.body.token)).toBe(200);
    expect(await me(first.body.token)).toBe(401);
  });

  it('a login that is being checked while the password is reset does not stay logged in', async () => {
    const { email } = await signUp();
    const { body: asked } = await h.http('POST', '/auth/forgot-password', { body: { email } });
    const users = h.get(UsersService);
    const find = users.findAllByEmail.bind(users);
    const slow = jest.spyOn(users, 'findAllByEmail').mockImplementationOnce(async (address) => {
      // Read before the reset, answered in the second after it
      const found = await find(address);
      const reset = await h.http('POST', '/auth/reset-password', {
        body: { email, code: asked.devResetCode, newPassword: 'Passw0rdReset' },
      });
      expect(reset.status).toBe(200);
      await new Promise((r) => setTimeout(r, 1100));
      return found;
    });
    const login = await h.get(AuthService).login({ identifier: email, password: PASSWORD }, '10.9.8.7');
    slow.mockRestore();
    expect(await me(login.token)).toBe(401);
  });
});

// ── 8. Payday (several currencies and pending: stripe-gateway.spec; negative: stuck-for-good; a lost 1st: calendar) ──

describe('8. Money that Stripe releases during the 1st', () => {
  it('after the first run of the day waits for the next month', async () => {
    const payDay = (at: string) => (h.orders as any).monthlyHelperPayouts(new Date(at));
    const paid = () => h.stripe.payouts.filter((p) => p.accountId === ben.stripeAccountId).map((p) => p.amount);
    await payDay('2027-03-01T00:00:00Z'); // still pending, so nothing is available
    h.stripe.balances.set(ben.stripeAccountId, 4000);
    await payDay('2027-03-01T12:00:00Z');
    expect(paid()).toEqual([]);
    await payDay('2027-04-01T00:00:00Z');
    expect(paid()).toEqual([4000]);
  });
});

// ── 9. Pushes (expired token: push-delivery "is forgotten after news…"; a phone handed on: pushes "Which phone") ──

describe('9. Pushes', () => {
  it('1,000 people near one gig each get it once, 100 to a request', async () => {
    const spot = { latitude: -33.9, longitude: 18.4 };
    const tag = Date.now();
    await h.db.query(
      `INSERT INTO users (name, email, password, "lastLatitude", "lastLongitude", "lastLocationUpdatedAt", "expoPushToken")
       SELECT 'Crowd', 'crowd' || n || '_' || $3 || '@test.com', 'x', $1, $2, $4, 'ExponentPushToken[' || $3 || '-' || n || ']'
       FROM generate_series(1, 1000) n`,
      [spot.latitude, spot.longitude, String(tag), new Date()],
    );
    const expo = (h.get(NotificationsService) as any).expo;
    const send = jest
      .spyOn(expo, 'sendPushNotificationsAsync')
      .mockImplementation(async (messages: any) => messages.map(() => ({ status: 'ok', id: 'r' })));
    try {
      await h.get(NotificationsService).sendNewOrderNotification('gig', 'Carry boxes', 20, spot, ann.id);
      const batches = send.mock.calls.map(([messages]) => messages as Array<{ to: string }>);
      expect(Math.max(...batches.map((b) => b.length))).toBe(100);
      expect(new Set(batches.flat().map((m) => m.to)).size).toBe(1000);
      expect(batches.flat()).toHaveLength(1000);
    } finally {
      send.mockRestore();
      await h.db.query(`UPDATE users SET "expoPushToken" = NULL WHERE name = 'Crowd'`);
    }
  });

  it('two accounts that register one phone at the same moment do not both keep it', async () => {
    const users = h.get(UsersService);
    let both = 0;
    for (let i = 0; i < 20; i++) {
      const token = `ExponentPushToken[shared-${Date.now()}-${i}]`;
      await Promise.all([users.savePushToken(ann.id, token), users.savePushToken(ben.id, token)]);
      if ((await h.db.getRepository(User).countBy({ expoPushToken: token })) > 1) both++;
    }
    expect(both).toBe(0);
  });

  it('two people who swap phones at the same moment both keep their notifications', async () => {
    const users = h.get(UsersService);
    let [annsPhone, bensPhone] = ['a', 'b'].map((phone) => `ExponentPushToken[swap-${Date.now()}-${phone}]`);
    await users.savePushToken(ann.id, annsPhone);
    await users.savePushToken(ben.id, bensPhone);
    for (let i = 0; i < 30; i++) {
      [annsPhone, bensPhone] = [bensPhone, annsPhone];
      await Promise.all([users.savePushToken(ann.id, annsPhone), users.savePushToken(ben.id, bensPhone)]);
    }
    expect((await users.findById(ann.id))!.expoPushToken).toBe(annsPhone);
    expect((await users.findById(ben.id))!.expoPushToken).toBe(bensPhone);
  });
});
