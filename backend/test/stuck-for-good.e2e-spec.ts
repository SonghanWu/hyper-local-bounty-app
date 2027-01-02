/** Work the server does by itself, when one part of it fails every time. */
import { MailService } from '../src/mail/mail.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { Order, OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness, HOUR, stripeError } from './harness';

let h: Harness;
let orders: any;
let ann: User;
let ben: User;

beforeAll(async () => {
  h = await Harness.start();
  orders = h.orders;
});
afterAll(() => h.stop());

beforeEach(async () => {
  [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
});

let send: (to: string, subject: string, text: string) => Promise<void>;
/** The harness's stand-in for mail, to break and mend. */
const mailer = () => h.get(MailService).send as jest.Mock;
beforeAll(() => (send = mailer().getMockImplementation() as typeof send));

afterEach(async () => {
  // restoreAllMocks would also take the stand-in away, so it is put back
  jest.restoreAllMocks();
  jest.spyOn(h.get(MailService), 'send').mockImplementation(send);
  // What a test leaves broken must not take part in the next one
  await h.db.query(`UPDATE orders SET status = 'CANCELLED', "unsentTeamMail" = NULL WHERE status IN ('PENDING', 'ACCEPTED')`);
  await h.db.query(`UPDATE users SET "stripePayoutsEnabled" = false`);
  h.mails.length = 0;
});

const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const teamAbout = (order: Order) =>
  h.mails.filter((m) => m.to === 'team@example.com' && `${m.subject}\n${m.text}`.includes(order.id));
const times = async (n: number, work: () => Promise<unknown>) => {
  for (let i = 0; i < n; i++) await work();
};
/** The team's mail cannot be sent until the returned function is called. */
function teamMailDown() {
  const spy = mailer();
  spy.mockImplementation(async (to: string, subject: string, text: string) => {
    if (to === 'team@example.com') throw new Error('mail is down');
    return send(to, subject, text);
  });
  return () => spy.mockImplementation(send);
}
/** Stripe says no to refunds or transfers for this gig, every time. */
function refuse(call: 'refundPaymentIntent' | 'createTransfer', orderId: () => string) {
  const real = (h.stripe[call] as any).bind(h.stripe);
  return jest.spyOn(h.stripe, call).mockImplementation((async (...args: any[]) => {
    const id = call === 'createTransfer' ? args[0].orderId : args[1];
    if (id === orderId()) throw stripeError('StripeInvalidRequestError', 'Stripe refuses this one');
    return real(...args);
  }) as any);
}

async function cancelDue(hours = 49) {
  const order = await h.acceptedOrder(ann, ben);
  await h.orders.cancelOrder(order.id, ann.id);
  await h.set(order.id, { cancelRequestedAt: ago(hours) });
  return h.order(order.id);
}
async function payDue(hours = 73) {
  const order = await h.acceptedOrder(ann, ben);
  await h.orders.markDone(order.id, ben.id);
  await h.set(order.id, { doneAt: ago(hours) });
  return h.order(order.id);
}

describe('A refund after 48 silent hours that Stripe refuses for good', () => {
  it('does not keep the other gigs from being refunded, and heals when Stripe gives in', async () => {
    const stuck = await cancelDue(200);
    const other = await cancelDue();
    const no = refuse('refundPaymentIntent', () => stuck.id);
    await times(5, () => h.orders.expireCancelRequests());
    expect((await h.order(other.id)).status).toBe(OrderStatus.CANCELLED);
    expect((await h.order(stuck.id)).status).toBe(OrderStatus.ACCEPTED);
    no.mockRestore();
    await times(2, () => h.orders.expireCancelRequests());
    expect((await h.order(stuck.id)).status).toBe(OrderStatus.CANCELLED);
    expect(h.refundsFor(stuck)).toHaveLength(1);
  });

  it('reaches the team, once', async () => {
    const stuck = await cancelDue();
    refuse('refundPaymentIntent', () => stuck.id);
    h.mails.length = 0;
    await times(5, () => h.orders.expireCancelRequests());
    expect(teamAbout(stuck)).toHaveLength(1);
  });

  it('after a confirmation whose answer was lost: the gig is completed, so nobody has to settle it', async () => {
    const order = await cancelDue(1);
    const transfer = h.stripe.createTransfer.bind(h.stripe);
    jest.spyOn(h.stripe, 'createTransfer').mockImplementationOnce(async (args) => {
      await transfer(args);
      throw stripeError('StripeConnectionError');
    });
    await expect(h.orders.completeOrder(order.id, ann.id)).rejects.toThrow();
    await h.set(order.id, { cancelRequestedAt: ago(49) });
    h.mails.length = 0;
    await times(3, () => h.orders.expireCancelRequests());
    expect(h.refundsFor(order)).toHaveLength(0);
    expect(h.transfersFor(order)).toHaveLength(1);
    expect((await h.order(order.id)).status).toBe(OrderStatus.COMPLETED);
    expect(teamAbout(order)).toHaveLength(0);
  });
});

describe('A payment after 72 silent hours that Stripe refuses for good', () => {
  it('mails the team once over many runs, pays the others, and heals by itself', async () => {
    const stuck = await payDue(200);
    const other = await payDue();
    const no = refuse('createTransfer', () => stuck.id);
    h.mails.length = 0;
    await times(10, () => h.orders.payUnansweredOrders());
    expect((await h.order(other.id)).status).toBe(OrderStatus.COMPLETED);
    expect(teamAbout(stuck)).toHaveLength(1);
    no.mockRestore();
    await times(2, () => h.orders.payUnansweredOrders());
    expect((await h.order(stuck.id)).status).toBe(OrderStatus.COMPLETED);
    expect(h.transfersFor(stuck)).toHaveLength(1);
  });

  it('still reaches the team when mail was down the first time', async () => {
    const stuck = await payDue();
    refuse('createTransfer', () => stuck.id);
    const up = teamMailDown();
    await h.orders.payUnansweredOrders();
    up();
    h.mails.length = 0;
    await times(5, () => h.orders.payUnansweredOrders());
    expect(teamAbout(stuck)).toHaveLength(1);
  });
});

describe('A dispute that cannot be settled', () => {
  async function disputed(marker: string) {
    const order = await h.disputedOrder(ann, ben);
    await h.set(order.id, { acceptedAt: ago(48) });
    await h.say(order, ben, marker);
    return h.order(order.id);
  }

  it('a ruling Stripe refuses: told to the team once, others are settled, the team can decide the other way', async () => {
    const stuck = await disputed('[fake:refund]');
    const other = await disputed('[fake:refund]');
    refuse('refundPaymentIntent', () => stuck.id);
    h.mails.length = 0;
    await times(10, () => h.orders.settleDisputes());
    expect((await h.order(other.id)).status).toBe(OrderStatus.CANCELLED);
    expect(teamAbout(stuck)).toHaveLength(1);
    await h.orders.resolveDispute(stuck.id, 'payout');
    expect((await h.order(stuck.id)).status).toBe(OrderStatus.COMPLETED);
    expect(h.mails.filter((m) => m.to === ann.email && m.text.includes('paid the helper'))).toHaveLength(1);
  });

  it('a failing review still reaches the team when mail was down the first time', async () => {
    const stuck = await disputed('[fake:refund]');
    refuse('refundPaymentIntent', () => stuck.id);
    const up = teamMailDown();
    await h.orders.settleDisputes();
    up();
    h.mails.length = 0;
    await times(5, () => h.orders.settleDisputes());
    expect(teamAbout(stuck)).toHaveLength(1);
  });

  it('the server stopped after the money moved, before the gig was marked reviewed: judged and paid once', async () => {
    const order = await disputed('[fake:payout]');
    const judged = jest.spyOn(orders.disputeJudge, 'judge');
    // Nothing after the decision happens: no messages, no mark
    jest.spyOn(orders, 'notifyOrderUpdate').mockImplementationOnce(async () => undefined);
    await h.orders.settleDisputes();
    await h.set(order.id, { aiReviewedAt: null, aiClaimedAt: ago(2) });
    await h.orders.settleDisputes();
    expect(judged).toHaveBeenCalledTimes(1);
    expect(h.transfersFor(order)).toHaveLength(1);
    const mine = (await h.http('GET', '/orders/my-orders', { as: ann })).body;
    expect(JSON.stringify(mine)).toContain('"COMPLETED"');
  });
});

describe('Paying the helper again after a chargeback we won, refused for good', () => {
  async function won() {
    const order = await h.completedOrder(ann, ben);
    const dispute = { id: `du_${order.id.replace(/-/g, '').slice(0, 24)}`, payment_intent: order.paymentIntentId };
    await h.webhook('charge.dispute.created', { ...dispute, status: 'needs_response' });
    h.mails.length = 0;
    return { order, deliver: () => h.webhook('charge.dispute.closed', { ...dispute, status: 'won' }) };
  }

  it('the team hears that the helper is still waiting for the money', async () => {
    const { order, deliver } = await won();
    refuse('createTransfer', () => order.id);
    // Stripe tries for three days, then gives up
    await times(8, deliver);
    await h.orders.retryTeamMails();
    expect(teamAbout(order).length).toBeGreaterThan(0);
  });

  it('a refusal that passes: Stripe’s next try pays the helper once', async () => {
    const { order, deliver } = await won();
    const no = refuse('createTransfer', () => order.id);
    expect(await deliver()).toBeGreaterThanOrEqual(400);
    no.mockRestore();
    expect(await deliver()).toBeLessThan(300);
    expect(await deliver()).toBeLessThan(300);
    expect(h.transfersFor(order)).toHaveLength(2);
    expect((await h.order(order.id)).chargebackAt).toBeNull();
  });
});

describe('A payment that lands after the requester cancelled, its refund refused for good', () => {
  it('the team hears that the requester was charged and not refunded', async () => {
    const { id } = await h.orders.createOrder(ann.id, { title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
    await h.payments.preparePayment(await h.order(id), ann);
    const { paymentIntentId } = await h.order(id);
    await h.orders.cancelOrder(id, ann.id);
    refuse('refundPaymentIntent', () => id);
    h.mails.length = 0;
    await times(8, () => h.webhook('payment_intent.succeeded', { id: paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } }));
    await h.orders.retryTeamMails();
    expect(teamAbout(await h.order(id)).length).toBeGreaterThan(0);
  });
});

it('a requester who is charged just after cancelling reads once that the money comes back', async () => {
  const { id } = await h.orders.createOrder(ann.id, { title: 'Carry chairs', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
  await h.payments.preparePayment(await h.order(id), ann);
  const { paymentIntentId } = await h.order(id);
  await h.orders.cancelOrder(id, ann.id);
  h.mails.length = 0;
  await times(3, () => h.webhook('payment_intent.succeeded', { id: paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } }));
  await new Promise((r) => setTimeout(r, 100));
  expect((await h.order(id)).paymentStatus).toBe('REFUNDED');
  expect(h.mails.filter((m) => m.to === ann.email).map((m) => m.text)).toEqual([
    expect.stringContaining('the full $20.00 is on its way back'),
  ]);
});

describe('A push that fails for one person', () => {
  it('the other person is still told, and the gig is paid', async () => {
    const order = await payDue();
    const push = jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async (userId) => {
      if (userId === ben.id) throw new Error('DeviceNotRegistered');
    });
    await h.orders.payUnansweredOrders();
    expect((await h.order(order.id)).status).toBe(OrderStatus.COMPLETED);
    expect(push.mock.calls.map(([to]) => to).sort()).toEqual([ann.id, ben.id].sort());
  });
});

describe('Monthly payouts that keep failing', () => {
  const payday = (iso: string) => orders.monthlyHelperPayouts(new Date(iso)) as Promise<void>;
  const paidTo = (u: User) => h.stripe.payouts.filter((p) => p.accountId === u.stripeAccountId).map((p) => p.amount);
  const earn = (u: User, cents: number) =>
    h.stripe.balances.set(u.stripeAccountId, (h.stripe.balances.get(u.stripeAccountId) ?? 0) + cents);
  function closed(u: User) {
    const real = h.stripe.createPayout.bind(h.stripe);
    return jest.spyOn(h.stripe, 'createPayout').mockImplementation(async (account, amount, key) => {
      if (account === u.stripeAccountId) throw stripeError('StripeInvalidRequestError', 'No bank account');
      return real(account, amount, key);
    });
  }
  const errors = () => h.teamMails('Monthly payouts had errors');

  it('for months: the others are paid every month, the team hears of the first and the last try, and it heals', async () => {
    const [bad, good] = [await h.user('Bad'), await h.user('Good')];
    earn(bad, 3000);
    const no = closed(bad);
    for (const month of ['2033-01', '2033-02', '2033-03']) {
      earn(good, 3000);
      await times(5, () => payday(`${month}-01T10:00:00Z`));
      await times(5, () => payday(`${month}-02T10:00:00Z`));
    }
    expect(paidTo(good)).toEqual([3000, 3000, 3000]);
    expect(errors()).toHaveLength(6);
    no.mockRestore();
    await payday('2033-04-01T10:00:00Z');
    expect(paidTo(bad)).toEqual([3000]);
  });

  it('the team still hears of them when mail was down at the first failure', async () => {
    const bad = await h.user('Bad');
    earn(bad, 3000);
    closed(bad);
    const up = teamMailDown();
    await payday('2033-05-01T00:05:00Z');
    up();
    h.mails.length = 0;
    await times(5, () => payday('2033-05-01T10:00:00Z'));
    expect(errors()).toHaveLength(1);
    await times(5, () => payday('2033-05-02T10:00:00Z'));
    expect(errors()).toHaveLength(2);
  });

  it('a balance below zero is left alone, raises no alarm, and later earnings make up for it', async () => {
    const owing = await h.user('Owe');
    earn(owing, -1700);
    await payday('2033-06-01T10:00:00Z');
    earn(owing, 3000);
    await payday('2033-07-01T10:00:00Z');
    expect(paidTo(owing)).toEqual([]);
    expect(errors()).toHaveLength(0);
    earn(owing, 1700);
    await payday('2033-08-01T10:00:00Z');
    expect(paidTo(owing)).toEqual([3000]);
  });

  it('a helper who deleted the account while payouts failed still gets a small balance later', async () => {
    const gone = await h.user('Gone');
    earn(gone, 500);
    await h.db.query(`UPDATE users SET "deletedAt" = now() WHERE id = $1`, [gone.id]);
    const no = closed(gone);
    await payday('2033-09-01T10:00:00Z');
    await payday('2033-10-01T10:00:00Z');
    expect(paidTo(gone)).toEqual([]);
    no.mockRestore();
    await payday('2033-11-01T10:00:00Z');
    expect(paidTo(gone)).toEqual([500]);
  });
});
