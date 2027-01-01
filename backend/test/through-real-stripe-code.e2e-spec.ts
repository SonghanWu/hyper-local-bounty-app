import { allTold } from '../src/common/before-leaving';
import axios from 'axios';
import Stripe from 'stripe';
import { StripeGateway } from '../src/payments/stripe-gateway';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';
import { StripeStandIn } from './stripe-stand-in';

const PLATFORM = 'whsec_platform_unit_test';
const CONNECT = 'whsec_connect_unit_test';

/** The journeys of the app through the gateway that production runs, and the real SDK. */
describe('Through the real Stripe code', () => {
  let h: Harness;
  const stripe = new StripeStandIn();

  beforeAll(async () => {
    await stripe.start();
    h = await Harness.start();
    const gateway = new StripeGateway('sk_unit_test', PLATFORM, CONNECT);
    (gateway as any).stripe = new Stripe('sk_unit_test', {
      host: '127.0.0.1',
      port: stripe.port,
      protocol: 'http',
      maxNetworkRetries: 1,
      timeout: 10_000,
    });
    (h.payments as any).gateway = gateway;
  });
  afterAll(async () => {
    await h.stop();
    await stripe.stop();
  });
  afterEach(() => expect(stripe.unaccepted).toEqual([]));

  const post = async ({ payload, signature }: { payload: string; signature?: string }) =>
    (
      await axios.post(`${h.url}/payments/webhook`, payload, {
        headers: { 'Content-Type': 'application/json', ...(signature && { 'Stripe-Signature': signature }) },
        validateStatus: () => true,
      })
    ).status;
  const news = async (type: string, object: object) =>
    expect(await post(stripe.signed(type, object, PLATFORM))).toBe(200);
  const connectNews = async (type: string, object: object, account: string) =>
    expect(await post(stripe.signed(type, object, CONNECT, account))).toBe(200);

  const user = (id: string) => h.db.getRepository(User).findOneByOrFail({ id });

  /** A helper who went through onboarding, known to Stripe. */
  const helper = async (name = 'Hank') => {
    const person = await h.user(name, false);
    const r = await h.http('POST', '/payments/connect/onboard', { as: person });
    expect(r.status).toBe(200);
    const account = stripe.accounts.get((await user(person.id)).stripeAccountId);
    expect(r.body.url).toContain(account.id);
    Object.assign(account, { payouts_enabled: true, details_submitted: true });
    await connectNews('account.updated', { id: account.id }, account.id);
    return { user: await user(person.id), account };
  };

  const posted = async (reward = 20) => {
    const requester = await h.user('Rita', false);
    const { id } = await h.orders.createOrder(requester.id, {
      title: 'Carry boxes',
      rewardAmount: reward,
      latitude: 40.8,
      longitude: -73.9,
    });
    const sheet = async () => {
      const r = await h.http('POST', `/payments/orders/${id}/payment-sheet`, { as: await user(requester.id) });
      if (r.status === 200) expect(r.body.paymentIntentClientSecret).toContain('_secret_');
      return r.status;
    };
    expect(await sheet()).toBe(200);
    return { id, requester, sheet, intent: (await h.order(id)).paymentIntentId };
  };

  const paid = async (reward = 20) => {
    const gig = await posted(reward);
    await news('payment_intent.succeeded', stripe.pay(gig.intent));
    expect((await h.order(gig.id)).paymentStatus).toBe('PAID');
    return gig;
  };

  const completed = async (who: Awaited<ReturnType<typeof helper>>, reward = 20) => {
    const gig = await paid(reward);
    await h.orders.acceptOrder(gig.id, who.user.id);
    await h.orders.markDone(gig.id, who.user.id);
    await h.orders.completeOrder(gig.id, gig.requester.id);
    return gig;
  };

  const transfersFor = (id: string) => stripe.transfers.filter((t) => t.transfer_group === `order_${id}`);

  it('onboards, posts, pays, accepts, confirms and pays the helper $17 from the requester’s charge', async () => {
    const who = await helper();
    expect(who.user.stripePayoutsEnabled).toBe(true);
    expect(who.account.interval).toBe('manual');

    const gig = await completed(who);

    expect(transfersFor(gig.id)).toEqual([
      expect.objectContaining({ amount: 1700, destination: who.account.id, source_transaction: stripe.intents.get(gig.intent).latest_charge }),
    ]);
    expect((await h.order(gig.id)).paymentStatus).toBe('PAID_OUT');
    expect(who.account.pending.usd).toBe(1700);
  });

  it('a server error at Stripe, repeated for a day under the same key, stops neither paying nor the helper nor a refund', async () => {
    const who = await helper();
    const requester = await h.user('Rita', false);
    const gig = await h.orders.createOrder(requester.id, { title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
    const sheet = async () => (await h.http('POST', `/payments/orders/${gig.id}/payment-sheet`, { as: await user(requester.id) })).status;
    stripe.trouble.push({ route: 'POST /v1/payment_intents', status: 500 });
    await expect(sheet()).rejects.toThrow('broke the server');
    expect(await sheet()).toBe(200);
    await news('payment_intent.succeeded', stripe.pay((await h.order(gig.id)).paymentIntentId));

    await h.orders.acceptOrder(gig.id, who.user.id);
    await h.orders.markDone(gig.id, who.user.id);
    stripe.trouble.push({ route: 'POST /v1/transfers', status: 500 });
    await expect(h.orders.completeOrder(gig.id, requester.id)).rejects.toThrow();
    await h.orders.completeOrder(gig.id, requester.id);
    expect(transfersFor(gig.id).map((t) => t.amount)).toEqual([1700]);

    const other = await paid();
    stripe.trouble.push({ route: 'POST /v1/refunds', status: 500 });
    await expect(h.orders.cancelOrder(other.id, other.requester.id)).rejects.toThrow();
    await h.orders.cancelOrder(other.id, other.requester.id);
    expect(await h.order(other.id)).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED' });
  });

  it('leads to the setup form until it is filled in, and from then on to their page at Stripe, where the bank can be changed', async () => {
    const person = await h.user('Hank', false);
    const setUp = async () => (await h.http('POST', '/payments/connect/onboard', { as: await user(person.id) })).body.url;
    expect(await setUp()).toContain('/setup/');
    // Left halfway
    expect(await setUp()).toContain('/setup/');
    const account = stripe.accounts.get((await user(person.id)).stripeAccountId);
    account.details_submitted = true;
    // Also while Stripe still wants something, which that page asks for
    expect(await setUp()).toContain(`/express/${account.id}`);
    account.payouts_enabled = true;
    expect(await setUp()).toContain(`/express/${account.id}`);
  });

  it('refuses a webhook with no signature, a wrong one or a stale one, and takes a repeated event once', async () => {
    const gig = await posted();
    const succeeded = stripe.pay(gig.intent);
    const good = stripe.signed('payment_intent.succeeded', succeeded, PLATFORM);
    const stale = Stripe.webhooks.generateTestHeaderString({ payload: good.payload, secret: PLATFORM, timestamp: Math.floor(Date.now() / 1000) - 600 });
    for (const signature of [undefined, 't=1,v1=00', stale, stripe.signed('x', succeeded, 'whsec_other').signature]) {
      expect(await post({ payload: good.payload, signature })).toBe(400);
    }
    expect((await h.order(gig.id)).paymentStatus).toBe('REQUIRES_PAYMENT');

    expect(await Promise.all([post(good), post(good)])).toEqual([200, 200]);
    expect((await h.order(gig.id)).paymentStatus).toBe('PAID');
  });

  it('cancels with a full refund, and hears later that the refund failed', async () => {
    const gig = await paid();
    await h.orders.cancelOrder(gig.id, gig.requester.id);
    expect(stripe.refunds.filter((r) => r.payment_intent === gig.intent)).toEqual([expect.objectContaining({ amount: 2000 })]);
    await news('charge.refunded', { id: 'ch', payment_intent: gig.intent, refunded: true, amount_refunded: 2000 });

    const failed = stripe.failRefund(gig.intent);
    await news('refund.failed', failed);
    await news('refund.failed', failed);

    expect((await h.order(gig.id)).refundFailedAt).not.toBeNull();
    expect(h.teamMails('refund failed').filter((m) => m.text.includes(gig.id))).toHaveLength(1);
  });

  it('refunds a payment that succeeds after the gig was cancelled', async () => {
    const gig = await posted();
    // The cancel request reaches Stripe after the card was charged
    stripe.pay(gig.intent);
    await h.orders.cancelOrder(gig.id, gig.requester.id);
    await news('payment_intent.succeeded', stripe.intents.get(gig.intent));

    expect((await h.order(gig.id)).paymentStatus).toBe('REFUNDED');
    expect(stripe.refunds.filter((r) => r.payment_intent === gig.intent)).toHaveLength(1);
  });

  it('makes a new PaymentIntent when the dashboard canceled the old one, twice over', async () => {
    const gig = await posted();
    const seen = [gig.intent];
    for (let i = 0; i < 2; i++) {
      stripe.intents.get(seen[i]).status = 'canceled';
      expect(await gig.sheet()).toBe(200);
      seen.push((await h.order(gig.id)).paymentIntentId);
    }
    expect(new Set(seen).size).toBe(3);
    await news('payment_intent.succeeded', stripe.pay(seen[2]));
    expect((await h.order(gig.id)).paymentStatus).toBe('PAID');
  });

  it.each(['won', 'lost'])('takes the share back while a chargeback is open, and it is %s', async (outcome) => {
    const who = await helper();
    const gig = await completed(who);

    const dispute = stripe.dispute(gig.intent);
    await news('charge.dispute.created', dispute);
    await news('charge.dispute.created', dispute);
    expect(who.account.pending.usd).toBe(0);
    const closed = { ...dispute, status: outcome };
    await news('charge.dispute.closed', closed);
    await news('charge.dispute.closed', closed);

    const back = outcome === 'won' ? 1700 : 0;
    expect((who.account.available.usd ?? 0) + who.account.pending.usd).toBe(back);
    expect(transfersFor(gig.id)).toHaveLength(outcome === 'won' ? 2 : 1);
    expect((await h.order(gig.id)).chargebackAt).toBeNull();
  });

  it('tells the team that nothing could be taken back after the money was paid out', async () => {
    const who = await helper();
    const gig = await completed(who);
    stripe.settle();
    who.account.available.usd = 0;

    await news('charge.dispute.created', stripe.dispute(gig.intent));

    expect((await h.order(gig.id)).stripeTransferReversalId).toBeNull();
    expect(h.teamMails('chargeback opened').at(-1).text).toContain('already left Stripe');
  });

  describe('payday on the 1st', () => {
    const first = new Date('2027-01-01T00:05:00Z');
    /** The sweep of one server; `fresh`: one that has not run a payday yet */
    const sweep = (now: Date, fresh = true) => {
      const orders = h.orders as any;
      if (fresh) orders.payoutsDoneFor = null;
      return orders.monthlyHelperPayouts(now);
    };
    const payoutsOf = (who: { account: { id: string } }) => stripe.payouts.filter((p) => p.account === who.account.id);

    beforeEach(async () => {
      await h.db.query(`UPDATE users SET "stripePayoutsEnabled" = false`);
      await h.db.query(`DELETE FROM monthly_payouts`);
      await h.db.query(`DELETE FROM team_notices`);
    });

    const earner = async (name: string, available: number, extra: object = {}) => {
      const who = await helper(name);
      Object.assign(who.account, { available: { usd: available } }, extra);
      return who;
    };

    it('pays $25 and more in available dollars, only once, from two servers and a later run', async () => {
      const rich = await earner('Ann', 5100);
      const exact = await earner('Bo', 2500);
      const poor = await earner('Cy', 2499);
      const waiting = await earner('Di', 1000, { pending: { usd: 9000 } });
      const abroad = await earner('Eve', 0, {});
      abroad.account.available = { eur: 9000 };

      const two = await Promise.all([h.payments.payOutHelpers(first), h.payments.payOutHelpers(first)]);
      expect(two.map((r) => r.failed)).toEqual([0, 0]);
      await sweep(first);
      rich.account.available.usd = 4000;
      await sweep(new Date('2027-01-01T15:00:00Z'));
      await allTold(5000);

      expect(payoutsOf(rich).map((p) => p.amount)).toEqual([5100]);
      expect(payoutsOf(exact).map((p) => p.amount)).toEqual([2500]);
      for (const who of [poor, waiting, abroad]) expect(payoutsOf(who)).toEqual([]);
      expect(h.mails.filter((m) => m.to === rich.user.email && m.subject.includes('on its way'))).toHaveLength(1);
    });

    // https://docs.stripe.com/error-codes#idempotency-key-in-use: "if your integration is making duplicate
    // requests simultaneously". The SDK retries once, which a slow payout outlasts
    it('raises no alarm when the other server is still waiting for Stripe to make the same payout', async () => {
      const who = await earner('Jo', 3000);
      stripe.writeMs = 2500;
      const two = await Promise.all([sweep(first), h.payments.payOutHelpers(first)]).finally(() => (stripe.writeMs = 30));

      expect(payoutsOf(who)).toHaveLength(1);
      expect(stripe.requests.some((r) => r.account === who.account.id && r.status === 409)).toBe(true);
      expect(two[1]).toEqual(expect.objectContaining({ failed: 0 }));
      expect(h.teamMails('Monthly payouts had errors').filter((m) => m.text.includes(who.account.id))).toEqual([]);
    }, 30_000);

    it('goes on past a refused payout, a 429 and a 500, and pays those on a later run', async () => {
      const refused = await earner('Fay', 3000, { refusesPayouts: true });
      const limited = await earner('Gil', 3000);
      const broken = await earner('Hal', 3000);
      stripe.trouble.push(
        { route: 'POST /v1/payouts', account: limited.account.id, status: 429 },
        { route: 'POST /v1/payouts', account: broken.account.id, status: 500 },
      );

      await sweep(first);
      // One refused, one rate limited, one server error: nobody stops the others from being tried
      for (const who of [refused, limited, broken]) expect(payoutsOf(who)).toEqual([]);
      expect(h.teamMails('Monthly payouts had errors')).toHaveLength(1);
      expect(h.teamMails('Monthly payouts had errors')[0].text).toContain('3 helper payout(s)');

      refused.account.refusesPayouts = false;
      // The next hour: the 500 is no longer replayed
      await sweep(new Date('2027-01-01T01:05:00Z'), false);
      for (const who of [refused, limited, broken]) expect(payoutsOf(who).map((p) => p.amount)).toEqual([3000]);
    });

    it('tells the helper when the bank returns it, and pays again next month, not this one', async () => {
      const who = await earner('Ida', 4000);
      await sweep(first);
      const [payout] = payoutsOf(who);
      const failed = stripe.failPayout(payout.id);
      await connectNews('payout.failed', failed, who.account.id);
      await connectNews('payout.failed', failed, who.account.id);
      expect(h.mails.filter((m) => m.to === who.user.email && m.subject.includes('returned'))).toHaveLength(1);

      await sweep(new Date('2027-01-01T12:00:00Z'));
      expect(payoutsOf(who)).toHaveLength(1);
      await sweep(new Date('2027-02-01T00:05:00Z'));
      expect(payoutsOf(who).map((p) => p.amount)).toEqual([4000, 4000]);
    });
  });
});
