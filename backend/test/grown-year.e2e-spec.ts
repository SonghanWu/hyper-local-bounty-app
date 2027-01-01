import * as bcrypt from 'bcrypt';
import { createHash, randomUUID } from 'crypto';
import { Client } from 'pg';
import { io, Socket } from 'socket.io-client';
import { AddUsersLowerEmailIndex1805000000000 as M1805 } from '../src/migrations/1805000000000-AddUsersLowerEmailIndex';
import { AddAiClaimedAt1806000000000 as M1806 } from '../src/migrations/1806000000000-AddAiClaimedAt';
import { AddReturnedPayoutId1807000000000 as M1807 } from '../src/migrations/1807000000000-AddReturnedPayoutId';
import { AddMonthlyPayouts1808000000000 as M1808 } from '../src/migrations/1808000000000-AddMonthlyPayouts';
import { AddReturnedMoney1809000000000 as M1809 } from '../src/migrations/1809000000000-AddReturnedMoney';
import { NotificationsService } from '../src/notifications/notifications.service';
import { Harness } from './harness';

/**
 * The service after a year: 20,000 people, 100,000 gigs, 300,000 messages.
 * Every query a request or a timer runs is explained on that data; reading much
 * more of a big table than it needs is a failure, however fast CI happens to be.
 */
let h: Harness;
const open: Socket[] = [];
const pushes: any[] = [];
jest.setTimeout(60000);

/** The same ids as in the SQL below. */
const uid = (seed: string) => {
  const m = createHash('md5').update(seed).digest('hex');
  return `${m.slice(0, 8)}-${m.slice(8, 12)}-4${m.slice(13, 16)}-8${m.slice(17, 20)}-${m.slice(20)}`;
};
const user = (i: number) => ({ id: uid(`user${i}`) });
const gig = (i: number) => uid(`order${i}`);
const CITY = { latitude: 40.78, longitude: -73.87 };
const PASSWORD = 'Sunny123day';

/** A year takes longer to write than the server lets any of its own statements take. */
async function unhurried() {
  const { host, port, username, password, database } = h.db.options as any;
  const client = new Client({ host, port, user: username, password, database, options: '-c TimeZone=UTC' });
  await client.connect();
  return client;
}
async function vacuum() {
  const client = await unhurried();
  await client.query('VACUUM ANALYZE');
  await client.end();
}

