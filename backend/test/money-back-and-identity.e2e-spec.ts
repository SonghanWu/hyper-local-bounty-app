import { randomUUID } from 'crypto';
import axios from 'axios';
import * as bcrypt from 'bcrypt';
import { NotificationsService } from '../src/notifications/notifications.service';
import { OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

let h: Harness;
let requester: User;
let helper: User;
let pushes: string[];

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async (to) => {
    pushes.push(to);
  });
});
afterAll(() => h.stop());
beforeEach(async () => {
  requester = await h.user('Ann', false);
  helper = await h.user('Ben');
  h.mails.length = 0;
  pushes = [];
});

const later = () => new Promise((r) => setTimeout(r, 200));
const sweep = (date: string) => (h.orders as any).monthlyHelperPayouts(new Date(date));
const payoutsTo = (user: User) =>
  h.stripe.payouts.filter((p) => p.accountId === user.stripeAccountId).map((p) => p.amount);
const mailsTo = (user: User) => h.mails.filter((m) => m.to === user.email);
/** An event about a helper's own Stripe account names that account. */
const accountEvent = async (type: string, account: string, object: Record<string, unknown>) =>
  (await axios.post(`${h.url}/payments/webhook`, { type, account, data: { object } }, { validateStatus: () => true }))
    .status;
/** The bank sends a withdrawal back: Stripe returns it to the balance and tells us. */
const bankReturns = (user: User, amount: number) => {
  h.stripe.balances.set(user.stripeAccountId, amount);
  return accountEvent('payout.failed', user.stripeAccountId, {
    id: `po_${randomUUID()}`,
    amount,
    currency: 'usd',
    status: 'failed',
    failure_code: 'account_closed',
  });
};

describe('A bank returns a helper’s withdrawal', () => {
  it('the helper is told', async () => {
    await h.completedOrder(requester, helper, 40);
    await sweep('2028-01-01T00:00:00Z');
    expect(payoutsTo(helper)).toEqual([3400]);
    await later();
    h.mails.length = 0;
    pushes = [];

    expect(await bankReturns(helper, 3400)).toBe(200);
    await later();
    const told = pushes.filter((to) => to === helper.id).length + mailsTo(helper).length;
    expect(told).toBeGreaterThan(0);
  });

  it('the money is sent again on the next 1st, and the gig stays paid', async () => {
    const order = await h.completedOrder(requester, helper, 40);
    await sweep('2028-02-01T00:00:00Z');
    await bankReturns(helper, 3400);
    await sweep('2028-03-01T00:00:00Z');
    expect(payoutsTo(helper)).toEqual([3400, 3400]);
    expect((await h.order(order.id)).paymentStatus).toBe(OrderPaymentStatus.PAID_OUT);
  });
});

describe('Events from Stripe', () => {
  it('about things we do not know are accepted and change nothing', async () => {
    const nothing = { id: 'x_unknown', payment_intent: `pi_${randomUUID()}` };
    for (const type of ['refund.failed', 'charge.refunded', 'charge.dispute.created', 'charge.dispute.closed']) {
      expect(await h.webhook(type, { ...nothing, status: 'won', refunded: true })).toBe(200);
    }
    expect(await h.webhook('refund.failed', { id: 're_no_payment', payment_intent: null })).toBe(200);
    expect(await h.webhook('payment_intent.succeeded', { id: 'pi_x', metadata: { orderId: randomUUID() } })).toBe(200);
    expect(await h.webhook('account.updated', { id: 'acct_unknown', payouts_enabled: true })).toBe(200);
    expect(await accountEvent('payout.failed', 'acct_unknown', { id: 'po_x', amount: 100 })).toBe(200);
    expect(await h.webhook('something.new', {})).toBe(200);
    await later();
    expect(h.mails).toEqual([]);
    expect(pushes).toEqual([]);
  });

  it('a refund reported twice, then a late "paid", tells each person once', async () => {
    const order = await h.acceptedOrder(requester, helper);
    await later();
    h.mails.length = 0;
    const refund = { id: `ch_${order.id}`, payment_intent: order.paymentIntentId, refunded: true };
    await h.webhook('charge.refunded', refund);
    await h.webhook('charge.refunded', refund);
    await h.webhook('payment_intent.succeeded', { id: order.paymentIntentId, metadata: { orderId: order.id } });
    await later();

    expect(mailsTo(requester)).toHaveLength(1);
    expect(mailsTo(helper)).toHaveLength(1);
    expect(await h.order(order.id)).toMatchObject({
      status: OrderStatus.CANCELLED,
      paymentStatus: OrderPaymentStatus.REFUNDED,
    });
  });
});

