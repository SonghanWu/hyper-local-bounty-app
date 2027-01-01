import { E2E_DATABASE } from './env';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { readdirSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/** A database filled by older versions, brought up to date by the real migrations. */
const SCRATCH = `${E2E_DATABASE}_oldrows`;
const PASSWORD = 'Sunny123day';
const dir = join(__dirname, '../src/migrations');
const migrations = readdirSync(dir)
  .sort()
  .map((file) => Object.values(require(join(dir, file)))[0] as new () => object);
const stamp = (m: new () => object) => Number(m.name.slice(-13));

const connection = {
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USERNAME || 'bounty_user',
  password: process.env.DB_PASSWORD || 'bounty_password',
};

async function admin(sql: string) {
  if (!['localhost', '127.0.0.1', 'postgres'].includes(connection.host)) {
    throw new Error(`Refusing to create a scratch database on ${connection.host}`);
  }
  const client = new Client({ ...connection, database: 'postgres' });
  await client.connect();
  await client.query(sql);
  await client.end();
}

/** The scratch database, knowing only the migrations up to `last`. */
async function schemaAt(last = Infinity) {
  const source = await new DataSource({
    type: 'postgres',
    host: connection.host,
    port: connection.port,
    username: connection.user,
    password: connection.password,
    database: SCRATCH,
    migrations: migrations.filter((m) => stamp(m) <= last),
  }).initialize();
  await source.runMigrations();
  return source;
}

/** Plain SQL, since today’s entities have columns the old tables don’t. */
async function insert(db: DataSource, table: string, row: Record<string, unknown>): Promise<string> {
  const id = randomUUID();
  const all = table === 'user_blocks' ? row : { id, ...row };
  const names = Object.keys(all).map((k) => `"${k}"`);
  const marks = names.map((_, i) => `$${i + 1}`);
  await db.query(`INSERT INTO "${table}" (${names}) VALUES (${marks})`, Object.values(all));
  return id;
}

let h: Harness;
const people: Record<string, string> = {};
const gigs: Record<string, string> = {};
let chatTimes: string[];

const emails = {
  ann: 'Ann.Old@Test.com',
  ben: 'ben@test.com',
  cat: 'cat@test.com',
  rev: 'team+appreview@pin-gig.com',
  rev2: 'team+appreview2@pin-gig.com',
  // Two sign-ups for one address, from before addresses were saved in small letters
  dee: 'Dee@Test.com',
  dee2: 'dee@test.com',
};

async function fill() {
  const hash = await bcrypt.hash(PASSWORD, 4);
  const otherHash = await bcrypt.hash('Rainy456day', 4);
  // Stage 1: the first schema with chat
  let db = await schemaAt(1737300000000);
  const person = async (key: string, extra: Record<string, unknown> = {}) => {
    people[key] = await insert(db, 'users', {
      email: emails[key],
      password: key === 'dee2' ? otherHash : hash,
      name: key[0].toUpperCase() + key.slice(1),
      createdAt: `2026-01-0${Object.keys(people).length + 1}`,
      ...extra,
    });
  };
  await person('ann', { phone: '(212) 555-0100', balance: 80 });
  await person('ben', { phone: '+1 212.555.0199', expoPushToken: 'ExponentPushToken[old-ben]', notificationRadius: 500 });
  // The same number as Ann's, typed differently
  await person('cat', { phone: '212-555-0100' });
  await person('rev');
  await person('rev2');
  await person('dee');
  await person('dee2');

  const gig = async (key: string, row: Record<string, unknown>) => {
    gigs[key] = await insert(db, 'orders', {
      title: key,
      description: null,
      rewardAmount: 20,
      latitude: 40,
      longitude: -75,
      requesterId: people.ann,
      createdAt: '2026-02-01T10:00:00Z',
      ...row,
    });
  };
  const taken = { helperId: people.ben, acceptedAt: '2026-02-02T10:00:00Z' };
  await gig('pending', {});
  await gig('accepted', { ...taken, status: 'ACCEPTED' });
  await gig('completed', { ...taken, status: 'COMPLETED', completedAt: '2026-02-03T10:00:00Z' });
  await gig('cancelled', { status: 'CANCELLED', description: 'No longer needed' });

  chatTimes = [];
  for (let i = 0; i < 6; i++) {
    chatTimes.push(`2026-02-02T11:00:0${i}.000Z`);
    await insert(db, 'chat_messages', {
      orderId: gigs.accepted,
      senderId: i % 2 ? people.ben : people.ann,
      message: `old message ${i} 👋`,
      createdAt: `2026-02-02 11:00:0${i}`,
    });
  }
  await db.destroy();

  // Stage 2: reports and blocks exist, escrow too
  db = await schemaAt(1791000000000);
  await insert(db, 'user_blocks', { blockerId: people.cat, blockedId: people.ann });
  await insert(db, 'reports', { reporterId: people.ben, orderId: gigs.completed, reason: 'OTHER' });
  await gig('escrowed', { ...taken, status: 'ACCEPTED', escrowedAmount: 20 });
  await db.destroy();

  // Stage 3: a demo gig from before demo gigs had a group
  db = await schemaAt(1800000000000);
  await gig('demo', { requesterId: people.rev, isDemo: true });
  await db.destroy();
}

const counts = async (db: DataSource) =>
  Object.fromEntries(
    await Promise.all(
      ['users', 'orders', 'chat_messages', 'reports', 'user_blocks'].map(async (t) => [
        t,
        (await db.query(`SELECT count(*)::int AS n FROM ${t}`))[0].n,
      ]),
    ),
  );
const ALL_ROWS = { users: 7, orders: 6, chat_messages: 6, reports: 1, user_blocks: 1 };

const as = (key: string) => ({ id: people[key] });
const get = (path: string, key: string) => h.http('GET', path, { as: as(key) });
const login = (identifier: string, password = PASSWORD) => h.http('POST', '/auth/login', { body: { identifier, password } });
const nearby = async (key: string) =>
  (await get('/orders/nearby?latitude=40&longitude=-75&radius=1000', key)).body.orders.map((o) => o.title);

beforeAll(async () => {
  await admin(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`);
  await admin(`CREATE DATABASE "${SCRATCH}"`);
  await fill();
  await (await schemaAt()).destroy();
  process.env.DB_DATABASE = SCRATCH;
  h = await Harness.start();
});
afterAll(async () => {
  await h?.stop();
  await admin(`DROP DATABASE IF EXISTS "${SCRATCH}" WITH (FORCE)`);
});

it('keeps every old row, loads it for each person, and hides what was hidden', async () => {
  expect(await counts(h.db)).toEqual(ALL_ROWS);
  for (const key of Object.keys(people)) {
    for (const path of ['/users/me', '/orders/my-orders', '/wallet/balance', '/wallet/transactions', '/users/me/blocks', '/payments/connect/status']) {
      expect([key, path, (await get(path, key)).status]).toEqual([key, path, 200]);
    }
  }
  const mine = (await get('/orders/my-orders', 'ann')).body.orders;
  expect(mine.map((o) => o.title).sort()).toEqual(['accepted', 'cancelled', 'completed', 'escrowed', 'pending']);
  for (const o of mine) expect((await get(`/orders/${o.id}`, 'ann')).status).toBe(200);
  for (const key of ['ann', 'ben']) {
    const { messages } = (await get(`/chat/${gigs.accepted}/messages`, key)).body;
    expect(messages.map((m) => m.message)).toEqual(chatTimes.map((_, i) => `old message ${i} 👋`));
  }
  expect((await get('/users/me', 'ann')).body.user).toMatchObject({ emailVerified: true, notificationRadius: 2000 });
  expect((await get('/users/me', 'ben')).body.user).toMatchObject({ notificationRadius: 500, expoPushToken: 'ExponentPushToken[old-ben]' });
  // Old blocks and old demo gigs still hide what they should
  // No card is behind its reward, so nobody is offered work for it
  expect(await nearby('ben')).toEqual([]);
  expect(await nearby('cat')).toEqual([]);
  expect(await nearby('rev2')).toEqual(['demo']);
});

it('an old open or cancelled gig without a card payment is not taken or opened again', async () => {
  const taken = await h.http('POST', `/orders/${gigs.pending}/accept`, { as: as('ben') });
  expect([taken.status, taken.body.message]).toEqual([400, 'This gig has not been paid yet']);
  const opened = await h.http('PATCH', `/orders/${gigs.cancelled}`, { as: as('ann'), body: { title: 'Again' } });
  expect([opened.status, opened.body.message]).toEqual([400, 'A cancelled gig cannot be opened again. Post a new gig instead.']);
});

it('old accepted gigs can still be finished and pay the helper', async () => {
  for (const key of ['accepted', 'escrowed']) {
    const r = await h.http('POST', `/orders/${gigs[key]}/complete`, { as: as('ann') });
    expect([key, r.status]).toEqual([key, 201]);
  }
  // Virtual credits keep their 10% fee. The gig without escrow is paid from Ann’s balance.
  expect((await get('/wallet/balance', 'ben')).body.balance).toBe(136);
  expect((await get('/wallet/balance', 'ann')).body.balance).toBe(60);
});

it('old phone numbers and capital letters still log in', async () => {
  for (const [identifier, key] of [
    ['(212) 555-0100', 'ann'],
    ['+1 212.555.0199', 'ben'],
    ['+12125550199', 'ben'],
    ['212-555-0100', 'cat'],
    ['ann.old@test.com', 'ann'],
    ['Ann.Old@Test.com', 'ann'],
  ]) {
    const r = await login(identifier);
    expect([identifier, r.body.user?.id]).toEqual([identifier, people[key]]);
  }
  const again = await h.http('POST', '/auth/register', { body: { email: 'ann.old@test.com', password: PASSWORD, name: 'Ann' } });
  expect(again.status).toBe(409);
});

it('an old account whose address has a twin in small letters can still log in', async () => {
  expect((await login('dee@test.com', 'Rainy456day')).body.user?.id).toBe(people.dee2);
  // Typed exactly as they signed up, with their own password
  expect((await login('Dee@Test.com')).body.user?.id).toBe(people.dee);
});

it('two people whose phone field holds no usable number can both sign up', async () => {
  const signUp = (phone: string) =>
    h.http('POST', '/auth/register', {
      body: { email: `${randomUUID()}@test.com`, password: PASSWORD, name: 'Eve', phone },
    });
  // Numbers typed on an Arabic keyboard
  expect((await signUp('+٩٦٦ ٥٠١ ١١١')).status).toBe(201);
  expect((await signUp('+٩٦٦ ٥٠٢ ٢٢٢')).status).toBe(201);
});

it('the newest migrations can be undone and run again without losing rows', async () => {
  const before = await counts(h.db);
  const phones = () => h.db.getRepository(User).find({ select: { id: true, phone: true }, order: { id: 'ASC' } });
  const oldPhones = await phones();
  const full = await schemaAt();
  // Back to the last schema without demo gigs
  for (let left = migrations.filter((m) => stamp(m) > 1799000000000).length; left > 0; left--) {
    await full.undoLastMigration();
  }
  await full.runMigrations();
  await full.destroy();
  expect(await counts(h.db)).toEqual(before);
  expect(await phones()).toEqual(oldPhones);
  expect((await get('/orders/my-orders', 'ann')).body.count).toBe(5);
  expect((await get(`/chat/${gigs.accepted}/messages`, 'ann')).body.messages).toHaveLength(6);
});