/** Users 1-15000 post gigs (user 1 a great many), 15001-20000 help. */
async function aYear() {
  const hash = await bcrypt.hash(PASSWORD, 10);
  const run = await unhurried();
  // The same city every time: with luck of the draw, too few people are near a gig now and then
  await run.query('SELECT setseed(0.42)');
  await run.query(`CREATE OR REPLACE FUNCTION pg_temp.uid(seed text) RETURNS uuid LANGUAGE sql IMMUTABLE AS
    $$ SELECT overlay(overlay(md5(seed) placing '4' from 13) placing '8' from 17)::uuid $$`);
  await run.query(
    `INSERT INTO users (id, email, phone, password, name, "emailVerified", "expoPushToken", "stripeAccountId",
                        "stripePayoutsEnabled", "lastLatitude", "lastLongitude", "lastLocationUpdatedAt", "createdAt")
     SELECT pg_temp.uid('user' || i), 'year' || i || '@city.test', '+1555' || lpad(i::text, 7, '0'), $1, 'Year ' || i, true,
            CASE WHEN i % 3 <> 0 THEN 'ExponentPushToken[year' || i || ']' END,
            CASE WHEN i > 15000 THEN 'acct_year_' || i END, i > 15000,
            40.65 + random() * 0.27, -74.05 + random() * 0.36,
            now() AT TIME ZONE 'UTC' - CASE WHEN i % 10 = 0 THEN random() * interval '25 minutes' ELSE interval '1 day' + random() * interval '30 days' END,
            now() - random() * interval '365 days'
     FROM generate_series(1, 20000) i`,
    [hash],
  );
  // Of every 100 gigs 3 are open, 1 is being worked on, 10 were cancelled and 86 are done
  await run.query(`
    INSERT INTO orders (id, title, description, "rewardAmount", status, "paymentStatus", latitude, longitude, "requesterId",
                        "helperId", "paymentIntentId", "stripeChargeId", "stripeTransferId", "acceptedAt", "completedAt",
                        "doneAt", "disputedAt", "cancelRequestedAt", "aiReviewedAt", "createdAt", "updatedAt")
    SELECT pg_temp.uid('order' || i), 'Task ' || i, 'Pick up a parcel and bring it to the front desk.', 10 + i % 190,
           s::orders_status_enum,
           CASE s WHEN 'PENDING' THEN CASE WHEN i % 500 < 100 THEN 'REQUIRES_PAYMENT' ELSE 'PAID' END
                  WHEN 'ACCEPTED' THEN 'PAID' WHEN 'COMPLETED' THEN 'PAID_OUT' ELSE 'REFUNDED' END,
           40.65 + random() * 0.27, -74.05 + random() * 0.36,
           pg_temp.uid('user' || CASE WHEN i % 33 = 0 THEN 1 ELSE 2 + i % 14999 END),
           CASE WHEN s IN ('ACCEPTED', 'COMPLETED') THEN pg_temp.uid('user' || (15001 + i / 100 % 5000 + i % 100 * 7 % 50)) END,
           'pi_year_' || i, 'ch_year_' || i, CASE WHEN s = 'COMPLETED' THEN 'tr_year_' || i END,
           CASE WHEN s IN ('ACCEPTED', 'COMPLETED') THEN at + interval '1 hour' END,
           CASE WHEN s = 'COMPLETED' THEN at + interval '2 hours' END,
           -- Some of the work in progress is overdue for the timers
           CASE WHEN s = 'ACCEPTED' AND i / 100 % 20 = 0 THEN now() - interval '4 days'
                WHEN s = 'ACCEPTED' AND i / 100 % 20 = 2 THEN now() - interval '30 hours' END,
           CASE WHEN s = 'ACCEPTED' AND i / 100 % 20 = 2 THEN now() - interval '26 hours'
                WHEN s = 'COMPLETED' AND i % 97 = 0 THEN at END,
           CASE WHEN s = 'ACCEPTED' AND i / 100 % 20 = 1 THEN now() - interval '3 days' END,
           CASE WHEN s = 'COMPLETED' AND i % 97 = 0 THEN at END,
           at, at
    FROM (SELECT i, CASE WHEN i % 100 < 3 THEN 'PENDING' WHEN i % 100 = 3 THEN 'ACCEPTED' WHEN i % 100 < 14 THEN 'CANCELLED' ELSE 'COMPLETED' END AS s,
                 (now() AT TIME ZONE 'UTC') - interval '2 days' - random() * interval '363 days' AS at
          FROM generate_series(1, 100000) i) x`);
  await run.query(`
    INSERT INTO chat_messages ("orderId", "senderId", message, "createdAt")
    SELECT id, CASE WHEN n % 2 = 0 THEN "requesterId" ELSE "helperId" END, 'On my way, five minutes.', "acceptedAt" + n * interval '1 minute'
    FROM orders, generate_series(1, 4) n WHERE "helperId" IS NOT NULL AND right(title, 2) <> '99' AND id <> pg_temp.uid('order303')`);
  // One gig that somebody talked and talked about
  await run.query(`
    INSERT INTO chat_messages ("orderId", "senderId", message, "createdAt")
    SELECT id, "helperId", 'Are you there? ' || n, "acceptedAt" + n * interval '1 second'
    FROM orders, generate_series(1, 10000) n WHERE id = pg_temp.uid('order303')`);
  await run.query(`
    INSERT INTO transactions ("fromUserId", "toUserId", amount, type, status, "orderId", "createdAt")
    SELECT "requesterId", "helperId", "rewardAmount", 'ESCROW_RELEASE', 'COMPLETED', id, "completedAt"
    FROM orders WHERE status = 'COMPLETED' LIMIT 60000`);
  await run.query(`
    INSERT INTO reports ("reporterId", "reportedUserId", reason, "createdAt")
    SELECT pg_temp.uid('user' || (1 + i)), pg_temp.uid('user' || (15001 + i)), 'SPAM', now() - random() * interval '365 days'
    FROM generate_series(1, 3000) i`);
  await run.query(`
    INSERT INTO user_blocks ("blockerId", "blockedId")
    SELECT pg_temp.uid('user' || (100 + i)), pg_temp.uid('user' || (16000 + i % 4000)) FROM generate_series(1, 5000) i`);
  await run.query(`UPDATE orders SET "unsentTeamMail" = 'Payment problem: refunded' || chr(10) || chr(10) || 'Order: ' || id
                   WHERE id IN (pg_temp.uid('order500'), pg_temp.uid('order50000'), pg_temp.uid('order99999'))`);
  await run.end();
  await vacuum();
}

