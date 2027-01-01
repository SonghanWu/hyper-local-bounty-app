import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/** December's earnings over New Year, a late January, and the short and odd months after it. */
let a: Harness;
jest.setTimeout(60000);

// Years no other spec uses
const clean = () =>
  Promise.all([
    a.db.query(`DELETE FROM monthly_payouts WHERE month LIKE '2057-%' OR month LIKE '2058-%'`),
    a.db.query(`DELETE FROM team_notices WHERE key LIKE '%2057-%' OR key LIKE '%2058-%'`),
  ]);
const sweep = (at: string): Promise<void> => (a.orders as any).monthlyHelperPayouts(new Date(at));
const paid = (who: User) => a.stripe.payouts.filter((p) => p.accountId === who.stripeAccountId);
const amounts = (who: User) => paid(who).map((p) => p.amount);

beforeAll(async () => {
  a = await Harness.start();
  await clean();
});
afterAll(async () => {
  await clean();
  await a.stop();
});

it('down on 1 and 2 January: paid late once; under $25 is carried over; then February and March', async () => {
  const ann = await a.user('Ann');
  const due = await a.user('Kai');
  const small = await a.user('Lou');
  await sweep('2057-12-01T00:00:00Z');
  await a.completedOrder(ann, due, 40);
  await a.completedOrder(ann, small, 29); // $24.65

  await sweep('2057-12-31T23:59:59Z');
  expect(amounts(due)).toEqual([]);

  await sweep('2058-01-03T09:00:00Z');
  await sweep('2058-01-03T09:10:00Z');
  Object.assign(a.orders, { payoutsDoneFor: null }); // a restart
  await sweep('2058-01-04T09:00:00Z');
  expect(amounts(due)).toEqual([3400]);
  expect(amounts(small)).toEqual([]);

  await a.completedOrder(ann, due, 40);
  await a.completedOrder(ann, small, 10);
  await sweep('2058-01-31T23:59:59Z');
  expect(amounts(due)).toEqual([3400]);

  await sweep('2058-02-01T00:00:00Z');
  await a.completedOrder(ann, due, 40);
  await sweep('2058-02-28T23:59:59Z');
  await sweep('2058-03-01T00:00:00Z');
  expect(amounts(due)).toEqual([3400, 3400, 3400]);
  expect(amounts(small)).toEqual([3315]);
});

it('refused on 1 January: made the next day, once, and the mail says the amount', async () => {
  const ann = await a.user('Ann');
  const who = await a.user('Mia');
  await a.completedOrder(ann, who, 40);
  const real = a.stripe.createPayout;
  const refuse = jest.spyOn(a.stripe, 'createPayout').mockImplementation(async (account, cents, key) => {
    if (account === who.stripeAccountId) throw new Error('bank is closed today');
    return real.call(a.stripe, account, cents, key);
  });
  await clean();
  Object.assign(a.orders, { payoutsDoneFor: null });
  await sweep('2058-01-01T00:00:00Z');
  expect(amounts(who)).toEqual([]);
  refuse.mockRestore();
  await sweep('2058-01-02T00:00:00Z');
  await sweep('2058-01-02T00:10:00Z');
  expect(amounts(who)).toEqual([3400]);
  // The mail is not waited for by the payday
  await new Promise((r) => setTimeout(r, 500));
  const mails = a.mails.filter((m) => m.to === who.email && m.subject === 'Your PinGig payout is on its way');
  expect(mails.map((m) => m.text.includes('$34.00'))).toEqual([true]);
});

// America/New_York changes its clocks on these days, and 2028 has a 29 February
it.each([
  ['2027-03-14T06:59:00Z', 'April 1'],
  ['2027-11-07T05:30:00Z', 'December 1'],
  ['2027-12-31T23:59:59Z', 'January 1'],
  ['2028-01-31T23:59:59Z', 'February 1'],
  ['2028-02-29T23:59:59Z', 'March 1'],
])('a payout returned at %s is tried again on %s', async (now, day) => {
  const who = await a.user('Nia', true, { stripeAccountId: `acct_days_${Date.now()}_${Math.random()}` });
  jest.useFakeTimers({
    now: new Date(now),
    doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask', 'hrtime', 'performance'],
  });
  try {
    await (a.orders as any).handlePayoutReturned(who.stripeAccountId, { id: `po_${who.id}`, amount: 4000 });
  } finally {
    jest.useRealTimers();
  }
  expect(a.mails.filter((m) => m.to === who.email).pop()!.text).toContain(`we pay it out again on ${day}.`);
});
