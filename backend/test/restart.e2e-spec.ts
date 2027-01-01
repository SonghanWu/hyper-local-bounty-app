import { allTold } from '../src/common/before-leaving';
import { ChatService } from '../src/chat/chat.service';
import { MailService } from '../src/mail/mail.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { secondServer } from './two-servers';
import { Harness } from './harness';

// Stopping and starting servers takes a while
jest.setTimeout(30_000);

/** A deploy stops the server between the commit and the telling. */
const pause = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

/** Holds the first call until released, and notes what did get out. */
function heldSend(service: object, method: string) {
  // The harness mocks some already: spyOn gives that same mock back
  const real = (service as any)[method].getMockImplementation?.() ?? (service as any)[method];
  const out: unknown[][] = [];
  let release: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const spy = jest.spyOn(service as any, method).mockImplementation(async (...args: unknown[]) => {
    await gate;
    out.push(args);
    return real?.apply(service, args);
  });
  return { out, spy, release: () => release() };
}

describe('A graceful stop waits for what is being told', () => {
  let h: Harness;
  let stopped: boolean;
  beforeEach(async () => {
    h = await Harness.start();
    stopped = false;
  });
  afterEach(async () => {
    if (!stopped) await h.stop();
    jest.restoreAllMocks();
  });

  async function stopWhileHeld(send: ReturnType<typeof heldSend>) {
    await pause();
    expect(send.spy).toHaveBeenCalled();
    let left = false;
    const leaving = h.stop().then(() => (left = true));
    stopped = true;
    await pause(1000);
    const leftEarly = left;
    send.release();
    await leaving;
    expect(leftEarly).toBe(false);
    expect(send.out).toHaveLength(1);
  }

  it('the mail about a late payment that is refunded', async () => {
    const requester = await h.user('Rita', false);
    const where = { latitude: 59.33, longitude: 18.06, address: 'Main Street 1' };
    const order = await h.orders.createOrder(requester.id, { title: 'Carry boxes', description: 'Two boxes', rewardAmount: 20, ...where } as any);
    const full = await h.order(order.id);
    await h.orders.cancelOrder(order.id, requester.id);
    await pause();
    const mail = heldSend(h.get(MailService), 'send');
    await h.webhook('payment_intent.succeeded', { id: full.paymentIntentId, latest_charge: `ch_${order.id}`, metadata: { orderId: order.id } });
    await stopWhileHeld(mail);
  });

  it('the mail that a password was changed, for whoever did not do it', async () => {
    const ann = await h.user('Ann', false);
    const mail = heldSend(h.get(MailService), 'send');
    h.get(MailService).passwordChanged(ann);
    await stopWhileHeld(mail);
  });

  it('the push about a chat message', async () => {
    const [requester, helper] = [await h.user('Rita', false), await h.user('Hal')];
    const order = await h.acceptedOrder(requester, helper);
    await pause();
    const push = heldSend(h.get(NotificationsService), 'sendToUser');
    await h.get(ChatService).saveMessage(order.id, requester.id, 'On my way');
    await stopWhileHeld(push);
  });

  it('the push for a request that is still being answered when the stop comes', async () => {
    const [requester, helper] = [await h.user('Rita', false), await h.user('Hal')];
    const order = await h.acceptedOrder(requester, helper);
    await pause();
    const check = heldSend(h.orders, 'markDone');
    const push = jest.spyOn(h.get(NotificationsService), 'sendToUser');
    let sent = 0;
    push.mockImplementation(async () => {
      await pause(500);
      await h.db.query('SELECT 1');
      sent++;
      return undefined;
    });
    const request = h.http('POST', `/orders/${order.id}/mark-done`, { as: helper });
    await pause();
    const leaving = h.stop();
    stopped = true;
    await pause();
    check.release();
    await request;
    await leaving;
    expect(sent).toBe(1);
  });
});

