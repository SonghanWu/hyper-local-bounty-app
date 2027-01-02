import { ChatService } from '../src/chat/chat.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { Report, ReportReason } from '../src/safety/report.entity';
import { SafetyService } from '../src/safety/safety.service';
import { User } from '../src/users/user.entity';
import { Harness, HOUR, stripeError } from './harness';
import { LIMITS } from '../src/orders/fair-use';

// One person takes and cancels more here than anyone may (fair-use.e2e-spec.ts has the limits)
Object.assign(LIMITS, { gigsToDo: 1000, paidCancels: 1000 });

/** More rules that could be broken without any other test failing. */
let h: Harness;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

/** Only these are undone: the harness catches the mail with a spy of its own. */
const spies: jest.SpyInstance[] = [];
const spy = <T extends {}>(object: T, method: string) => {
  const made = jest.spyOn(object, method as never) as jest.SpyInstance;
  spies.push(made);
  return made;
};
afterEach(() => spies.splice(0).forEach((made) => made.mockRestore()));

const row = (user: User) => h.db.getRepository(User).findOneByOrFail({ id: user.id });
const update = (user: User, columns: Partial<User>) => h.db.getRepository(User).update(user.id, columns);
const ago = (ms: number) => new Date(Date.now() - ms);
const MINUTE = 60 * 1000;

/** A gig whose payment sheet was opened, and nothing paid yet. */
async function unpaidOrder(requester: User) {
  const { id } = await h.orders.createOrder(requester.id, {
    title: 'Carry boxes',
    rewardAmount: 20,
    latitude: 40.8,
    longitude: -73.9,
  });
  await h.payments.preparePayment(await h.order(id), requester);
  return h.order(id);
}

describe('A review that another server is busy with', () => {
  it('is left alone for half an hour, then taken over', async () => {
    const [requester, helper] = [await h.user('Rita'), await h.user('Hal')];
    const order = await h.disputedOrder(requester, helper);
    const judge = spy(h.orders.disputeJudge!, 'judge');
    const asked = () =>
      judge.mock.calls.filter(([input]) => input.disputedAt?.getTime() === order.disputedAt!.getTime());

    await h.set(order.id, { aiClaimedAt: ago(29 * MINUTE) });
    await h.orders.settleDisputes();
    expect(asked()).toHaveLength(0);

    await h.set(order.id, { aiClaimedAt: ago(31 * MINUTE) });
    await h.orders.settleDisputes();
    expect(asked()).toHaveLength(1);
  });
});

describe('Cancelling when Stripe does not answer as hoped', () => {
  const cancelFails = () =>
    spy(h.stripe, 'cancelPaymentIntent').mockRejectedValue(stripeError('StripeConnectionError'));
  const intentIs = (status: string) =>
    spy(h.stripe, 'getPaymentIntent').mockResolvedValue({
      id: 'pi',
      clientSecret: 's',
      status,
      chargeId: null,
    });
  const cancel = async (as: User, id: string) => h.http('POST', `/orders/${id}/cancel`, { as });

  it('a payment already cancelled at Stripe lets the gig be cancelled', async () => {
    const requester = await h.user('Rita');
    const order = await unpaidOrder(requester);
    cancelFails();
    intentIs('canceled');

    expect((await cancel(requester, order.id)).status).toBe(201);
    expect((await h.order(order.id)).paymentStatus).toBe(OrderPaymentStatus.CANCELLED);
  });

  it('a payment that is still processing is said to be so', async () => {
    const requester = await h.user('Rita');
    const order = await unpaidOrder(requester);
    cancelFails();
    intentIs('processing');

    const r = await cancel(requester, order.id);

    expect(r.status).toBe(400);
    expect(r.body.message).toMatch(/still processing/);
  });

  it('a lost connection leaves a gig open that can still be paid', async () => {
    const requester = await h.user('Rita');
    const order = await unpaidOrder(requester);
    cancelFails();
    intentIs('requires_payment_method');

    await expect(h.orders.cancelOrder(order.id, requester.id)).rejects.toThrow();

    expect((await h.order(order.id)).status).toBe(OrderStatus.PENDING);
    expect((await h.order(order.id)).paymentStatus).toBe(OrderPaymentStatus.REQUIRES_PAYMENT);
  });

  const refundRefused = () => {
    spy(h.stripe, 'refundPaymentIntent').mockRejectedValue(
      stripeError('StripeInvalidRequestError', 'already refunded'),
    );
    spy(h.stripe, 'isRefunded').mockResolvedValue(false);
    spy(h.stripe, 'findRefund').mockResolvedValue('re_earlier');
  };

  it('a partial refund does not count as the whole one', async () => {
    const requester = await h.user('Rita');
    const order = await h.paidOrder(requester);
    refundRefused();

    await expect(h.orders.cancelOrder(order.id, requester.id)).rejects.toThrow('already refunded');

    expect((await h.order(order.id)).paymentStatus).toBe(OrderPaymentStatus.PAID);
  });
});

