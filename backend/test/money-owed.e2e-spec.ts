import { OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness, stripeError } from './harness';
import { secondServer } from './two-servers';

jest.setTimeout(60000);

let h: Harness;
let ann: User;
let ben: User;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());
beforeEach(async () => {
  ann = await h.user('Ann', false);
  ben = await h.user('Ben');
  h.mails.length = 0;
});
// Not restoreAllMocks: that would undo the harness's stand-in for mail too
let spies: jest.SpyInstance[] = [];
const spy = <T extends jest.SpyInstance>(s: T): T => (spies.push(s), s);
afterEach(() => spies.splice(0).forEach((s) => s.mockRestore()));

const mailed = () => new Promise((resolve) => setTimeout(resolve, 500));
const textsTo = (user: User) => h.mails.filter((m) => m.to === user.email).map((m) => m.text);
const about = (user: User, words: string) => textsTo(user).filter((t) => t.includes(words));
const repay = (server = h) => (server.orders as any).repayOwedHelpers();

const bank = (order: { paymentIntentId: string }, type: 'created' | 'closed', status = 'needs_response') =>
  h.webhook(`charge.dispute.${type}`, {
    id: `dp_${order.paymentIntentId}`,
    payment_intent: order.paymentIntentId,
    amount: 2000,
    status,
  });

/** Stripe won't send this account money, until the returned spy is restored. */
const noTransfers = () =>
  spy(jest.spyOn(h.stripe, 'createTransfer'))
    .mockRejectedValue(
      Object.assign(stripeError('StripeInvalidRequestError'), { code: 'insufficient_capabilities_for_transfer' }),
    );

async function takenBack() {
  const order = await h.completedOrder(ann, ben);
  expect(await bank(order, 'created')).toBe(200);
  expect((await h.order(order.id)).stripeTransferReversalId).toBeTruthy();
  h.mails.length = 0;
  return order;
}

describe('A chargeback won while the helper cannot be sent money', () => {
  it('the team hears again each week it stays undone, and no more once it is done', async () => {
    const order = await takenBack();
    const off = noTransfers();
    expect(await bank(order, 'closed', 'won')).toBe(200);
    const week = () => h.db.query(`UPDATE team_notices SET "createdAt" = now() - interval '8 days' WHERE key = $1`, [`repay ${order.id}`]);
    await repay();
    await mailed();
    expect(h.mails.filter((m) => m.text.includes('Helper still not paid again'))).toHaveLength(0);

    const other = await secondServer(h);
    spy(jest.spyOn(other.stripe, 'createTransfer')).mockRejectedValue(
      Object.assign(stripeError('StripeInvalidRequestError'), { code: 'insufficient_capabilities_for_transfer' }),
    );
    const reminders = () => [...h.mails, ...other.mails].filter((m) => m.text.includes('Helper still not paid again'));
    for (const weeks of [1, 2]) {
      await week();
      await Promise.all([repay(), repay(other)]);
      await repay();
      await mailed();
      expect(reminders()).toHaveLength(weeks);
    }
    await other.stop();

    off.mockRestore();
    await week();
    await repay();
    await repay();
    await mailed();
    expect(reminders()).toHaveLength(2);
    expect((await h.order(order.id)).stripeTransferReversalId).toBeNull();
  });

  it('both hear once, and the helper is paid once they can be', async () => {
    const order = await takenBack();
    const off = noTransfers();

    expect(await bank(order, 'closed', 'won')).toBe(200);
    expect(await bank(order, 'closed', 'won')).toBe(200);
    await repay();
    await repay();
    await mailed();
    expect(about(ben, 'A payment to you is waiting')).toHaveLength(1);
    expect(h.teamMails('cannot be sent money')).toHaveLength(1);
    expect(h.teamMails('chargeback won')).toHaveLength(1);
    expect(h.teamMails('chargeback won')[0].text).toContain('not paid again yet');

    off.mockRestore();
    const other = await secondServer(h);
    await Promise.all([repay(), repay(other)]);
    await repay();
    await mailed();
    await other.stop();
    expect(h.transfersFor(order)).toHaveLength(2);
    expect((await h.order(order.id)).stripeTransferReversalId).toBeNull();
    const told = [...h.mails, ...other.mails].filter((m) => m.to === ben.email && m.text.includes('back in your balance'));
    expect(told).toHaveLength(1);
  });

  it('a helper whose account is gone is paid on the new one', async () => {
    const order = await takenBack();
    const off = spy(jest.spyOn(h.stripe, 'createTransfer')).mockRejectedValue(stripeError('StripeInvalidRequestError'));
    const gone = spy(jest.spyOn(h.stripe, 'getAccountStatus'))
      .mockRejectedValue(Object.assign(new Error('no account'), { code: 'account_invalid', statusCode: 403 }));
    expect(await bank(order, 'closed', 'won')).toBe(200);
    await mailed();
    expect(about(ben, 'can no longer be used')).toHaveLength(1);
    off.mockRestore();
    gone.mockRestore();

    await h.db.getRepository(User).update(ben.id, { stripeAccountId: `${ben.stripeAccountId}_new` });
    await repay();
    expect(h.transfersFor(order).at(-1).destination).toBe(`${ben.stripeAccountId}_new`);
  });

  it('a key without permission says nothing about the helper, who keeps their account', async () => {
    const order = await takenBack();
    const off = spy(jest.spyOn(h.stripe, 'createTransfer')).mockRejectedValue(stripeError('StripeInvalidRequestError'));
    const noEntry = spy(jest.spyOn(h.stripe, 'getAccountStatus'))
      .mockRejectedValue(Object.assign(new Error('no permission'), { code: 'more_permissions_required', statusCode: 403 }));
    await bank(order, 'closed', 'won');
    await mailed();
    expect(about(ben, 'can no longer be used')).toEqual([]);
    expect((await h.db.getRepository(User).findOneByOrFail({ id: ben.id })).stripeAccountId).toBe(ben.stripeAccountId);
    off.mockRestore();
    noEntry.mockRestore();

    await repay();
    expect(h.transfersFor(order).at(-1).destination).toBe(ben.stripeAccountId);
  });

  it('lost after all on a second look: everybody has heard, so nobody is paid or told again', async () => {
    const order = await takenBack();
    const off = noTransfers();
    expect(await bank(order, 'closed', 'won')).toBe(200);
    const again = { id: `dp_again_${order.id}`, payment_intent: order.paymentIntentId, amount: 2000 };
    await h.webhook('charge.dispute.created', { ...again, status: 'needs_response' });
    await h.webhook('charge.dispute.closed', { ...again, status: 'lost' });
    off.mockRestore();
    await mailed();
    const lost = 'was not returned to your balance';
    expect(about(ben, lost)).toHaveLength(1);
    const heard = h.mails.length;
    await repay();
    await repay();
    await mailed();
    expect(h.mails.slice(heard).map((m) => m.text)).toEqual([]);
    expect(h.transfersFor(order)).toHaveLength(1);
  });

  it('is not paid if the requester has the money back by then', async () => {
    const order = await takenBack();
    const off = noTransfers();
    expect(await bank(order, 'closed', 'won')).toBe(200);
    off.mockRestore();
    spy(jest.spyOn(h.stripe, 'isRefunded')).mockResolvedValue(true);
    await repay();
    await repay();
    await mailed();
    expect(h.transfersFor(order)).toHaveLength(1);
    expect(about(ben, 'was not returned to your balance')).toHaveLength(1);
  });
});