const empty = () => h.db.query('TRUNCATE users, orders, chat_messages, transactions, reports, user_blocks CASCADE');

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn((h.get(NotificationsService) as any).expo, 'sendPushNotificationsAsync').mockImplementation(async (m: any) => {
    pushes.push(...m);
    return [];
  });
  await empty();
  await aYear();
});
afterAll(async () => {
  open.splice(0).forEach((s) => s.disconnect());
  await empty();
  await vacuum();
  await h.stop();
});

/** Every statement the app sends to the database while `work` runs. */
async function queriesOf(work: () => Promise<unknown>) {
  const seen: Array<[string, any[]]> = [];
  const db = h.db as any;
  const before = db.logger;
  const nothing = () => undefined;
  db.logger = {
    logQuery: (q: string, p: any[]) => seen.push([q, p]),
    logQueryError: nothing,
    logQuerySlow: nothing,
    logSchemaBuild: nothing,
    logMigration: nothing,
    log: nothing,
  };
  try {
    await work();
    // Pushes and mails are sent after the answer
    await new Promise((r) => setTimeout(r, 150));
  } finally {
    db.logger = before;
  }
  return seen.filter(([q]) => /^\s*(SELECT|UPDATE|DELETE|WITH)\b/i.test(q));
}

const BIG = ['users', 'orders', 'chat_messages', 'transactions'];
/** More rows than any one screen or one run of a timer needs to look at on this data. */
const TOO_MANY = 5000;

/** The places in these statements' plans that walk through much of a big table. */
async function wasteful(queries: Array<[string, any[]]>) {
  const found: string[] = [];
  const run = h.db.createQueryRunner();
  await run.connect();
  for (const [sql, params] of queries) {
    await run.startTransaction();
    const [row] = await run.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
    await run.rollbackTransaction();
    const walk = (node: any) => {
      if (BIG.includes(node['Relation Name']) && node['Node Type'] !== 'ModifyTable') {
        const loops = node['Actual Loops'];
        const thrown = ((node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0)) * loops;
        const read = thrown + node['Actual Rows'] * loops;
        if (thrown > TOO_MANY || (node['Node Type'] === 'Seq Scan' && read > TOO_MANY)) {
          found.push(`${node['Node Type']} on ${node['Relation Name']}, ${Math.round(read)} rows read: ${sql.slice(0, 160)}`);
        }
      }
      (node.Plans ?? []).forEach(walk);
    };
    walk(row['QUERY PLAN'][0].Plan);
  }
  await run.release();
  return [...new Set(found)];
}

/** Runs `work`, checks there were statements, and returns the wasteful ones. */
async function planCheck(work: () => Promise<unknown>) {
  const queries = await queriesOf(work);
  expect(queries.length).toBeGreaterThan(0);
  return wasteful(queries);
}

const call = async (method: string, path: string, as?: { id: string }, body?: unknown, status = [200, 201]) => {
  const r = await h.http(method, path, { as: as as any, body });
  expect([path, ...status]).toContain(r.status);
  return r.body;
};

/** A posted gig and its two people, straight from the year's data. */
const gigRow = async (i: number) => h.order(gig(i));
const people = async (i: number) => {
  const o = await gigRow(i);
  return { id: o.id, ann: { id: o.requesterId }, ben: { id: o.helperId }, order: o };
};