const PASSWORD = 'Passw0rd1';
const register = (extra: Record<string, unknown>) =>
  h.http('POST', '/auth/register', {
    body: { email: `${randomUUID().slice(0, 8)}@example.org`, password: PASSWORD, name: 'Nia', ...extra },
  });
const login = (identifier: string, password = PASSWORD) =>
  h.http('POST', '/auth/login', { body: { identifier, password } });
/** A fresh made-up US number in the range reserved for fiction. */
let line = 100;
const number = () => `212555${String(line++).padStart(4, '0')}`;

describe('One phone number, one account', () => {
  it.each([
    ['spaces', (n: string) => `+1 ${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}`],
    ['brackets and a dash', (n: string) => `+1 (${n.slice(0, 3)}) ${n.slice(3, 6)}-${n.slice(6)}`],
  ])('the same number written with %s is taken', async (_, written) => {
    const n = number();
    expect((await register({ phone: `+1${n}` })).status).toBe(201);
    expect((await register({ phone: written(n) })).status).toBe(409);
  });

  it('logs in with the number typed with a space after it', async () => {
    const phone = `+1${number()}`;
    expect((await register({ phone })).status).toBe(201);
    expect((await login(`${phone} `)).status).toBe(201);
  });
});

describe('One phone number with and without its country code', () => {
  const american = () => `${212 + Math.floor(Math.random() * 700)}5${Math.floor(1e5 + Math.random() * 9e5)}`.replace(/^(...)(......)$/, '$12$2');

  it('an American number is one account, and logs in, with or without +1', async () => {
    for (const stored of ['', '+1', '1']) {
      const n = american();
      expect(n).toMatch(/^[2-9]\d{2}[2-9]\d{6}$/);
      expect((await register({ phone: stored + n })).status).toBe(201);
      for (const typed of [n, `+1 ${n}`, `1-${n.slice(0, 3)}-${n.slice(3)}`, `001${n}`]) {
        expect((await login(typed)).status).toBe(201);
        expect((await register({ phone: typed })).status).toBe(409);
      }
    }
  });

  it('a foreign number is the same with 00 as with +, and no other', async () => {
    const n = `4479${Math.floor(1e7 + Math.random() * 9e7)}`;
    expect((await register({ phone: `+${n}` })).status).toBe(201);
    expect((await login(`00${n}`)).status).toBe(201);
    expect((await register({ phone: `00 ${n}` })).status).toBe(409);
    expect((await login(`+1${n}`)).status).toBe(401);
  });
});

describe('One email address, one account', () => {
  it('capitals and spaces make no difference to signing up or logging in', async () => {
    const email = `mia.${randomUUID().slice(0, 8)}@example.org`;
    const typed = `  ${email.toUpperCase()} `;
    expect((await register({ email: typed })).status).toBe(201);
    expect((await register({ email, password: 'S0meoneElse' })).status).toBe(409);
    expect((await login(typed)).status).toBe(201);
  });

  it('a sign-up sent again right away is the same account; later, or once verified, the address is taken', async () => {
    const email = `ivy.${randomUUID().slice(0, 8)}@example.org`;
    const first = await register({ email });
    const again = await register({ email });
    expect([again.status, again.body.user.id]).toEqual([201, first.body.user.id]);
    const users = h.db.getRepository(User);
    await users.update(first.body.user.id, { createdAt: new Date(Date.now() - 16 * 60_000) });
    expect((await register({ email })).status).toBe(409);
    await users.update(first.body.user.id, { createdAt: new Date(), emailVerified: true });
    expect((await register({ email })).status).toBe(409);
  });

  it('an older account saved with capitals can log in after a password reset', async () => {
    const email = `Jo.${randomUUID().slice(0, 8)}@Example.org`;
    await h.user('Jo', false, { email, password: await bcrypt.hash(PASSWORD, 10) });
    const typed = email.toLowerCase();

    await h.http('POST', '/auth/forgot-password', { body: { email: typed } });
    const code = h.mails.at(-1).text.match(/code is (\d+)/)[1];
    const reset = await h.http('POST', '/auth/reset-password', {
      body: { email: typed, code, newPassword: 'N3wPassword' },
    });
    expect(reset.status).toBe(200);
    expect((await login(typed, 'N3wPassword')).status).toBe(201);
  });
});