it('the judge is asked once, however often the payment fails', async () => {
  // A sweep takes ten at a time, and other files leave disputes behind
  await h.db.query('UPDATE orders SET "aiReviewedAt" = now() WHERE "aiReviewedAt" IS NULL');
  const order = await h.disputedOrder(ann, ben);
  const judge = spy(jest.spyOn(h.orders.disputeJudge!, 'judge'))
    .mockResolvedValue({ decision: 'payout', confidence: 1, reason: 'The work was done.' });
  const off = noTransfers();
  await h.orders.settleDisputes();
  await h.orders.settleDisputes();
  expect(judge).toHaveBeenCalledTimes(1);

  off.mockRestore();
  await h.orders.settleDisputes();
  expect(judge).toHaveBeenCalledTimes(1);
  expect((await h.order(order.id)).status).toBe(OrderStatus.COMPLETED);
  expect(h.transfersFor(order)).toHaveLength(1);
});

it('a chargeback that finishes a confirmation whose answer was lost tells both it is completed', async () => {
  const order = await h.acceptedOrder(ann, ben);
  await h.orders.markDone(order.id, ben.id);
  const create = h.stripe.createTransfer.bind(h.stripe);
  spy(jest.spyOn(h.stripe, 'createTransfer')).mockImplementationOnce(async (args) => {
    await create(args);
    throw stripeError('StripeConnectionError');
  });
  await expect(h.orders.completeOrder(order.id, ann.id)).rejects.toThrow();
  h.mails.length = 0;

  expect(await bank(order, 'created')).toBe(200);
  await mailed();
  expect(about(ben, 'was confirmed and you were paid')).toHaveLength(1);
  expect(about(ann, 'is completed and your helper was paid')).toHaveLength(1);
});

it('two paydays started in different hours make one payout and raise no alarm', async () => {
  const clean = async () => {
    await h.db.query(`DELETE FROM monthly_payouts WHERE month = '2029-07'`);
    await h.db.query(`DELETE FROM team_notices WHERE key LIKE '%2029-07%'`);
  };
  await clean();
  const other = await secondServer(h);
  h.stripe.balances.set(ben.stripeAccountId, 3000);
  // Both ask whether there was a payout before either has made one
  const has = h.stripe.hasPayout.bind(h.stripe);
  let asked = 0;
  let both: () => void;
  const together = new Promise<void>((resolve) => (both = resolve));
  spy(jest.spyOn(h.stripe, 'hasPayout')).mockImplementation(async (account, key) => {
    const answer = await has(account, key);
    if (account === ben.stripeAccountId && asked < 2) {
      if (++asked === 2) both();
      await together;
    }
    return answer;
  });
  // As Stripe: https://docs.stripe.com/api/payouts/create
  const create = h.stripe.createPayout.bind(h.stripe);
  spy(jest.spyOn(h.stripe, 'createPayout')).mockImplementation(async (account, cents, key) => {
    if (cents > (h.stripe.balances.get(account) ?? 0)) {
      throw Object.assign(stripeError('StripeInvalidRequestError', 'Insufficient funds'), { code: 'balance_insufficient' });
    }
    return create(account, cents, key);
  });

  await Promise.all(
    [h, other].map((server, i) => (server.orders as any).monthlyHelperPayouts(new Date(Date.UTC(2029, 6, 1, 10 + i)))),
  );
  await mailed();
  await other.stop();
  await clean();

  expect(h.stripe.payouts.filter((p) => p.accountId === ben.stripeAccountId)).toHaveLength(1);
  expect([...h.teamMails('Monthly payouts had errors'), ...other.teamMails('Monthly payouts had errors')]).toEqual([]);
  expect([...h.mails, ...other.mails].filter((m) => m.to === ben.email)).toHaveLength(1);
});
