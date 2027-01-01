/** Payouts that can't go out, and news that got lost on the way. */
import axios from 'axios';
import Stripe from 'stripe';
import { MailService } from '../src/mail/mail.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PushReceiptsService } from '../src/notifications/push-receipts.service';
import { StripeGateway } from '../src/payments/stripe-gateway';
import { RedisService } from '../src/redis/redis.service';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { Harness, stripeError } from './harness';
import { StripeStandIn } from './stripe-stand-in';

let h: Harness;
let orders: any;
let send: (to: string, subject: string, text: string) => Promise<void>;
const mailer = () => h.get(MailService).send as jest.Mock;

beforeAll(async () => {
  h = await Harness.start();
  orders = h.orders;
  send = mailer().getMockImplementation() as typeof send;
});
afterAll(async () => {
  await h.db.query(`DELETE FROM monthly_payouts WHERE month LIKE '2038-%'`);
  await h.stop();
});
afterEach(async () => {
  jest.restoreAllMocks();
  jest.spyOn(h.get(MailService), 'send').mockImplementation(send);
  orders.noPayoutsFrom = Infinity;
  await h.db.query(`UPDATE users SET "stripeAccountId" = NULL, "stripePayoutsEnabled" = false`);
  h.mails.length = 0;
});

const payday = (iso: string) => orders.monthlyHelperPayouts(new Date(iso)) as Promise<void>;
const row = (u: User) => h.db.getRepository(User).findOneByOrFail({ id: u.id });
const to = (u: User) => h.mails.filter((m) => m.to === u.email && m.subject.includes('payout'));
const teamOn = (text: string) => h.mails.filter((m) => m.to === 'team@example.com' && `${m.subject}\n${m.text}`.includes(text));
const paidTo = (u: User) => h.stripe.payouts.filter((p) => p.accountId === u.stripeAccountId).map((p) => p.amount);
const earn = (u: User, cents: number) => h.stripe.balances.set(u.stripeAccountId, cents);

describe('A helper with money due whose payouts Stripe has switched off', () => {
  /** Was paid for a gig, so money of theirs is at Stripe. */
  async function earner(name: string) {
    const helper = await h.user(name);
    await h.completedOrder(await h.user('Rita', false), helper, 40);
    h.mails.length = 0;
    return helper;
  }
  async function switchedOff(cents = 3000) {
    const helper = await earner('Off');
    await h.db.query(`UPDATE users SET "stripePayoutsEnabled" = false WHERE id = $1`, [helper.id]);
    h.stripe.accounts.set(helper.stripeAccountId, { payoutsEnabled: false });
    earn(helper, cents);
    return helper;
  }

  it('they and the team hear of it once, however often the payday runs', async () => {
    const helper = await switchedOff();
    const push = jest.spyOn(h.get(NotificationsService), 'sendToUser');
    for (let i = 0; i < 3; i++) await h.payments.payOutHelpers(new Date('2038-01-01T10:00:00Z'));
    expect(to(helper)).toHaveLength(1);
    expect(to(helper)[0].text).toContain('$30.00');
    expect(teamOn(helper.stripeAccountId)).toHaveLength(1);
    expect(push.mock.calls.filter(([id]) => id === helper.id)).toHaveLength(1);
    expect(paidTo(helper)).toEqual([]);
  });

  it('closed for good by Stripe: nobody is told to fix it or that it will be tried again', async () => {
    const helper = await switchedOff();
    h.stripe.accounts.set(helper.stripeAccountId, { payoutsEnabled: false, review: 'refused' });
    await h.payments.payOutHelpers(new Date('2038-12-01T10:00:00Z'));
    expect(to(helper)).toHaveLength(1);
    expect(to(helper)[0].text).toContain('Stripe has closed payouts for your account');
    expect(to(helper)[0].text).not.toMatch(/try again|what Stripe needs/);
    expect(teamOn(helper.stripeAccountId)[0].text).toContain('refused the account for good');
  });

  it('the team’s mail was down: tried again, and the helper hears once', async () => {
    const helper = await switchedOff();
    mailer().mockImplementation(async (address, subject, text) => {
      if (address === 'team@example.com') throw new Error('mail is down');
      return send(address, subject, text);
    });
    await payday('2038-02-01T10:00:00Z');
    expect(to(helper)).toHaveLength(0);
    mailer().mockImplementation(send);
    await payday('2038-02-01T10:05:00Z');
    await payday('2038-02-01T10:10:00Z');
    expect(to(helper)).toHaveLength(1);
    expect(teamOn(helper.stripeAccountId)).toHaveLength(1);
  });

  it('under $25 nobody is bothered', async () => {
    const helper = await switchedOff(2000);
    await payday('2038-03-01T10:00:00Z');
    expect(to(helper)).toHaveLength(0);
    expect(teamOn(helper.stripeAccountId)).toHaveLength(0);
  });

  it('switched on again without PinGig hearing of it: paid', async () => {
    const helper = await switchedOff();
    h.stripe.accounts.set(helper.stripeAccountId, { payoutsEnabled: true });
    await payday('2038-04-01T10:00:00Z');
    expect(paidTo(helper)).toEqual([3000]);
    expect((await row(helper)).stripePayoutsEnabled).toBe(true);
  });

  it('switched off since PinGig last heard: the refused payout says so to both', async () => {
    const helper = await earner('Late');
    h.stripe.accounts.set(helper.stripeAccountId, { payoutsEnabled: false });
    earn(helper, 3000);
    jest.spyOn(h.stripe, 'createPayout').mockRejectedValue(
      Object.assign(stripeError('StripeInvalidRequestError', 'Payouts are not enabled'), { code: 'payouts_not_allowed' }),
    );
    await payday('2038-05-01T10:00:00Z');
    await payday('2038-05-02T10:00:00Z');
    expect(to(helper)).toHaveLength(1);
    expect(teamOn(helper.stripeAccountId)).toHaveLength(1);
    expect((await row(helper)).stripePayoutsEnabled).toBe(false);
  });
});