describe('A payout account that Stripe switched off', () => {
  it('is known to be off once the helper looks at it', async () => {
    const helper = await h.user('Hal');
    spy(h.stripe, 'getAccountStatus').mockResolvedValue({
      payoutsEnabled: false,
      detailsSubmitted: true,
    });

    expect((await h.http('GET', '/payments/connect/status', { as: helper })).status).toBe(200);

    expect((await row(helper)).stripePayoutsEnabled).toBe(false);
  });
});

describe('Codes in emails', () => {
  const unverified = () => h.user('Ann', true, { emailVerified: false });
  const resend = (as: User) => h.http('POST', '/auth/resend-verification', { as });
  const verify = (as: User, code: string) => h.http('POST', '/auth/verify-email', { as, body: { code } });
  const forgot = async (user: User): Promise<string | undefined> =>
    (
      await h.http('POST', '/auth/forgot-password', {
        body: { email: user.email },
      })
    ).body.devResetCode;
  const reset = (user: User, code: string) =>
    h.http('POST', '/auth/reset-password', {
      body: { email: user.email, code, newPassword: 'N3wPassword' },
    });
  const wrong = (code: string) => code.replace(/.$/, (d) => String((Number(d) + 1) % 10));

  it('a new sign-up code gets five guesses of its own', async () => {
    const user = await unverified();
    const first = (await resend(user)).body.devVerificationCode;
    for (let i = 0; i < 5; i++) await verify(user, wrong(first));
    await update(user, { emailVerificationSentAt: ago(2 * MINUTE) });

    const second = (await resend(user)).body.devVerificationCode;

    expect((await verify(user, second)).status).toBe(200);
  });

  it('a second sign-up code is not sent within a minute', async () => {
    const user = await unverified();
    expect((await resend(user)).status).toBe(200);

    expect((await resend(user)).status).toBe(429);
  });

  it('a sign-up code no longer works after 16 minutes', async () => {
    const user = await unverified();
    const code = (await resend(user)).body.devVerificationCode;
    const { emailVerificationExpiresAt } = await row(user);
    await update(user, {
      emailVerificationExpiresAt: new Date(emailVerificationExpiresAt!.getTime() - 16 * MINUTE),
    });

    expect((await verify(user, code)).status).toBe(400);
  });

  it('a new reset code gets five guesses of its own', async () => {
    const user = await h.user('Ann');
    const first = (await forgot(user))!;
    for (let i = 0; i < 5; i++) await reset(user, wrong(first));
    await update(user, { passwordResetSentAt: ago(2 * MINUTE) });

    const second = (await forgot(user))!;

    expect((await reset(user, second)).status).toBe(200);
  });

  it('asking again within a minute sends no second reset code', async () => {
    const user = await h.user('Ann');
    await forgot(user);

    expect(await forgot(user)).toBeUndefined();
    expect(h.mails.filter((m) => m.to === user.email)).toHaveLength(1);
  });

  it('resetting the password proves the address is theirs', async () => {
    const user = await unverified();

    expect((await reset(user, (await forgot(user))!)).status).toBe(200);

    expect((await row(user)).emailVerified).toBe(true);
  });
});

describe('Who a chat message reaches', () => {
  const chat = () => h.get(ChatService);

  it('nothing can be written in a cancelled gig', async () => {
    const [requester, helper] = [await h.user('Rita'), await h.user('Hal')];
    const order = await h.acceptedOrder(requester, helper);
    await h.orders.cancelOrder(order.id, requester.id);
    await h.orders.cancelOrder(order.id, helper.id);
    expect((await h.order(order.id)).status).toBe(OrderStatus.CANCELLED);

    await expect(chat().saveMessage(order.id, requester.id, 'Hello?')).rejects.toThrow(/cancelled/);
  });

  it('an old message sent again does not reach the helper who took over', async () => {
    const [requester, first, second] = [await h.user('Rita'), await h.user('Hal'), await h.user('Hana')];
    const order = await h.acceptedOrder(requester, first);
    const old = await h.say(order, requester, 'The door code is 4321');
    await h.set(order.id, {
      helperId: second.id,
      acceptedAt: new Date(Date.now() + HOUR),
    });

    expect(await chat().getReaders(old)).toEqual([requester.id]);
  });
});

