import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/** One very busy person: 3,000 finished gigs, 5,000 messages in one of them, 2,000 wallet rows. */
let h: Harness;
let me: User;
let other: User;
let newest: string;
jest.setTimeout(60000);

beforeAll(async () => {
  h = await Harness.start();
  me = await h.user('Busy');
  other = await h.user('Other');
  // n = 1 is the oldest. I posted the even ones and helped with the odd ones; every tenth was cancelled
  await h.db.query(
    `INSERT INTO orders (title, "rewardAmount", status, "paymentStatus", latitude, longitude, "requesterId", "helperId",
                         "acceptedAt", "completedAt", "createdAt", "updatedAt")
     SELECT 'Heavy ' || n, 20, (CASE WHEN n % 10 = 0 THEN 'CANCELLED' ELSE 'COMPLETED' END)::orders_status_enum,
            CASE WHEN n % 10 = 0 THEN 'REFUNDED' ELSE 'PAID_OUT' END, 40.8, -73.9,
            CASE WHEN n % 2 = 0 THEN $1::uuid ELSE $2::uuid END, CASE WHEN n % 2 = 0 THEN $2::uuid ELSE $1::uuid END,
            at, CASE WHEN n % 10 <> 0 THEN at END, at, at
     FROM (SELECT n, now() AT TIME ZONE 'UTC' - (3001 - n) * interval '1 hour' AS at FROM generate_series(1, 3000) n) g`,
    [me.id, other.id],
  );
  [{ id: newest }] = await h.db.query(`SELECT id FROM orders WHERE title = 'Heavy 2999' AND "helperId" = $1`, [me.id]);
  await h.db.query(
    `INSERT INTO chat_messages ("orderId", "senderId", message, "createdAt")
     SELECT $1, CASE WHEN n % 2 = 0 THEN $2::uuid ELSE $3::uuid END, 'Message ' || n,
            (SELECT "acceptedAt" FROM orders WHERE id = $1) + n * interval '10 milliseconds'
     FROM generate_series(1, 5000) n`,
    [newest, me.id, other.id],
  );
  await h.db.query(
    `INSERT INTO transactions ("toUserId", amount, type, status, description, "createdAt")
     SELECT $1, 1, 'TRANSFER', 'COMPLETED', 'Row ' || n, now() - (2001 - n) * interval '1 minute'
     FROM generate_series(1, 2000) n`,
    [me.id],
  );
  await h.db.query('ANALYZE');
});
afterAll(() => h.stop());

async function timed(method: string, path: string) {
  const start = Date.now();
  const r = await h.http(method, path, { as: me });
  const ms = Date.now() - start;
  process.stdout.write(`${method} ${path.replace(/[0-9a-f-]{36}/, ':id')}: ${ms} ms, ${JSON.stringify(r.body).length} bytes\n`);
  expect(r.status).toBe(200);
  expect(ms).toBeLessThan(1000);
  return r.body;
}

it('lists the newest 800 finished gigs', async () => {
  const { orders } = await timed('GET', '/orders/my-orders');
  expect(orders).toHaveLength(800);
  expect(orders[0].title).toBe('Heavy 3000');
  expect(orders[799].title).toBe('Heavy 2201');
});

it('shows the newest 2,000 messages', async () => {
  const { messages } = await timed('GET', `/chat/${newest}/messages`);
  expect(messages).toHaveLength(2000);
  expect(messages[0].message).toBe('Message 3001');
  expect(messages[1999].message).toBe('Message 5000');
});

it('shows the newest wallet rows', async () => {
  const { transactions } = await timed('GET', '/wallet/transactions');
  expect(transactions).toHaveLength(50);
  expect(transactions[0].description).toBe('Row 2000');
  await timed('GET', '/wallet/balance');
});

it('counts stamps over all gigs, not only those listed', async () => {
  const { stamps } = await timed('GET', '/users/me/stamps');
  // Only one other person here, so 'new-faces' stays at 1
  for (const stamp of stamps.filter((s: any) => s.need > 1 && s.id !== 'new-faces')) {
    expect([stamp.id, stamp.have, !!stamp.earnedAt]).toEqual([stamp.id, stamp.need, true]);
  }
});

it('answers the payout status and the profile quickly', async () => {
  await timed('GET', '/payments/connect/status');
  await timed('GET', '/auth/me');
});

it('deletes the account', async () => {
  await timed('DELETE', '/users/me');
  const [row] = await h.db.query(`SELECT email, name FROM users WHERE id = $1`, [me.id]);
  expect(row).toEqual({ email: null, name: 'Deleted user' });
});
