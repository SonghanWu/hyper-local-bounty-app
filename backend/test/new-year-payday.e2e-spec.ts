import { User } from '../src/users/user.entity';
import { Harness } from './harness';
import { secondServer } from './two-servers';

/** A payday over New Year: a quiet one, and one that two servers share during a deploy. */
let a: Harness;
let b: Harness;
jest.setTimeout(60000);

const sweep = (server: Harness, at: string): Promise<void> => (server.orders as any).monthlyHelperPayouts(new Date(at));
const clean = () =>
  Promise.all([
    a.db.query(`DELETE FROM monthly_payouts WHERE month IN ('2043-12', '2044-01')`),
    a.db.query(`DELETE FROM team_notices WHERE key LIKE '%2044-01%'`),
  ]);
const done = async () =>
  (await a.db.query(`SELECT month FROM monthly_payouts WHERE month = '2044-01'`)).length === 1;
const paidTo = (who: User) => a.stripe.payouts.filter((p) => p.accountId === who.stripeAccountId).map((p) => p.amount);

beforeAll(async () => {
  a = await Harness.start();
  b = await secondServer(a);
  await clean();
});
afterAll(async () => {
  await clean();
  await b.stop();
  await a.stop();
});
beforeEach(async () => {
  await clean();
  for (const server of [a, b]) Object.assign(server.orders, { payoutsDoneFor: null });
});

describe('The payday at New Year', () => {
  it('with nothing due: no mail to anyone, and the month is done', async () => {
    const unfinished = await a.user('Uma', false, { stripeAccountId: `acct_unfinished_${Date.now()}` });
    const empty = await a.user('Zoe');
    const suspended = await a.user('Sid', true, { suspendedAt: new Date() });
    const deleted = await a.user('Del');
    expect((await a.http('DELETE', '/users/me', { as: deleted })).status).toBe(200);
    const mine = [unfinished, empty, suspended, deleted];
    const before = a.mails.length;
    // December's was made on its 1st; this sweep begins a second before the year ends
    await a.db.query(`INSERT INTO monthly_payouts (month) VALUES ('2043-12')`);
    await sweep(a, '2043-12-31T23:59:59Z');
    await sweep(a, '2044-01-01T00:00:00Z');
    const news = a.mails.slice(before).filter((m) => m.subject.includes('payout') || mine.some((u) => u.email === m.to));
    expect(news).toEqual([]);
    expect(mine.flatMap(paidTo)).toEqual([]);
    expect(await done()).toBe(true);
  });

  it('the old server’s payout is still on its way, and then fails as it stops: the new one makes it', async () => {
    const ann = await a.user('Ann');
    const who = await a.user('Kai');
    await a.completedOrder(ann, who, 40);

    const real = a.stripe.createPayout;
    let reached: () => void;
    let fail: () => void;
    const isThere = new Promise<void>((r) => (reached = r));
    // The first request hangs; the next gets what Stripe says while one with the same key is in progress
    let calls = 0;
    const create = jest.spyOn(a.stripe, 'createPayout').mockImplementation(async (account, cents, key) => {
      const call = account === who.stripeAccountId ? ++calls : 0;
      if (call === 2) throw Object.assign(new Error('in progress'), { code: 'idempotency_key_in_use' });
      if (call !== 1) return real.call(a.stripe, account, cents, key);
      reached();
      await new Promise<void>((r) => (fail = r));
      throw new Error('connection reset');
    });

    const old = sweep(a, '2044-01-01T00:00:00Z');
    await isThere;
    await sweep(b, '2044-01-01T00:00:01Z');
    // SIGTERM, and the time to start payouts is over
    (a.orders as any).noPayoutsFrom = Date.now();
    fail!();
    await old;
    expect(await done()).toBe(false);

    await sweep(b, '2044-01-01T00:10:00Z');
    create.mockRestore();
    expect(paidTo(who)).toEqual([3400]);
    expect(await done()).toBe(true);
  });
});

// Payday is 00:00 UTC, the evening before in New York: "the 1st of next month" read as tomorrow
describe('Mails about the next payday name its day', () => {
  const mailTo = (who: User) => a.mails.filter((m) => m.to === who.email).pop()!.text;
  const helper = () => a.user('Nia', true, { stripeAccountId: `acct_ny_${Date.now()}_${Math.random()}` });

  it('payouts paused at the January payday: February 1', async () => {
    const who = await helper();
    await (a.orders as any).tellOfPayoutsOff(who, 4000, '2044-01', false);
    expect(mailTo(who)).toContain('we try again on February 1.');
  });

  it('someone suspended, who cannot open the app, is told whom to write to', async () => {
    const who = await helper();
    await a.db.query('UPDATE users SET "suspendedAt" = now() WHERE id = $1', [who.id]);
    await (a.orders as any).tellOfPayoutsOff(who, 4000, '2044-01', false);
    expect(mailTo(who)).toContain('Write to team@pin-gig.com instead.');
  });

  it.each([
    ['2043-12-31T23:59:00Z', 'January 1'],
    ['2044-01-01T00:00:00Z', 'February 1'],
  ])('a payout returned at %s: %s', async (now, day) => {
    const who = await helper();
    // Only the date is faked: the database and mail need their timers
    jest.useFakeTimers({
      now: new Date(now),
      doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask', 'hrtime', 'performance'],
    });
    try {
      await (a.orders as any).handlePayoutReturned(who.stripeAccountId, { id: `po_${who.id}`, amount: 4000 });
    } finally {
      jest.useRealTimers();
    }
    expect(mailTo(who)).toContain(`we pay it out again on ${day}.`);
  });
});