describe('Pushes', () => {
  it('nothing is pushed to someone who turned notifications off', async () => {
    const user = await h.user('Ann', true, {
      expoPushToken: `ExponentPushToken[off${Date.now()}]`,
      pushNotificationsEnabled: false,
    });
    const notifications = h.get(NotificationsService);
    const send = spy((notifications as any).expo, 'sendPushNotificationsAsync').mockResolvedValue([]);

    expect(await notifications.sendToUser(user.id, 'Gig update', 'News', {})).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('an accept that is sent again tells the requester only once', async () => {
    const [requester, helper] = [await h.user('Rita'), await h.user('Hal')];
    const order = await h.paidOrder(requester);
    const send = spy(h.get(NotificationsService), 'sendToUser');

    for (let i = 0; i < 2; i++) await h.orders.acceptOrder(order.id, helper.id);

    expect(send.mock.calls.filter(([to]) => to === requester.id)).toHaveLength(1);
  });
});

describe('Blocks and reports, as people and the team see them', () => {
  const report = (as: User, body: object) =>
    h.http('POST', '/reports', { as, body: { reason: Object.values(ReportReason)[0], ...body } });
  const mailsAbout = (id: string) => h.mails.filter((m) => m.text.includes(`Report: ${id}`));

  it('a second report that says something new is kept', async () => {
    const [me, them] = [await h.user('Ann'), await h.user('Ben')];

    await report(me, { reportedUserId: them.id, details: 'Was rude' });
    await report(me, { reportedUserId: them.id, details: 'Now waits outside my door' });

    expect(await h.db.getRepository(Report).countBy({ reporterId: me.id })).toBe(2);
  });

  it('the team gets the reported message, once', async () => {
    const [requester, helper] = [await h.user('Rita'), await h.user('Hal')];
    const order = await h.acceptedOrder(requester, helper);
    const said = await h.say(order, helper, 'Meet me behind the depot');

    const { reportId } = (await report(requester, { messageId: said.id })).body;
    // Mailed in the background; the sweep comes round afterwards
    await new Promise((done) => setTimeout(done, 300));
    await h.get(SafetyService).mailUnsentReports();

    expect(mailsAbout(reportId)).toHaveLength(1);
    expect(mailsAbout(reportId)[0].text).toContain('Meet me behind the depot');
  });
});

describe('Agent keys and drafts', () => {
  const connect = (owner: User) => h.http('POST', '/agent-keys', { as: owner, body: { name: 'Claude' } });
  const draft = (token: string) =>
    h.http('POST', '/agent/gigs', {
      token,
      body: {
        title: 'Is the pharmacy open?',
        description: 'Go to 2920 Broadway, look at the door and write me the opening hours on the sign.',
        rewardAmount: 15,
        latitude: 40.8075,
        longitude: -73.9626,
      },
    });

  it('a removed agent makes room for another', async () => {
    const owner = await h.user('Owen');
    const made = [];
    for (let i = 0; i < 5; i++) made.push(await connect(owner));
    await h.http('DELETE', `/agent-keys/${made[0].body.agent.id}`, { as: owner });

    expect((await connect(owner)).status).toBe(201);
  });

  it('drafts that were paid no longer count as waiting', async () => {
    const owner = await h.user('Owen');
    const { key } = (await connect(owner)).body;
    for (let i = 0; i < 3; i++) await h.set((await draft(key)).body.gig.id, { paymentStatus: OrderPaymentStatus.PAID });

    expect((await draft(key)).status).toBe(201);
  });

  it('an agent cannot cancel a gig that is paid while it withdraws it', async () => {
    const owner = await h.user('Owen');
    const { key } = (await connect(owner)).body;
    const { id } = (await draft(key)).body.gig;
    const cancel = h.orders.cancelOrder.bind(h.orders);
    spy(h.orders, 'cancelOrder').mockImplementationOnce(async (...args: Parameters<typeof cancel>) => {
      // The owner's payment arrives after the agent looked
      await h.set(id, { paymentStatus: OrderPaymentStatus.PAID });
      return cancel(...args);
    });

    expect((await h.http('DELETE', `/agent/gigs/${id}`, { token: key })).status).toBe(400);
    expect((await h.order(id)).status).toBe(OrderStatus.PENDING);
  });
});
