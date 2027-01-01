/** Facts that had changed, or got lost, between one step and the next. */
import { allTold } from '../src/common/before-leaving';
import { PaymentsService } from '../src/payments/payments.service';
import { User } from '../src/users/user.entity';
import { Harness, stripeError } from './harness';

jest.setTimeout(20000);

let h: Harness;
let ann: User;
let ben: User;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(async () => {
  await h.stop();
});
beforeEach(async () => {
  await h.db.query('TRUNCATE users, orders, monthly_payouts, team_notices CASCADE');
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
  h.stripe.accounts.set(ben.stripeAccountId, { payoutsEnabled: true, manualPayouts: true });
  h.mails.length = 0;
});
// Not restoreAllMocks: that would take the harness's mail box away too
let transfer: jest.SpyInstance | undefined;
afterEach(() => transfer?.mockRestore());

const mailsToBen = (text: string) => h.mails.filter((m) => m.to === ben.email && m.text.includes(text));

/** Stripe stops taking transfers for Ben, and the webhook that says so hasn't arrived. */
const switchOffTransfers = () => {
  h.stripe.accounts.get(ben.stripeAccountId)!.transfersOff = true;
  transfer = jest
    .spyOn(h.stripe, 'createTransfer')
    .mockRejectedValue(
      Object.assign(stripeError('StripeInvalidRequestError'), { code: 'insufficient_capabilities_for_transfer' }),
    );
};

it('a helper whose transfer was just refused cannot take another paid gig', async () => {
  const first = await h.acceptedOrder(ann, ben);
  const next = await h.paidOrder(ann);
  switchOffTransfers();
  expect((await h.http('POST', `/orders/${first.id}/complete`, { as: ann })).status).toBe(400);

  const answer = await h.http('POST', `/orders/${next.id}/accept`, { as: ben });
  expect(answer.body.error).toBe('PAYOUTS_NOT_SET_UP');

  // Sorted out: accepting asks Stripe again
  h.stripe.accounts.get(ben.stripeAccountId)!.transfersOff = false;
  expect((await h.http('POST', `/orders/${next.id}/accept`, { as: ben })).status).toBe(201);
});

it('transfers switched off again weeks later: the helper hears again', async () => {
  const order = await h.acceptedOrder(ann, ben);
  switchOffTransfers();
  const confirm = () => h.http('POST', `/orders/${order.id}/complete`, { as: ann });
  await confirm();
  await confirm();
  expect(mailsToBen('can’t send money')).toHaveLength(1);

  await h.db.query(`UPDATE team_notices SET "createdAt" = now() - interval '30 days'`);
  await confirm();
  expect(mailsToBen('can’t send money')).toHaveLength(2);
});

it('the server dies right after making a payout: the next run tells the helper, once', async () => {
  h.stripe.balances.set(ben.stripeAccountId, 3400);
  const payments = h.get(PaymentsService);
  const tell = payments.onPayoutSent;
  payments.onPayoutSent = async () => undefined; // nobody lives to tell
  const payday = async () => {
    (h.orders as any).payoutsDoneFor = null;
    await h.db.query('DELETE FROM monthly_payouts');
    await (h.orders as any).monthlyHelperPayouts(new Date('2043-05-01T10:00:00Z'));
    await allTold(5000);
  };
  await payday();
  expect(h.stripe.payouts.filter((p) => p.accountId === ben.stripeAccountId)).toHaveLength(1);
  payments.onPayoutSent = tell;
  expect(mailsToBen('to your bank')).toHaveLength(0);

  await payday();
  await h.db.query(`UPDATE team_notices SET "createdAt" = now() - interval '30 days'`);
  await payday();
  expect(mailsToBen('$34.00 to your bank')).toHaveLength(1);
  expect(h.stripe.payouts.filter((p) => p.accountId === ben.stripeAccountId)).toHaveLength(1);
});