describe('A server that dies between noting a mail as told and sending it', () => {
  let h: Harness;
  let second: Harness | undefined;
  let release: () => void;
  beforeEach(async () => {
    h = await Harness.start();
    await h.db.query('DELETE FROM unsent_mails');
  });
  afterEach(async () => {
    release?.();
    await pause();
    await second?.stop();
    second = undefined;
    await h.stop();
    jest.restoreAllMocks();
  });

  /** Mails to this address never leave the first server. */
  function hang(to: string) {
    const send = h.get(MailService).send as jest.Mock;
    const real = send.getMockImplementation()!;
    const gate = new Promise<void>((resolve) => (release = resolve));
    send.mockImplementation(async (...args: [string, string, string]) => (args[0] === to ? gate : real(...args)));
    return send;
  }

  /** A dead process loses its database connections, and with them its locks. */
  const kill = () =>
    h.db.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = current_database() AND state = 'idle in transaction' AND pid <> pg_backend_pid()`,
    );

  const news: Array<[string, (helper: User) => unknown]> = [
    ['payout sent', (u) => h.payments.onPayoutSent!(u, 1500, `key-${u.id}`)],
    ['payouts off', (u) => h.payments.onPayoutsOff!(u, 1500, '2026-12', false)],
    ['Stripe account gone', (u) => h.payments.onAccountGone!(u, u.stripeAccountId!, 'at payday')],
    ['transfers off', (u) => h.payments.onTransfersOff!(u, u.stripeAccountId!)],
  ];

  async function lateRefund(requester: User) {
    const where = { latitude: 59.33, longitude: 18.06, address: 'Main Street 1' };
    const order = await h.orders.createOrder(requester.id, { title: 'Carry boxes', description: 'Two boxes', rewardAmount: 20, ...where } as any);
    const { paymentIntentId } = await h.order(order.id);
    await h.orders.cancelOrder(order.id, requester.id);
    await pause();
    return () =>
      h.webhook('payment_intent.succeeded', { id: paymentIntentId, latest_charge: `ch_${order.id}`, metadata: { orderId: order.id } });
  }

  async function sendAndDie(name: string, tell?: (u: User) => unknown) {
    const user = await h.user('Hal', !!tell);
    const happen = tell ? () => tell(user) : await lateRefund(user);
    const send = hang(user.email!);
    void happen();
    await pause(500);
    expect(send.mock.calls.filter(([to]) => to === user.email)).toHaveLength(1);
    second = await secondServer(h);
    const got = () => second!.mails.filter((m) => m.to === user.email);
    const sweep = () => (second!.orders as any).retryMails();
    // Still being sent: the other server leaves it alone
    await sweep();
    expect(got()).toHaveLength(0);
    await kill();
    await pause();
    return { user, got, sweep };
  }

  it.each([...news, ['late refund', undefined] as const])('%s: the mail goes out once from the next server', async (name, tell) => {
    const { got, sweep } = await sendAndDie(name, tell);
    await sweep();
    await sweep();
    expect(got()).toHaveLength(1);
  });

  it('nothing for an account deleted in between', async () => {
    const { user, got, sweep } = await sendAndDie(...(news[0] as [string, (u: User) => unknown]));
    expect(await h.db.query('SELECT 1 FROM unsent_mails WHERE "userId" = $1', [user.id])).toHaveLength(1);
    await second!.get(UsersService).deleteAccount(user.id);
    await sweep();
    expect(got()).toHaveLength(0);
  });

  /** Who is mailed, what happens to the gig, and the gig ready for it. */
  type Gig = (r: User, hl: User) => Promise<{ to: User; act: () => Promise<unknown> }>;
  const taken = async (r: User, hl: User) => (await h.acceptedOrder(r, hl)).id;
  const gigNews: Array<[string, Gig]> = [
    ['work marked done', async (r, hl) => {
      const id = await taken(r, hl);
      return { to: r, act: () => h.orders.markDone(id, hl.id) };
    }],
    ['problem reported', async (r, hl) => {
      const id = await taken(r, hl);
      await h.orders.markDone(id, hl.id);
      return { to: hl, act: () => h.orders.disputeOrder(id, r.id) };
    }],
    ['dispute refunded', async (r, hl) => {
      const { id } = await h.disputedOrder(r, hl);
      return { to: r, act: () => h.orders.resolveDispute(id, 'refund') };
    }],
    ['dispute paid out', async (r, hl) => {
      const { id } = await h.disputedOrder(r, hl);
      return { to: hl, act: () => h.orders.resolveDispute(id, 'payout') };
    }],
    ['refunded as the account is suspended', async (r) => {
      const where = { latitude: 59.33, longitude: 18.06, address: 'Main Street 1' };
      const { id } = await h.orders.createOrder(r.id, { title: 'Carry boxes', description: 'Two boxes', rewardAmount: 20, ...where } as any);
      const { paymentIntentId } = await h.order(id);
      await h.webhook('payment_intent.succeeded', { id: paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } });
      return { to: r, act: () => h.orders.closeGigsOfSuspended(r.id) };
    }],
  ];

  it.each(gigNews)('%s: the mail goes out once from the next server', async (_, gig) => {
    const [requester, helper] = [await h.user('Rita', false), await h.user('Hal')];
    const { to, act } = await gig(requester, helper);
    await pause();
    // News from getting the gig ready is not what is counted
    await h.db.query('DELETE FROM unsent_mails');
    const send = hang(to.email!);
    void act();
    await pause(500);
    expect(send.mock.calls.filter(([address]) => address === to.email).length).toBeGreaterThan(0);
    second = await secondServer(h);
    const got = () => second!.mails.filter((m) => m.to === to.email);
    await kill();
    await pause();
    await (second.orders as any).retryMails();
    await (second.orders as any).retryMails();
    expect(got()).toHaveLength(1);
  });

  it('the team hears of a dispute settled automatically, though the server dies while the two are told', async () => {
    const [requester, helper] = [await h.user('Rita', false), await h.user('Hal')];
    const { id } = await h.disputedOrder(requester, helper);
    await pause();
    jest.spyOn(h.orders.disputeJudge!, 'judge').mockResolvedValue({ decision: 'refund', confidence: 0.95, reason: 'Photo.' });
    hang(requester.email!);
    void h.orders.settleDisputes();
    await pause(500);
    second = await secondServer(h);
    await second.orders.retryTeamMails();
    expect(second.mails.filter((m) => m.subject.includes('Dispute settled automatically') && m.text.includes(id))).toHaveLength(1);
  });

  it('a payday is not marked as done before the news of each payout is saved', async () => {
    const [requester, helper] = [await h.user('Rita', false), await h.user('Hal')];
    await h.completedOrder(requester, helper, 40);
    await h.db.query(`DELETE FROM monthly_payouts WHERE month = '2044-05'`);
    const orders = h.orders as any;
    const real = orders.holdPayoutMail.bind(orders);
    const gate = new Promise<void>((resolve) => (release = resolve));
    const note = jest.spyOn(orders, 'holdPayoutMail').mockImplementation(async (...args: unknown[]) => {
      await gate;
      return real(...args);
    });
    const isDone = async () => (await h.db.query(`SELECT 1 FROM monthly_payouts WHERE month = '2044-05'`)).length === 1;
    const payday = orders.monthlyHelperPayouts(new Date('2044-05-01T00:00:00Z'));
    await pause(1000);
    expect(note).toHaveBeenCalled();
    expect(await isDone()).toBe(false);
    release();
    await payday;
    expect(await isDone()).toBe(true);
    await h.db.query(`DELETE FROM monthly_payouts WHERE month = '2044-05'`);
  });

  it.each(news)('%s: sent once and not kept when all is well', async (_, tell) => {
    const user = await h.user('Hal');
    await tell(user);
    await tell(user);
    await allTold(5000);
    await (h.orders as any).retryMails();
    expect(h.mails.filter((m) => m.to === user.email)).toHaveLength(1);
    expect(await h.db.query('SELECT 1 FROM unsent_mails')).toHaveLength(0);
  });
});
