import { allTold } from '../src/common/before-leaving';
import { MailService } from '../src/mail/mail.service';
import { User } from '../src/users/user.entity';
import { Harness, stripeError } from './harness';
import { secondServer } from './two-servers';

/** The first paydays rehearsed day by day: money earned through real gigs, then the calendar moves on. */
let a: Harness;
let b: Harness;
let ann: User;
jest.setTimeout(60000);

const PAYOUT_MAIL = 'Your PinGig payout is on its way';

beforeAll(async () => {
  a = await Harness.start();
  b = await secondServer(a);
  // Stripe refuses more than the account holds
  const real = a.stripe.createPayout;
  jest.spyOn(a.stripe, 'createPayout').mockImplementation(async (account, cents, key) => {
    if (cents > (a.stripe.balances.get(account) ?? 0)) throw stripeError('StripeInvalidRequestError', 'Insufficient funds');
    return real.call(a.stripe, account, cents, key);
  });
  await a.db.query('DELETE FROM monthly_payouts');
  await a.db.query('DELETE FROM team_notices');
  ann = await a.user('Ann');
});
afterAll(async () => {
  // Other files have their own paydays in these months
  await a.db.query('DELETE FROM monthly_payouts');
  await b.stop();
  await a.stop();
});

const sweep = (server: Harness, at: string): Promise<void> => (server.orders as any).monthlyHelperPayouts(new Date(at));
const bothSweep = (at: string) => Promise.all([sweep(a, at), sweep(b, at)]);
const settle = () => new Promise((r) => setTimeout(r, 200));
const sum = (amounts: number[]) => amounts.reduce((s, n) => s + n, 0);
const paidOut = (who: User) => a.stripe.payouts.filter((p) => p.accountId === who.stripeAccountId).map((p) => p.amount);
const payoutMails = (who: User) => [a, b].flatMap((s) => s.mails).filter((m) => m.to === who.email && m.subject === PAYOUT_MAIL);
const earn = (who: User, reward: number) => a.completedOrder(ann, who, reward);
const chargeback = (order: { paymentIntentId: string }) =>
  a.webhook('charge.dispute.created', { id: `dp_${order.paymentIntentId}`, payment_intent: order.paymentIntentId });

/** What is in the account plus what went to the bank is what was earned and not taken back. */
function expectBooksToAddUp(...helpers: User[]) {
  for (const { name, stripeAccountId: account } of helpers) {
    const transfers = a.stripe.transfers.filter((t) => t.destination === account);
    const reversed = transfers.filter((t) => a.stripe.reversals.some((r) => r.transferId === t.id));
    const kept = sum(transfers.map((t) => t.amount)) - sum(reversed.map((t) => t.amount));
    const have = (a.stripe.balances.get(account) ?? 0) + sum(a.stripe.payouts.filter((p) => p.accountId === account).map((p) => p.amount));
    expect([name, have]).toEqual([name, kept]);
  }
}

