import { OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness, HOUR, stripeError } from './harness';

/** A helper's Stripe account changes while gigs are under way. */
let h: Harness;
let requester: User;
let helper: User;
let transfer: jest.SpyInstance | undefined;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(async () => {
  await h.stop();
});
beforeEach(async () => {
  requester = await h.user('Rita');
  helper = await h.user('Hal');
  h.mails.length = 0;
});
// Not restoreAllMocks, which would take the mail stand-in away too
afterEach(() => transfer?.mockRestore());

const confirm = (orderId: string) => h.http('POST', `/orders/${orderId}/complete`, { as: requester });
const sweep = (date: string) => (h.orders as any).monthlyHelperPayouts(new Date(date));
const reports = (orderId: string) => h.teamMails(`Helper not paid for order ${orderId}`);

describe('Stripe has switched off transfers to the helper', () => {
  // As Stripe says it: code insufficient_capabilities_for_transfer
  const transfersOff = () =>
    (transfer = jest
      .spyOn(h.stripe, 'createTransfer')
      .mockRejectedValue(stripeError('StripeInvalidRequestError', 'Your destination account needs to have the transfers capability enabled.')));

  it('the requester who confirms reads that the reward is still held, the team hears once, and it pays later', async () => {
    const order = await h.acceptedOrder(requester, helper);
    const off = transfersOff();

    // Twice, as people do. The helper never tapped "done", so nothing else would ever try
    for (const answer of [await confirm(order.id), await confirm(order.id)]) {
      expect(answer.status).toBe(400);
      expect(answer.body.message).toContain('still held');
    }
    expect(await h.order(order.id)).toMatchObject({ status: OrderStatus.ACCEPTED, paymentStatus: OrderPaymentStatus.PAID });
    expect(reports(order.id)).toHaveLength(1);
    expect(reports(order.id)[0].text).toContain('transfers capability');
    expect(reports(order.id)[0].text).toContain(helper.stripeAccountId);
    // Nobody is told of a payment that didn't happen
    expect(h.mails.filter((m) => m.to === helper.email)).toEqual([]);

    off.mockRestore();
    expect((await confirm(order.id)).status).toBe(201);
    expect(h.transfersFor(order)).toHaveLength(1);
  });

  it('after "done" the 72 hours try too, without a second mail to the team', async () => {
    const order = await h.acceptedOrder(requester, helper);
    await h.orders.markDone(order.id, helper.id);
    transfersOff();

    expect((await confirm(order.id)).status).toBe(400);
    await h.set(order.id, { doneAt: new Date(Date.now() - 73 * HOUR) });
    await h.orders.payUnansweredOrders();

    expect((await h.order(order.id)).status).toBe(OrderStatus.ACCEPTED);
    expect(reports(order.id)).toHaveLength(1);
  });

  it('a lost connection is no refusal: the team is not bothered', async () => {
    const order = await h.acceptedOrder(requester, helper);
    transfer = jest.spyOn(h.stripe, 'createTransfer').mockRejectedValueOnce(stripeError('StripeConnectionError'));

    await expect(h.orders.completeOrder(order.id, requester.id)).rejects.toThrow('StripeConnectionError');
    expect(reports(order.id)).toEqual([]);
  });
});

describe('Stripe asks the helper for more papers and switches payouts off', () => {
  const news = (on: boolean) => h.webhook('account.updated', { id: helper.stripeAccountId, payouts_enabled: on });

  it('the gig under way is still paid into their balance, a new one waits, and payday catches up', async () => {
    const underWay = await h.acceptedOrder(requester, helper, 40);
    const next = await h.paidOrder(requester);
    await news(false);

    const refused = await h.http('POST', `/orders/${next.id}/accept`, { as: helper });
    expect(refused.body.error).toBe('PAYOUTS_NOT_SET_UP');
    expect((await confirm(underWay.id)).status).toBe(201);
    await sweep('2029-03-01T00:00:00Z');
    expect(h.stripe.balances.get(helper.stripeAccountId)).toBe(3400);

    await news(true);
    expect((await h.http('POST', `/orders/${next.id}/accept`, { as: helper })).status).toBe(201);
    await sweep('2029-04-01T00:00:00Z');
    expect(h.stripe.balances.get(helper.stripeAccountId)).toBe(0);
  });
});

describe('A helper who had finished setup opens Stripe from the Wallet', () => {
  const news = (more: object) => h.webhook('account.updated', { id: helper.stripeAccountId, ...more });
  const status = async () => (await h.http('GET', '/payments/connect/status', { as: helper })).body;
  const link = async () => (await h.http('POST', '/payments/connect/onboard', { as: helper })).body.url;

  it('on hold: the setup form while Stripe asks for something, else the dashboard', async () => {
    await h.acceptedOrder(requester, helper);
    await news({ payouts_enabled: true });
    await news({ payouts_enabled: false, requirements: { currently_due: ['external_account'] } });
    expect(await status()).toMatchObject({ connected: true, payoutsEnabled: false, detailsSubmitted: true });
    // https://docs.stripe.com/connect/hosted-onboarding: the dashboard is not where requirements are filled in
    expect(await link()).toContain('/setup/');

    await news({ payouts_enabled: false });
    expect(await link()).toContain('/express/');
  });

  it('gone: the Wallet is told they had one, and accepting is refused in words', async () => {
    const next = await h.paidOrder(requester);
    await h.acceptedOrder(requester, helper);
    const left = { type: 'account.application.deauthorized', account: helper.stripeAccountId };
    h.stripe.constructWebhookEvent(Buffer.from(JSON.stringify(left)));

    expect(await status()).toMatchObject({ connected: false, payoutsEnabled: false, gone: true });
    const refused = await h.http('POST', `/orders/${next.id}/accept`, { as: helper });
    expect([refused.status, refused.body.error]).toEqual([403, 'PAYOUTS_NOT_SET_UP']);
  });
});