describe('Every request on a year of data', () => {
  it('signing in and account screens', async () => {
    const found = await planCheck(async () => {
      await call('POST', '/auth/login', undefined, { identifier: 'Year77@City.test', password: PASSWORD });
      await call('POST', '/auth/login', undefined, { identifier: '+15550000078', password: PASSWORD });
      await call('POST', '/auth/register', undefined, { email: `${randomUUID()}@city.test`, password: PASSWORD, name: 'New' });
      await call('POST', '/auth/forgot-password', undefined, { email: 'year79@city.test' });
      await call('POST', '/auth/reset-password', undefined, { email: 'year79@city.test', code: '00000000', newPassword: PASSWORD }, [400]);
      expect((await call('GET', '/auth/me', user(80))).email).toBe('year80@city.test');
      await call('GET', '/users/me', user(80));
      await call('PATCH', '/users/me', user(80), { name: 'Renamed', notificationRadius: 1000 });
      await call('POST', `/users/${user(81).id}/block`, user(80));
      expect((await call('GET', '/users/me/blocks', user(80))).blocks).toHaveLength(1);
      await call('DELETE', `/users/${user(81).id}/block`, user(80));
      await call('POST', '/reports', user(80), { reportedUserId: user(81).id, reason: 'SPAM' });
      await call('DELETE', '/users/me', user(19999), undefined, [200, 400]);
    });
    expect(found).toEqual([]);
  });

  it('registering a phone for push and forgetting it', async () => {
    const token = 'ExponentPushToken[year90]';
    const found = await planCheck(async () => {
      await call('POST', '/users/push-token', user(91), { expoPushToken: token });
      await call('POST', '/auth/forget-phone', undefined, { expoPushToken: token });
    });
    expect(found).toEqual([]);
  });

  it('looking for gigs, opening one, and posting one with its pushes', async () => {
    const near = `/orders/nearby?latitude=${CITY.latitude}&longitude=${CITY.longitude}&radius=2000`;
    const open = await people(101); // PENDING
    const found = await planCheck(async () => {
      const list = await call('GET', near, user(120));
      expect(list.count).toBeGreaterThan(20);
      expect(list.count).toBeLessThanOrEqual(200);
      expect(list.orders.every((o: any) => o.status === 'PENDING' && o.distance <= 2000)).toBe(true);
      await call('GET', `/orders/${open.id}`, user(120));
      // The requester of an open gig is also told who dropped out of it, if anyone
      expect((await call('GET', `/orders/${open.id}`, open.ann)).order.lastHelper).toBeNull();
      const { order } = await call('POST', '/orders', user(121), { title: 'Walk a dog', rewardAmount: 20, ...CITY });
      await call('POST', `/payments/orders/${order.id}/payment-sheet`, user(121));
      const { paymentIntentId } = await h.order(order.id);
      pushes.length = 0;
      await h.webhook('payment_intent.succeeded', { id: paymentIntentId, metadata: { orderId: order.id } });
      expect(pushes.length).toBeGreaterThan(10);
      await call('PUT', `/orders/${order.id}`, user(121), { title: 'Walk two dogs' });
    });
    expect(found).toEqual([]);
  });

  it('a gig from accepting to payment, dispute and cancellation', async () => {
    const [a, b, c, helper] = [await people(201), await people(301), await people(401), user(19000)];
    const found = await planCheck(async () => {
      await call('POST', `/orders/${a.id}/accept`, helper);
      await call('POST', `/orders/${a.id}/mark-done`, helper);
      await call('POST', `/orders/${a.id}/dispute`, a.ann);
      await call('POST', `/orders/${a.id}/complete`, a.ann);
      await call('POST', `/orders/${b.id}/accept`, helper);
      await call('POST', `/orders/${b.id}/cancel`, b.ann);
      await call('POST', `/orders/${b.id}/cancel-request/decline`, helper);
      await call('POST', `/orders/${c.id}/accept`, helper);
      await call('POST', `/orders/${c.id}/cancel`, helper);
      await call('POST', `/orders/${c.id}/cancel`, c.ann);
      expect((await call('GET', '/orders/my-orders', helper)).count).toBeGreaterThanOrEqual(2);
    });
    expect(found).toEqual([]);
  });

  it('the chat, live and as history', async () => {
    const { id, ann, ben } = await people(603); // ACCEPTED
    const found = await planCheck(async () => {
      expect((await call('GET', `/chat/${id}/messages`, ann)).messages).toHaveLength(4);
      const socket = io(`${h.url}/chat`, { auth: { token: h.token(ben) }, reconnection: false, forceNew: true });
      open.push(socket);
      await new Promise((resolve) => socket.once('connect', () => resolve(null)));
      for (const event of ['join_chat', 'typing', 'send_message', 'leave_chat']) {
        const answer = await socket.timeout(5000).emitWithAck(event, { orderId: id, isTyping: true, id: randomUUID(), message: 'Hi' });
        expect(answer).toMatchObject({ success: true });
      }
      socket.disconnect();
    });
    expect(found).toEqual([]);
  });

  it('the wallet', async () => {
    const found = await planCheck(async () => {
      await call('GET', '/wallet/balance', user(1));
      expect((await call('GET', '/wallet/transactions', user(1))).transactions).toHaveLength(50);
      expect((await call('GET', '/wallet/transactions?limit=100', user(15010))).transactions.length).toBeGreaterThan(0);
    });
    expect(found).toEqual([]);
  });

  it('news from Stripe', async () => {
    const done = await people(215); // COMPLETED
    const event = { id: `dp_${done.id}`, payment_intent: done.order.paymentIntentId };
    const found = await planCheck(async () => {
      for (const [type, object] of [
        ['charge.dispute.created', event],
        ['charge.dispute.closed', { ...event, status: 'won' }],
        ['refund.failed', event],
        ['account.updated', { id: 'acct_year_15500', payouts_enabled: true }],
      ] as const) {
        expect(await h.webhook(type, object)).toBe(200);
      }
      const r = await h.http('POST', '/payments/webhook', {
        body: { type: 'payout.failed', account: 'acct_year_15501', data: { object: { id: 'po_year', amount: 3000 } } },
      });
      expect(r.status).toBe(200);
    });
    expect((await h.order(done.id)).chargebackAt).toBeNull();
    expect(found).toEqual([]);
  });
});