describe('A server that is shutting down during the payday', () => {
  it('starts no further payouts once the time to stop is nearly up, and leaves the month for the next server', async () => {
    const [one, two] = [await h.user('One'), await h.user('Two')];
    earn(one, 3000);
    earn(two, 3000);
    const real = h.stripe.createPayout.bind(h.stripe);
    jest.spyOn(h.stripe, 'createPayout').mockImplementation(async (...args) => {
      orders.noPayoutsFrom = Date.now();
      return real(...args);
    });
    await payday('2038-06-01T10:00:00Z');
    expect([...paidTo(one), ...paidTo(two)]).toEqual([3000]);
    orders.noPayoutsFrom = Infinity;
    await payday('2038-06-01T10:05:00Z');
    expect([...paidTo(one), ...paidTo(two)]).toEqual([3000, 3000]);
  });
});

describe('A returned payout whose push arrived and whose mail failed', () => {
  it('the mail follows later, once', async () => {
    const helper = await h.user('Back');
    jest.spyOn(h.get(NotificationsService), 'sendToUser').mockResolvedValue(undefined);
    mailer().mockRejectedValue(new Error('mail is down'));
    const event = { type: 'payout.failed', account: helper.stripeAccountId, data: { object: { id: 'po_gap', amount: 3000 } } };
    expect((await axios.post(`${h.url}/payments/webhook`, event)).status).toBe(200);
    mailer().mockImplementation(send);
    await orders.retryMails();
    await orders.retryMails();
    expect(to(helper).map((m) => m.subject)).toEqual(['Your PinGig payout was returned']);
    expect(to(helper)[0].text).toContain('returned your payout of $30.00');
  });
});

describe('A Redis that takes a command and never answers', () => {
  it('does not hold up whoever sent a push', async () => {
    jest.spyOn(h.get(RedisService).getClient(), 'zAdd').mockReturnValue(new Promise<number>(() => undefined) as any);
    let timer: NodeJS.Timeout;
    const done = await Promise.race([
      h.get(PushReceiptsService).expect([{ to: 'ExponentPushToken[x]' }], [{ status: 'ok', id: 'r1' }]).then(() => true),
      new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), 4000))),
    ]);
    clearTimeout(timer);
    expect(done).toBe(true);
  });
});