describe('A rehearsal of payday', () => {
  it('Dec 31 to Jan 3 and Feb 1, two servers, every kind of helper', async () => {
    const [under, exact, sam, otherSam, suspended, gone, off, charged, unsettled, busy] = await Promise.all(
      ['Una', 'Eli', 'Sam', 'Sam', 'Sue', 'Gus', 'Ola', 'Cal', 'Pia', 'Bea'].map((name) => a.user(name)),
    );
    const everyone = [under, exact, sam, otherSam, suspended, gone, off, charged, unsettled, busy];
    await earn(under, 29.4); // $24.99 after the fee
    await earn(exact, 29.41); // $25.00
    await earn(sam, 40);
    await earn(otherSam, 50);
    await earn(suspended, 40);
    await earn(gone, 10);
    await earn(off, 40);
    await earn(charged, 40);
    const disputed = await earn(charged, 20);
    await earn(unsettled, 40);
    await earn(busy, 40);
    await a.db.getRepository(User).update(suspended.id, { suspendedAt: new Date() });
    expect((await a.http('DELETE', '/users/me', { as: gone })).status).toBe(200);
    await chargeback(disputed);
    // Card money that only becomes available after the 1st
    let pending = 3400;
    const available = jest
      .spyOn(a.stripe, 'getAvailableBalanceCents')
      .mockImplementation(async (id) => (a.stripe.balances.get(id) ?? 0) - (id === unsettled.stripeAccountId ? pending : 0));

    // December was paid on its 1st, so nothing happens on New Year's Eve
    await a.db.query(`INSERT INTO monthly_payouts (month) VALUES ('2026-12')`);
    await bothSweep('2026-12-31T23:50:00Z');
    expect(everyone.flatMap(paidOut)).toEqual([]);

    // Stripe switches one account off after the list of helpers was read
    const realManual = a.stripe.setManualPayouts;
    const manual = jest.spyOn(a.stripe, 'setManualPayouts').mockImplementation(async (id) => {
      if (id === off.stripeAccountId) await a.webhook('account.updated', { id, payouts_enabled: false });
      return realManual.call(a.stripe, id);
    });
    const refused = jest.fn();
    const payout = jest.spyOn(a.stripe, 'createPayout');
    const usual = payout.getMockImplementation();
    payout.mockImplementation(async (account, cents, key) => {
      if (account !== off.stripeAccountId) return usual(account, cents, key);
      refused();
      throw stripeError('StripeInvalidRequestError', 'Payouts are not enabled for this account');
    });
    await bothSweep('2027-01-01T00:00:00Z');
    manual.mockRestore();
    // Earned during payday, after the payout: that is for next month
    await earn(busy, 60);
    for (const at of ['2027-01-01T00:10:00Z', '2027-01-01T23:50:00Z']) await bothSweep(at);
    payout.mockImplementation(usual);
    pending = 0;
    for (const at of ['2027-01-02T00:00:00Z', '2027-01-03T00:00:00Z']) await bothSweep(at);
    await settle();

    expect(everyone.map(paidOut)).toEqual([[], [2500], [3400], [4250], [3400], [850], [], [3400], [], [3400]]);
    expectBooksToAddUp(...everyone);
    expect(refused).toHaveBeenCalled();
    // Each hears of their own money once; the two Sams are not mixed up
    for (const [who, amount] of [[exact, '$25.00'], [sam, '$34.00'], [otherSam, '$42.50'], [charged, '$34.00'], [busy, '$34.00']] as const) {
      expect(payoutMails(who)).toEqual([expect.objectContaining({ text: expect.stringContaining(amount) })]);
    }
    for (const who of [under, gone, off, unsettled]) expect(payoutMails(who)).toEqual([]);

    for (const at of ['2027-02-01T00:00:00Z', '2027-02-01T12:00:00Z']) await bothSweep(at);
    await settle();
    available.mockRestore();
    expect([unsettled, busy, under, off].map(paidOut)).toEqual([[3400], [3400, 5100], [], []]);
    // Either server may have sent either one
    expect(payoutMails(busy).map((m) => m.text.match(/\$[\d.]+/)[0]).sort()).toEqual(['$34.00', '$51.00']);
    expectBooksToAddUp(...everyone);
  });

  it('a chargeback between reading the balance and paying: what is left goes on the next sweep', async () => {
    const who = await a.user('Kim');
    await earn(who, 40);
    const disputed = await earn(who, 20);
    const real = a.stripe.hasPayout;
    let once = true;
    const has = jest.spyOn(a.stripe, 'hasPayout').mockImplementation(async (account, key) => {
      if (account === who.stripeAccountId && once) {
        once = false;
        await chargeback(disputed);
      }
      return real.call(a.stripe, account, key);
    });
    await sweep(a, '2027-03-01T00:00:00Z');
    expect(paidOut(who)).toEqual([]);
    await sweep(a, '2027-03-01T00:10:00Z');
    has.mockRestore();
    expect(paidOut(who)).toEqual([3400]);
    expectBooksToAddUp(who);
  });

  it('mail down on the 1st: the helper still gets the payout mail once it is back', async () => {
    const who = await a.user('Mo');
    await earn(who, 40);
    const send = a.get(MailService).send as jest.Mock;
    const works = send.getMockImplementation();
    send.mockImplementation(async () => {
      throw new Error('mail is down');
    });
    await sweep(a, '2027-04-01T00:00:00Z');
    await allTold(5000);
    await (a.orders as any).retryMails(); // still down
    send.mockImplementation(works);
    await (a.orders as any).retryMails();
    await (a.orders as any).retryMails();
    expect(payoutMails(who)).toEqual([expect.objectContaining({ text: expect.stringContaining('$34.00') })]);
  });

  /** Stripe repeats its first answer to a key for at least a day, a refusal too. */
  function refusing(account: string, isRefused: () => boolean) {
    const create = jest.spyOn(a.stripe, 'createPayout');
    const usual = create.getMockImplementation();
    const refusedKeys = new Set<string>();
    create.mockImplementation(async (to, cents, key) => {
      if (to === account && (isRefused() || refusedKeys.has(key))) {
        refusedKeys.add(key);
        throw stripeError('StripeInvalidRequestError', 'Payouts are paused');
      }
      return usual(to, cents, key);
    });
    return () => create.mockImplementation(usual);
  }

  it('refused all day on the 1st: the last try on the 2nd is a new one, also at the same hour', async () => {
    const who = await a.user('Lea');
    await earn(who, 40);
    let refused = true;
    const restore = refusing(who.stripeAccountId, () => refused);
    await sweep(a, '2027-06-01T00:00:00Z');
    refused = false;
    await sweep(a, '2027-06-02T00:00:00Z');
    restore();
    expect(paidOut(who)).toEqual([3400]);
  });

  it('refused on the 2nd as well: the team hears that this was the last try, and whose money waits', async () => {
    const who = await a.user('Ned');
    await earn(who, 40);
    const restore = refusing(who.stripeAccountId, () => true);
    const teamMails = () => a.teamMails('Monthly payouts had errors').filter((m) => m.text.includes(who.email));
    for (const at of ['2027-07-01T00:00:00Z', '2027-07-01T09:00:00Z']) await sweep(a, at);
    expect(teamMails()).toEqual([expect.objectContaining({ text: expect.stringContaining('once more tomorrow') })]);
    for (const at of ['2027-07-02T00:00:00Z', '2027-07-02T00:10:00Z']) await sweep(a, at);
    restore();
    expect(teamMails()).toHaveLength(2);
    expect(teamMails()[1].text).toContain('until next month');
  });

  it('a deploy during payday does not cut off the payout mail', async () => {
    const who = await a.user('Dee');
    await earn(who, 40);
    const old = await secondServer(a);
    const send = old.get(MailService).send as jest.Mock;
    const works = send.getMockImplementation();
    send.mockImplementation(async (...args) => {
      await new Promise((r) => setTimeout(r, 500));
      return works(...args);
    });
    const orders = old.orders as any;
    const payday = orders.oneAtATime('Order deadlines', () => sweep(old, '2027-05-01T00:00:00Z'));
    // SIGTERM: the process exits as soon as this is done
    await old.orders.onModuleDestroy();
    const sent = old.mails.filter((m) => m.to === who.email && m.subject === PAYOUT_MAIL).length;
    await payday;
    await old.stop();
    expect(paidOut(who)).toEqual([3400]);
    expect(sent).toBe(1);
  });
});