describe('Every timer on a year of data', () => {
  const overdue = (column: string, extra = '') =>
    h.db
      .query(`SELECT COUNT(*)::int AS n FROM orders WHERE status = 'ACCEPTED' AND "${column}" < now() - interval '25 hours' ${extra}`)
      .then(([r]) => r.n as number);

  it('cancellations nobody answered', async () => {
    expect(await overdue('cancelRequestedAt')).toBeGreaterThanOrEqual(50);
    const found = await planCheck(() => h.orders.expireCancelRequests());
    expect(await overdue('cancelRequestedAt', 'AND "cancelDeclinedAt" IS NULL')).toBe(0);
    expect(found).toEqual([]);
  });

  it('finished work nobody answered', async () => {
    expect(await overdue('doneAt', 'AND "disputedAt" IS NULL')).toBeGreaterThanOrEqual(50);
    const found = await planCheck(() => h.orders.payUnansweredOrders());
    expect(await overdue('doneAt', 'AND "disputedAt" IS NULL')).toBe(0);
    expect(found).toEqual([]);
  });

  it('helpers owed after a bank review', async () => {
    expect(await planCheck(() => h.orders.repayOwedHelpers())).toEqual([]);
  });

  it('disputes waiting for the judge', async () => {
    const before = await overdue('disputedAt', 'AND "aiReviewedAt" IS NULL');
    const found = await planCheck(() => h.orders.settleDisputes());
    expect(await overdue('disputedAt', 'AND "aiReviewedAt" IS NULL')).toBe(before - 10);
    expect(found).toEqual([]);
  });

  // It reads every payout account, which it has to: only the result is checked
  it('payouts on the 1st, among 5,000 helpers', async () => {
    const due = [15001, 17500, 20000].map((i) => `acct_year_${i}`);
    due.forEach((account) => h.stripe.balances.set(account, 2600));
    h.stripe.balances.set('acct_year_16000', 2400); // under the minimum
    await (h.orders as any).monthlyHelperPayouts(new Date('2031-03-01T12:00:00Z'));
    const paid = h.stripe.payouts.filter((p) => p.accountId.startsWith('acct_year_') && p.amount === 2600);
    expect(paid.map((p) => p.accountId).sort()).toEqual(due);
    expect(h.stripe.payouts.map((p) => p.accountId)).not.toContain('acct_year_16000');
    await h.db.query(`DELETE FROM monthly_payouts WHERE month = '2031-03'`);
  });

  it('news for the team that could not be mailed', async () => {
    const found = await planCheck(() => h.orders.retryTeamMails());
    expect(h.teamMails('refunded')).toHaveLength(3);
    expect(found).toEqual([]);
  });
});

describe('Answers that grow with every month of use', () => {
  it('"My gigs" of someone who posts daily is not all sent at once', async () => {
    const body = await call('GET', '/orders/my-orders', user(1));
    expect(body.orders.length).toBeLessThanOrEqual(1000);
  });

  it('a very long chat is not all sent at once', async () => {
    const { id, ann } = await people(303);
    const body = await call('GET', `/chat/${id}/messages`, ann);
    expect(body.messages.length).toBeLessThanOrEqual(2000);
  });
});

describe('The newest migrations on the grown tables', () => {
  it('rewrite no big table and hold their locks only briefly', async () => {
    const run = h.db.createQueryRunner();
    await run.connect();
    const files = () =>
      run.query(`SELECT relname, relfilenode::text FROM pg_class WHERE relname IN ('users', 'orders', 'chat_messages') ORDER BY 1`);
    await run.startTransaction();
    try {
      const migrations = [new M1805(), new M1806(), new M1807(), new M1808(), new M1809()];
      for (const m of [...migrations].reverse()) await m.down(run);
      const before = await files();
      // TypeORM runs what is pending in one transaction, so the locks add up
      const started = Date.now();
      for (const m of migrations) await m.up(run);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(await files()).toEqual(before);
    } finally {
      await run.rollbackTransaction();
      await run.release();
    }
  });
});