describe('The same report sent several times at once', () => {
  it('is saved and mailed once', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const body = { reportedUserId: ben.id, reason: 'SPAM', details: 'again and again' };
    const answers = await Promise.all([1, 2, 3, 4, 5].map(() => h.http('POST', '/reports', { as: ann, body })));
    expect(new Set(answers.map((a) => a.body.reportId)).size).toBe(1);
    const [{ count }] = await h.db.query(`SELECT count(*)::int AS count FROM reports WHERE "reporterId" = $1`, [ann.id]);
    expect(count).toBe(1);
  });
});

describe('A helper whose Stripe account is gone', () => {
  const stripe = new StripeStandIn();
  let fake: unknown;

  beforeAll(async () => {
    await stripe.start();
    const gateway = new StripeGateway('sk_unit_test', 'whsec_a', 'whsec_b');
    (gateway as any).stripe = new Stripe('sk_unit_test', {
      host: '127.0.0.1',
      port: stripe.port,
      protocol: 'http',
      maxNetworkRetries: 0,
    });
    fake = (h.payments as any).gateway;
    (h.payments as any).gateway = gateway;
  });
  afterAll(async () => {
    (h.payments as any).gateway = fake;
    await stripe.stop();
  });

  async function orphaned() {
    const person = await h.user('Gone', false);
    await h.payments.startOnboarding(person);
    const old = (await row(person)).stripeAccountId;
    await h.db.query(`UPDATE users SET "stripePayoutsEnabled" = true WHERE id = $1`, [person.id]);
    stripe.accounts.delete(old);
    return { person, old };
  }

  it('payday: they and the team hear once that payouts must be set up again, and it is no failure', async () => {
    const { person, old } = await orphaned();
    const push = jest.spyOn(h.get(NotificationsService), 'sendToUser');
    for (const day of ['2038-07-01T10:00:00Z', '2038-08-01T10:00:00Z']) {
      expect(await h.payments.payOutHelpers(new Date(day))).toMatchObject({ failed: 0, paid: 0 });
    }
    expect((await row(person)).stripePayoutsEnabled).toBe(false);
    expect(to(person)).toHaveLength(1);
    expect(push.mock.calls.filter(([id]) => id === person.id)).toHaveLength(1);
    await h.payments.startOnboarding(await row(person));
    expect(teamOn(old)).toHaveLength(1);
    expect(to(person)).toHaveLength(1);
  });

  it('payday: tried again while the team can’t be told', async () => {
    const { person, old } = await orphaned();
    mailer().mockRejectedValue(new Error('mail is down'));
    expect(await h.payments.payOutHelpers(new Date('2038-10-01T10:00:00Z'))).toMatchObject({ failed: 1 });
    mailer().mockImplementation(send);
    expect(await h.payments.payOutHelpers(new Date('2038-10-01T10:05:00Z'))).toMatchObject({ failed: 0 });
    expect(teamOn(old)).toHaveLength(1);
    expect(to(person)).toHaveLength(1);
  });

  it('money for a later gig waits, and goes to the new account once that is ready', async () => {
    const requester = await h.user('Rita', false);
    const { person, old } = await orphaned();
    const { id } = await h.orders.createOrder(requester.id, { title: 'Carry boxes', rewardAmount: 40, latitude: 40.8, longitude: -73.9 });
    await h.payments.preparePayment(await h.order(id), requester);
    const paid = stripe.signed('payment_intent.succeeded', stripe.pay((await h.order(id)).paymentIntentId), 'whsec_a');
    await h.payments.handleWebhook(Buffer.from(paid.payload), paid.signature);
    await orders.acceptOrder(id, person.id);
    const order = await h.order(id);
    await h.payments.payOutHelpers(new Date('2038-11-01T10:00:00Z'));
    await h.set(order.id, { doneAt: new Date(Date.now() - 73 * 3_600_000) });
    await orders.payUnansweredOrders();
    expect((await h.order(order.id)).paymentStatus).toBe('PAID');
    await h.payments.startOnboarding(await row(person));
    const fresh = (await row(person)).stripeAccountId;
    stripe.accounts.get(fresh).payouts_enabled = true;
    await orders.payUnansweredOrders();
    await orders.payUnansweredOrders();
    expect((await h.order(order.id)).paymentStatus).toBe('PAID_OUT');
    expect(stripe.transfers.filter((t) => t.metadata.orderId === order.id).map((t) => t.destination)).toEqual([fresh]);
    expect(fresh).not.toBe(old);
  });

  /** A paid gig whose helper then lost their Stripe account, or its transfers. */
  async function heldFor(lost: 'account' | 'transfers') {
    const requester = await h.user('Rita', false);
    const person = await h.user('Gone', false);
    await h.payments.startOnboarding(person);
    const old = (await row(person)).stripeAccountId;
    await h.db.query(`UPDATE users SET "stripePayoutsEnabled" = true WHERE id = $1`, [person.id]);
    const { id } = await h.orders.createOrder(requester.id, { title: 'Carry boxes', rewardAmount: 40, latitude: 40.8, longitude: -73.9 });
    await h.payments.preparePayment(await h.order(id), requester);
    const paid = stripe.signed('payment_intent.succeeded', stripe.pay((await h.order(id)).paymentIntentId), 'whsec_a');
    await h.payments.handleWebhook(Buffer.from(paid.payload), paid.signature);
    await orders.acceptOrder(id, person.id);
    if (lost === 'account') stripe.accounts.delete(old);
    else stripe.accounts.get(old).refusesTransfers = true;
    const sent = () => stripe.transfers.filter((t) => t.metadata.orderId === id).map((t) => t.destination);
    /** What the helper does about it */
    const fix = async () => {
      if (lost === 'transfers') return void (stripe.accounts.get(old).refusesTransfers = false);
      await h.payments.startOnboarding(await row(person));
      stripe.accounts.get((await row(person)).stripeAccountId).payouts_enabled = true;
    };
    return { id, requester, person, old, sent, fix };
  }
  const PLAIN = {
    account: /Your helper has to set up payouts again/,
    // Their account is there: nothing to set up again
    transfers: /Stripe can’t send money to your helper’s payout account/,
  };

  describe.each(['account', 'transfers'] as const)('lost %s, with the reward held', (lost) => {
    it('confirming says why in plain words, tells the helper once, and pays once they have', async () => {
      const gig = await heldFor(lost);
      const push = jest.spyOn(h.get(NotificationsService), 'sendToUser');
      push.mockClear();
      for (let i = 0; i < 2; i++) {
        const r = await h.http('POST', `/orders/${gig.id}/complete`, { as: gig.requester });
        expect([r.status, r.body.message]).toEqual([400, expect.stringMatching(PLAIN[lost])]);
      }
      expect(push.mock.calls.filter(([id]) => id === gig.person.id)).toHaveLength(1);
      expect(to(gig.person)).toHaveLength(1);
      expect(await h.order(gig.id)).toMatchObject({ status: 'ACCEPTED', paymentStatus: 'PAID' });
      await gig.fix();
      expect((await h.http('POST', `/orders/${gig.id}/complete`, { as: gig.requester })).status).toBe(201);
      expect(gig.sent()).toEqual([(await row(gig.person)).stripeAccountId]);
    });

    it('the payment 72 hours after "done" tells the helper, and goes through later', async () => {
      const gig = await heldFor(lost);
      await h.set(gig.id, { doneAt: new Date(Date.now() - 73 * 3_600_000) });
      await orders.payUnansweredOrders();
      await orders.payUnansweredOrders();
      expect(to(gig.person).filter((m) => /set up payouts|Stripe/i.test(JSON.stringify(m)))).toHaveLength(1);
      await gig.fix();
      await orders.payUnansweredOrders();
      await orders.payUnansweredOrders();
      expect((await h.order(gig.id)).paymentStatus).toBe('PAID_OUT');
      expect(gig.sent()).toHaveLength(1);
    });

    it('a dispute settled for the helper tells the team so, and can be settled later', async () => {
      const gig = await heldFor(lost);
      await h.set(gig.id, { disputedAt: new Date() });
      await expect(orders.resolveDispute(gig.id, 'payout')).rejects.toThrow(
        /^(The helper's Stripe account is gone|Stripe can't send money to the helper's account).* The reward is still held\./,
      );
      expect(to(gig.person).filter((m) => /set up payouts|Stripe/i.test(JSON.stringify(m)))).toHaveLength(1);
      await gig.fix();
      await orders.resolveDispute(gig.id, 'payout');
      expect((await h.order(gig.id)).paymentStatus).toBe('PAID_OUT');
      expect(gig.sent()).toHaveLength(1);
    });
  });

  it('can set up payouts again, and the team hears which account it was', async () => {
    const { person, old } = await orphaned();
    const status = await h.http('GET', '/payments/connect/status', { as: person });
    expect(status.body).toMatchObject({ connected: false, payoutsEnabled: false });
    expect((await row(person)).stripePayoutsEnabled).toBe(false);
    const r = await h.http('POST', '/payments/connect/onboard', { as: person });
    expect(r.status).toBe(200);
    const fresh = (await row(person)).stripeAccountId;
    expect(fresh).not.toBe(old);
    expect(r.body.url).toContain(fresh);
    expect(teamOn(old)).toHaveLength(1);
  });

  it('keeps the old account while the team can’t be told', async () => {
    const { person, old } = await orphaned();
    mailer().mockRejectedValue(new Error('mail is down'));
    await expect(h.payments.startOnboarding(await row(person))).rejects.toThrow('mail is down');
    expect((await row(person)).stripeAccountId).toBe(old);
  });

  it('keeps the account when Stripe only has trouble', async () => {
    const { person, old } = await orphaned();
    const accounts = stripe.accounts.size;
    stripe.trouble.push({ route: 'GET /v1/accounts/:id', status: 500 });
    await expect(h.payments.startOnboarding(await row(person))).rejects.toThrow();
    stripe.trouble.push({ route: 'GET /v1/accounts/:id', status: 429 });
    await expect(h.payments.startOnboarding(await row(person))).rejects.toThrow();
    await stripe.stop();
    await expect(h.payments.startOnboarding(await row(person))).rejects.toThrow();
    await stripe.start();
    (h.payments as any).gateway.stripe = new Stripe('sk_unit_test', { host: '127.0.0.1', port: stripe.port, protocol: 'http' });
    expect((await row(person)).stripeAccountId).toBe(old);
    expect(stripe.accounts.size).toBe(accounts);
  });
});

describe('A helper who deletes their account while the payday is on them', () => {
  async function deletesMidRun(cents: number) {
    const helper = await h.user('Gone');
    await h.completedOrder(await h.user('Rita', false), helper, 40);
    const account = (await row(helper)).stripeAccountId;
    h.mails.length = 0;
    earn(await row(helper), cents);
    const balance = h.stripe.getAvailableBalanceCents.bind(h.stripe);
    jest.spyOn(h.stripe, 'getAvailableBalanceCents').mockImplementationOnce(async (id) => {
      await h.get(UsersService).deleteAccount(helper.id);
      return balance(id);
    });
    const paid = () => h.stripe.payouts.filter((p) => p.accountId === account).map((p) => p.amount);
    return { helper, paid };
  }

  it('what is due still reaches their bank, once, and nobody writes to them', async () => {
    const { helper, paid } = await deletesMidRun(3000);
    const push = jest.spyOn(h.get(NotificationsService), 'sendToUser');
    await h.payments.payOutHelpers(new Date('2038-06-01T10:00:00Z'));
    await h.payments.payOutHelpers(new Date('2038-06-01T10:05:00Z'));
    expect(paid()).toEqual([3000]);
    expect(to(helper)).toHaveLength(0);
    // The push goes nowhere: deleting cleared their token
    expect((await row(helper)).expoPushToken).toBeNull();
    push.mockRestore();
  });

  it('under the minimum it is left for the next run, which pays it all', async () => {
    const { paid } = await deletesMidRun(500);
    await h.payments.payOutHelpers(new Date('2038-07-01T10:00:00Z'));
    expect(paid()).toEqual([]);
    await h.payments.payOutHelpers(new Date('2038-08-01T10:00:00Z'));
    expect(paid()).toEqual([500]);
  });
});
