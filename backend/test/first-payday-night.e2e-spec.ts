import { User } from '../src/users/user.entity';
import { Harness, stripeError } from './harness';
import { secondServer } from './two-servers';

/** The night of the very first payday: nothing in monthly_payouts, and things going wrong around midnight. */
let a: Harness;
let b: Harness;
let ann: User;
jest.setTimeout(60000);

const sweep = (server: Harness, at: string): Promise<void> => (server.orders as any).monthlyHelperPayouts(new Date(at));
const months = async () =>
  (await a.db.query(`SELECT month FROM monthly_payouts ORDER BY month`)).map((r: { month: string }) => r.month);
const paidTo = (who: User) => a.stripe.payouts.filter((p) => p.accountId === who.stripeAccountId).map((p) => p.amount);
/** A helper who has earned $34.00 */
const earner = async (name: string) => {
  const who = await a.user(name);
  await a.completedOrder(ann, who, 40);
  return who;
};

beforeAll(async () => {
  a = await Harness.start();
  b = await secondServer(a);
  // Stripe refuses more than the account holds
  const real = a.stripe.createPayout;
  jest.spyOn(a.stripe, 'createPayout').mockImplementation(async (account, cents, key) => {
    if (cents > (a.stripe.balances.get(account) ?? 0)) throw stripeError('StripeInvalidRequestError', 'Insufficient funds');
    return real.call(a.stripe, account, cents, key);
  });
  ann = await a.user('Ann');
});
afterAll(async () => {
  await a.db.query('DELETE FROM monthly_payouts');
  await b.stop();
  await a.stop();
});
beforeEach(async () => {
  await a.db.query('DELETE FROM monthly_payouts');
  await a.db.query(`DELETE FROM team_notices WHERE key LIKE 'payouts %'`);
  // Whoever the earlier tests left with money
  a.stripe.balances.clear();
  for (const server of [a, b]) Object.assign(server.orders, { payoutsDoneFor: null });
});

describe('The first payday', () => {
  it('no row for December: it is caught up before midnight, and January pays what came after', async () => {
    const who = await earner('Eve');
    await sweep(a, '2026-12-31T23:50:00Z');
    await a.completedOrder(ann, who, 40);
    await sweep(a, '2027-01-01T00:00:00Z');
    await sweep(a, '2027-01-01T01:00:00Z');
    expect(paidTo(who)).toEqual([3400, 3400]);
    expect(await months()).toEqual(['2026-12', '2027-01']);
  });

  for (const december of [true, false]) {
    it(`server clocks a second apart over midnight, ${december ? 'with' : 'without'} December’s row: paid once`, async () => {
      const who = await earner('Sky');
      if (december) await a.db.query(`INSERT INTO monthly_payouts (month) VALUES ('2026-12')`);
      await Promise.all([sweep(a, '2027-01-01T00:00:00Z'), sweep(b, '2026-12-31T23:59:59Z')]);
      await sweep(b, '2027-01-01T00:10:00Z');
      expect(paidTo(who)).toEqual([3400]);
      expect(await months()).toContain('2027-01');
    });
  }

  it('the database fails as the month is written down: nobody is paid twice', async () => {
    const who = await earner('Dot');
    const repo = a.db.getRepository('monthly_payouts');
    const upsert = jest.spyOn(repo.constructor.prototype, 'upsert').mockRejectedValueOnce(new Error('connection lost'));
    await expect(sweep(a, '2027-01-01T00:00:00Z')).rejects.toThrow('connection lost');
    expect(await months()).toEqual([]);
    await sweep(a, '2027-01-01T00:10:00Z');
    upsert.mockRestore();
    expect(paidTo(who)).toEqual([3400]);
    expect(await months()).toEqual(['2027-01']);
  });

  it('Stripe’s rate limit on one helper: the others are paid, and that one ten minutes later', async () => {
    const [first, limited, last] = [await earner('Al'), await earner('Bo'), await earner('Cy')];
    const real = a.stripe.getAvailableBalanceCents;
    let once = true;
    const balance = jest.spyOn(a.stripe, 'getAvailableBalanceCents').mockImplementation(async (id) => {
      if (id === limited.stripeAccountId && once) {
        once = false;
        throw stripeError('StripeRateLimitError', 'Too many requests');
      }
      return real.call(a.stripe, id);
    });
    await sweep(a, '2027-01-01T00:00:00Z');
    expect([first, limited, last].map(paidTo)).toEqual([[3400], [], [3400]]);
    expect(await months()).toEqual([]);
    await sweep(a, '2027-01-01T00:10:00Z');
    balance.mockRestore();
    expect([first, limited, last].map(paidTo)).toEqual([[3400], [3400], [3400]]);
    expect(await months()).toEqual(['2027-01']);
  });

  it('a demo gig is never paid out or counted', async () => {
    const tester = async (n: number) => {
      const email = `team+tester${n}@pin-gig.com`;
      await a.db.query('DELETE FROM users WHERE email = $1', [email]);
      return a.user('Tester', true, { email });
    };
    const boss = await tester(1);
    const worker = await tester(2);
    const { id } = await a.orders.createOrder(boss.id, { title: 'Carry boxes', rewardAmount: 40, latitude: 40.8, longitude: -73.9 });
    await a.orders.acceptOrder(id, worker.id);
    await a.orders.completeOrder(id, boss.id);
    const order = await a.order(id);
    await sweep(a, '2027-01-01T00:00:00Z');
    expect([order.isDemo, order.stripeTransferId ?? null, paidTo(worker)]).toEqual([true, null, []]);
  });
});
