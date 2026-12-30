import { randomUUID } from 'crypto';
import { readdirSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import { typeOrmConfig } from '../src/config/typeorm.config';
import { OrderStatus } from '../src/orders/order.entity';
import { TransactionStatus, TransactionType } from '../src/wallet/transaction.entity';

/** Production only ever runs the migrations: is what they build what the code expects? */
const dir = join(__dirname, '../src/migrations');
const migrations = readdirSync(dir)
  .sort()
  .map((file) => Object.values(require(join(dir, file)))[0] as new () => object);
jest.setTimeout(120000);

const connection = {
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USERNAME || 'bounty_user',
  password: process.env.DB_PASSWORD || 'bounty_password',
};
const scratch: string[] = [];
const open: DataSource[] = [];

async function admin(sql: string) {
  if (!['localhost', '127.0.0.1', 'postgres'].includes(connection.host)) {
    throw new Error(`Refusing to create a scratch database on ${connection.host}`);
  }
  const client = new Client({ ...connection, database: 'postgres' });
  await client.connect();
  await client.query(sql);
  await client.end();
}

async function emptyDatabase() {
  const name = `bounty_schema_${randomUUID().slice(0, 8)}`;
  await admin(`CREATE DATABASE "${name}"`);
  scratch.push(name);
  return name;
}

/** As `migration:run` sees it, knowing the first `count` migrations. */
async function server(database: string, count = migrations.length) {
  const source = await new DataSource({
    ...(typeOrmConfig as any),
    database,
    logging: false,
    migrations: migrations.slice(0, count),
  }).initialize();
  open.push(source);
  return source;
}

/** Columns, indexes, constraints and enum values, without what the extensions bring. */
async function shape(db: DataSource) {
  const rows = async (sql: string) => (await db.query(sql)).map((r: any) => r.line as string);
  const ours = `NOT IN ('spatial_ref_sys', 'migrations')`;
  return {
    columns: await rows(`SELECT concat_ws('|', table_name, column_name, udt_name, character_maximum_length,
        numeric_precision, numeric_scale, is_nullable, column_default) AS line FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name ${ours}
        AND table_name NOT IN ('geography_columns', 'geometry_columns') ORDER BY 1`),
    indexes: await rows(`SELECT indexdef AS line FROM pg_indexes
      WHERE schemaname = 'public' AND tablename ${ours} ORDER BY 1`),
    constraints: await rows(`SELECT concat_ws('|', r.relname, c.conname, pg_get_constraintdef(c.oid)) AS line
      FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = 'public' AND r.relname ${ours} ORDER BY 1`),
    enums: await rows(`SELECT t.typname || '|' || e.enumlabel AS line
      FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid ORDER BY 1`),
  };
}

const recorded = async (db: DataSource) =>
  (await db.query('SELECT name FROM migrations ORDER BY name')).map((r: any) => r.name);

let db: DataSource;
let latest: Awaited<ReturnType<typeof shape>>;
let database: string;

beforeAll(async () => {
  database = await emptyDatabase();
  db = await server(database);
  await db.runMigrations();
  latest = await shape(db);
});
afterAll(async () => {
  for (const source of open) if (source.isInitialized) await source.destroy();
  for (const name of scratch) await admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
});

describe('The database the migrations build', () => {
  it('comes from every migration, and running them again changes nothing', async () => {
    expect(await recorded(db)).toHaveLength(migrations.length);
    expect(await (await server(database)).runMigrations()).toEqual([]);
    expect(await shape(db)).toEqual(latest);
  });

  it('has every table and column of the entities, with their type, nullability and default', async () => {
    const changes = (await db.driver.createSchemaBuilder().log()).upQueries.map((q) => q.query);
    // Indexes and foreign keys are made by hand in the migrations; they are checked below
    const about = changes.filter((q) => !/^DROP INDEX|(DROP|ADD) CONSTRAINT|^CREATE TYPE/.test(q));
    const columns = about.map((q) => q.replace(/^ALTER TABLE "(\w+)" .*?(?:COLUMN|ADD) "(\w+)".*$/, '$1.$2'));
    // Differences that do no harm on a migrated database: free text where the code has an
    // enum, uuid where it says string, and a radius that always has its default
    const harmless = [
      'transactions.type', 'transactions.status', 'reports.reportedUserId',
      'reports.orderId', 'reports.messageId', 'users.notificationRadius',
    ];
    expect([...new Set(columns)].filter((c) => !harmless.includes(c))).toEqual([]);
  });

  it('accepts every status and type the code can write', async () => {
    const labels = latest.enums.filter((e) => e.startsWith('orders_status_enum|')).map((e) => e.split('|')[1]);
    expect(labels.sort()).toEqual(Object.values(OrderStatus).sort());
    for (const type of Object.values(TransactionType)) {
      for (const status of Object.values(TransactionStatus)) {
        await db.query('INSERT INTO transactions (amount, type, status) VALUES (1, $1, $2)', [type, status]);
      }
    }
  });

  it('lets each frequent lookup use an index', async () => {
    const point = (lon: string, lat: string) => `ST_MakePoint(${lon}, ${lat})::geography`;
    const lookups: Array<[string, string]> = [
      ['IDX_orders_geog', `SELECT 1 FROM orders WHERE ST_DWithin(${point('longitude', 'latitude')}, ${point('-73.9', '40.8')}, 1000)`],
      ['IDX_users_geog', `SELECT 1 FROM users WHERE ST_DWithin(${point('"lastLongitude"', '"lastLatitude"')}, ${point('-73.9', '40.8')}, 5000)`],
      ['IDX_users_lower_email', `SELECT 1 FROM users WHERE LOWER(email) = 'a@b.c'`],
      ['IDX_orders_requesterId', `SELECT 1 FROM orders WHERE "requesterId" = '${randomUUID()}'`],
      ['IDX_orders_helperId', `SELECT 1 FROM orders WHERE "helperId" = '${randomUUID()}'`],
      ['IDX_orders_payment_intent', `SELECT 1 FROM orders WHERE "paymentIntentId" = 'pi_1'`],
      ['IDX_chat_messages_order_created', `SELECT 1 FROM chat_messages WHERE "orderId" = '${randomUUID()}'`],
      ['IDX_users_expo_push_token', `SELECT 1 FROM users WHERE "expoPushToken" = 'x'`],
    ];
    const runner = db.createQueryRunner();
    await runner.query('SET enable_seqscan = off');
    for (const [index, sql] of lookups) {
      expect(JSON.stringify(await runner.query(`EXPLAIN (FORMAT JSON) ${sql}`))).toContain(index);
    }
    await runner.query('RESET enable_seqscan');
    await runner.release();
  });

  it('keeps one account per address, number, payout account and payment', async () => {
    const unique = latest.indexes.filter((i) => i.startsWith('CREATE UNIQUE')).join('\n');
    for (const column of ['(email)', '(phone)', '("stripeAccountId")', '("paymentIntentId")']) {
      expect(unique).toContain(column);
    }
  });

  it('refuses to delete people or gigs that money or reports point at', async () => {
    const keys: Array<{ key: string; rule: string }> = await db.query(`
      SELECT c.conrelid::regclass || '.' || a.attname AS key, c.confdeltype AS rule FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1] WHERE c.contype = 'f' ORDER BY 1`);
    // a: refused, c: goes along
    expect(Object.fromEntries(keys.map((k) => [k.key, k.rule]))).toEqual({
      'agent_keys.userId': 'c',
      'chat_messages.orderId': 'c',
      'chat_messages.senderId': 'a',
      'orders.helperId': 'a',
      'orders.requesterId': 'a',
      'reports.reporterId': 'a',
      'transactions.fromUserId': 'a',
      'transactions.orderId': 'a',
      'transactions.toUserId': 'a',
      'user_blocks.blockedId': 'c',
      'user_blocks.blockerId': 'c',
    });
  });
});

describe('Deploying', () => {
  it('each migration can be undone and run again, and never breaks what the version before writes', async () => {
    const name = await emptyDatabase();
    let before: Awaited<ReturnType<typeof shape>> | undefined;
    for (let i = 1; i <= migrations.length; i++) {
      const step = await server(name, i);
      const at = migrations[i - 1].name;
      expect([at, (await step.runMigrations()).length]).toEqual([at, 1]);
      const after = await shape(step);
      if (before) {
        const table = (line: string) => line.split('|')[0];
        const column = (line: string) => line.split('|').slice(0, 2).join('|');
        const old = new Map(before.columns.map((line) => [column(line), line]));
        const tables = new Set(before.columns.map(table));
        // The old server keeps inserting: a new column must be optional or have a default
        const demanding = after.columns.filter((line) => {
          const parts = line.split('|');
          return !old.has(column(line)) && tables.has(table(line)) && parts.at(-1) === 'NO';
        });
        expect([at, demanding]).toEqual([at, []]);
        // And keeps reading: no column goes away
        const now = new Set(after.columns.map(column));
        expect([at, [...old.keys()].filter((key) => !now.has(key))]).toEqual([at, []]);
      }
      await step.undoLastMigration();
      // The first one leaves no tables behind
      expect([at, (await shape(step)).columns]).toEqual([at, before?.columns ?? []]);
      await step.runMigrations();
      expect([at, await shape(step)]).toEqual([at, after]);
      before = after;
      await step.destroy();
    }
    expect(before).toEqual(latest);
  });

  it('all migrations can be undone, last first, and run again', async () => {
    const source = await server(await emptyDatabase());
    await source.runMigrations();
    for (let i = 0; i < migrations.length; i++) await source.undoLastMigration();
    expect((await shape(source)).columns).toEqual([]);
    await source.runMigrations();
    expect(await shape(source)).toEqual(latest);
  });

  /** Nothing stops two deploys from overlapping, so two `migration:run` can too. */
  it.each([
    ['an empty database', 0],
    ['a database with a few migrations to go', migrations.length - 4],
  ])('two runs at once on %s leave it right', async (_, done) => {
    const name = await emptyDatabase();
    if (done) await (await server(name, done)).runMigrations();
    const [one, two] = [await server(name), await server(name)];
    const runs = await Promise.allSettled([one.runMigrations(), two.runMigrations()]);
    expect(runs.map((r) => r.status)).toContain('fulfilled');
    await one.runMigrations();
    expect(await shape(one)).toEqual(latest);
    expect(await recorded(one)).toEqual(await recorded(db));
  });
});
