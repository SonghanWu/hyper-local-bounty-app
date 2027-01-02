import { randomBytes } from 'crypto';
import { EntityManager } from 'typeorm';
import { PasswordResetService } from '../src/auth/password-reset.service';
import { UsersService } from '../src/users/users.service';
import { Report, ReportReason } from '../src/safety/report.entity';
import { UserBlock } from '../src/safety/user-block.entity';
import { User } from '../src/users/user.entity';
import { OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { Harness, HOUR } from './harness';

/** Rules that could be broken without any other test failing. */
let h: Harness;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

const row = (user: User) => h.db.getRepository(User).findOneByOrFail({ id: user.id });
const slowly = () => new Promise((done) => setTimeout(done, 300));

describe('Accepting what was on the screen', () => {
  it.each([
    ['title', { title: 'Walk a dog' }],
    ['description', { description: 'Ground floor only' }],
    ['reward', { rewardAmount: 25 }],
  ])('is refused when the %s is no longer what the helper read', async (_, stale) => {
    const [requester, helper] = [await h.user('Rita'), await h.user('Hal')];
    const order = await h.paidOrder(requester);
    const read = { title: 'Carry boxes', description: '', rewardAmount: 20 };

    const refused = await h.http('POST', `/orders/${order.id}/accept`, { as: helper, body: { ...read, ...stale } });
    expect(refused.status).toBe(400);
    expect((await h.order(order.id)).status).toBe(OrderStatus.PENDING);

    const taken = await h.http('POST', `/orders/${order.id}/accept`, { as: helper, body: read });
    expect(taken.status).toBe(201);
  });
});

describe('Money', () => {
  it('a helper whose payout account is not ready cannot take a paid gig', async () => {
    const requester = await h.user('Rita');
    const helper = await h.user('Hal', false, { stripeAccountId: `acct_unfinished_${Date.now()}` });
    const order = await h.paidOrder(requester);

    const r = await h.http('POST', `/orders/${order.id}/accept`, { as: helper });

    expect(r.status).toBe(403);
    expect((await h.order(order.id)).status).toBe(OrderStatus.PENDING);
  });

  it('a success of some other payment does not mark an order as paid', async () => {
    const requester = await h.user('Rita');
    const { id } = await h.orders.createOrder(requester.id, {
      title: 'Carry boxes',
      rewardAmount: 20,
      latitude: 40.8,
      longitude: -73.9,
    });
    await h.payments.preparePayment(await h.order(id), requester);

    await h.webhook('payment_intent.succeeded', { id: 'pi_other', latest_charge: 'ch_other', metadata: { orderId: id } });

    expect((await h.order(id)).paymentStatus).toBe(OrderPaymentStatus.REQUIRES_PAYMENT);
  });

  it('two requests at once to set up payouts make one Stripe account', async () => {
    const helper = await h.user('Hal', false);
    const real = h.stripe.createExpressAccount.bind(h.stripe);
    const create = jest.spyOn(h.stripe, 'createExpressAccount').mockImplementation(async () => {
      await slowly();
      return real();
    });

    const both = await Promise.all([1, 2].map(() => h.http('POST', '/payments/connect/onboard', { as: helper })));

    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(create).toHaveBeenCalledTimes(1);
    create.mockRestore();
  });
});

describe('Something changes between a sweep finding a gig and locking it', () => {
  /** Runs `change` right after the sweep has made its list. */
  const afterListing = (change: () => Promise<void>) => {
    const repo = (h.orders as any).ordersRepository;
    const real = repo.find.bind(repo);
    jest.spyOn(repo, 'find').mockImplementationOnce(async (options) => {
      const due = await real(options);
      await change();
      return due;
    });
  };
  const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
  const accepted = async () => h.acceptedOrder(await h.user('Rita'), await h.user('Hal'));

  it.each([
    ['a problem is reported', { disputedAt: new Date() }],
    ['the 72 hours start again', { doneAt: new Date() }],
  ])('the helper is not paid automatically when %s', async (_, change) => {
    const order = await accepted();
    await h.set(order.id, { doneAt: ago(73) });
    afterListing(() => h.set(order.id, change));

    await h.orders.payUnansweredOrders();

    expect((await h.order(order.id)).status).toBe(OrderStatus.ACCEPTED);
    expect(h.transfersFor(order)).toHaveLength(0);
  });

  it('there is no automatic refund when the 48 hours start again', async () => {
    const order = await accepted();
    await h.set(order.id, { cancelRequestedAt: ago(49) });
    afterListing(() => h.set(order.id, { cancelRequestedAt: new Date() }));

    await h.orders.expireCancelRequests();

    expect((await h.order(order.id)).status).toBe(OrderStatus.ACCEPTED);
    expect(h.refundsFor(order)).toHaveLength(0);
  });
});

describe('Reports and blocks', () => {
  it('the same report from two people is two reports', async () => {
    const [first, second, other] = [await h.user('Ann'), await h.user('Ben'), await h.user('Cal')];
    const body = { reportedUserId: other.id, reason: Object.values(ReportReason)[0] };

    for (const as of [first, second]) expect((await h.http('POST', '/reports', { as, body })).status).toBe(201);

    const reports = await h.db.getRepository(Report).findBy({ reportedUserId: other.id });
    expect(reports.map((r) => r.reporterId).sort()).toEqual([first.id, second.id].sort());
  });

  it('unblocking one person leaves the others blocked', async () => {
    const [me, one, two] = [await h.user('Ann'), await h.user('Ben'), await h.user('Cal')];
    for (const them of [one, two]) await h.http('POST', `/users/${them.id}/block`, { as: me });

    await h.http('DELETE', `/users/${one.id}/block`, { as: me });

    const left = await h.db.getRepository(UserBlock).findBy({ blockerId: me.id });
    expect(left.map((b) => b.blockedId)).toEqual([two.id]);
  });
});

describe('Passwords and deleted accounts', () => {
  const askForCode = async (user: User) =>
    (await h.http('POST', '/auth/forgot-password', { body: { email: user.email } })).body.devResetCode;
  const reset = (user: User, code: string) =>
    h.http('POST', '/auth/reset-password', { body: { email: user.email, code, newPassword: 'N3wPassword' } });

  it('the mail with a reset code fails, and the database right after it: the server lives on', async () => {
    const user = await h.user('Ann');
    const service = h.get(PasswordResetService) as any;
    jest.spyOn(service.mailService, 'send').mockRejectedValue(new Error('Mail is down'));
    jest.spyOn(service.usersRepository, 'update').mockRejectedValue(new Error('The database is down'));
    const logged = jest.spyOn(service.logger, 'error').mockImplementation(() => undefined);
    try {
      await service.sendCode(user.email, '127.0.0.1');
      await slowly();
      // Heard by nobody, it would end the process
      expect(logged).toHaveBeenCalledWith(expect.stringMatching(/^Could not take back the reset code .*The database is down$/));
    } finally {
      jest.restoreAllMocks();
    }
  });

  it('a newer code could not be mailed: the one from before counts again, with the wrong guesses made so far', async () => {
    const user = await h.user('Ann');
    const code = await askForCode(user);
    const attempts = async () => (await h.db.getRepository(User).findOneBy({ id: user.id }))!.passwordResetAttempts;
    await h.db.getRepository(User).update(user.id, { passwordResetAttempts: 19, passwordResetSentAt: new Date(Date.now() - 5 * 60_000) });
    const service = h.get(PasswordResetService) as any;
    jest.spyOn(service.mailService, 'send').mockRejectedValue(new Error('Mail is down'));
    jest.spyOn(service.logger, 'error').mockImplementation(() => undefined);
    try {
      await service.sendCode(user.email, '127.0.0.1');
      await slowly();
    } finally {
      jest.restoreAllMocks();
    }

    expect(await attempts()).toBe(19);
    expect((await reset(user, code)).status).toBe(200);
  });

  it('a push token far longer than any real one is refused', async () => {
    const user = await h.user('Ann');
    const expoPushToken = `ExponentPushToken[${randomBytes(15000).toString('base64url')}]`;
    expect((await h.http('POST', '/users/push-token', { as: user, body: { expoPushToken } })).status).toBe(400);
  });

  it.each([
    [14, 200],
    [16, 400],
  ])('a reset code that is %i minutes old gets the answer %i', async (minutes, status) => {
    const user = await h.user('Ann');
    const code = await askForCode(user);
    await h.db
      .getRepository(User)
      .update(user.id, { passwordResetSentAt: new Date(Date.now() - minutes * 60 * 1000) });

    expect((await reset(user, code)).status).toBe(status);
  });

  it('a reset password stops notifications to the phone that was signed in', async () => {
    const user = await h.user('Ann', true, { expoPushToken: `ExponentPushToken[${Date.now()}]` });

    expect((await reset(user, await askForCode(user))).status).toBe(200);

    expect((await row(user)).expoPushToken).toBeNull();
  });

  it('deleting an account keeps neither its password nor a pending reset code', async () => {
    const user = await h.user('Ann');
    await askForCode(user);

    await h.get(UsersService).deleteAccount(user.id);

    const gone = await row(user);
    expect(gone.password).not.toBe(user.password);
    expect(gone.passwordResetCodeHash).toBeNull();
  });
});

it('saving "accepted" failed for good: nobody is told it worked because the helper has another gig', async () => {
  const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
  await h.acceptedOrder(ann, ben);
  const { id } = await h.paidOrder(ann);
  jest.spyOn(EntityManager.prototype, 'save').mockRejectedValueOnce(new Error('Connection terminated unexpectedly'));
  try {
    await expect(h.orders.acceptOrder(id, ben.id)).rejects.toThrow('Connection terminated');
  } finally {
    jest.restoreAllMocks();
  }
  expect((await h.order(id)).status).toBe('PENDING');
});

it('the next helper starts with a clean slate: when the one before was done says nothing about them', async () => {
  const [ann, ben, cat] = [await h.user('Ann'), await h.user('Ben'), await h.user('Cat')];
  const { id, paymentIntentId } = await h.acceptedOrder(ann, ben);
  await h.orders.markDone(id, ben.id);
  const bank = (type: string, status: string) => h.webhook(`charge.dispute.${type}`, { id: `dp_${id}`, payment_intent: paymentIntentId, status });
  await bank('created', 'needs_response');
  await bank('closed', 'won');
  expect((await h.order(id)).happenedAt).toHaveProperty('doneAt');

  await h.orders.cancelOrder(id, ben.id);
  await h.orders.acceptOrder(id, cat.id);
  expect(await h.order(id)).toMatchObject({ helperId: cat.id, doneAt: null, happenedAt: null });
});

it('reports about one person are the same only if they are about the same gig and message', async () => {
  const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
  const gigs = [await h.acceptedOrder(ben, ann), await h.acceptedOrder(ben, ann)];
  const report = (about: object) =>
    h.http('POST', '/reports', { as: ann, body: { reportedUserId: ben.id, reason: ReportReason.SPAM, ...about } });
  for (const about of [{}, { orderId: gigs[0].id }, { orderId: gigs[1].id }, { orderId: gigs[1].id }, {}]) {
    expect((await report(about)).status).toBe(201);
  }

  const saved = await h.db.getRepository(Report).findBy({ reporterId: ann.id });
  expect(saved.map(({ orderId }) => orderId).sort()).toEqual([gigs[0].id, gigs[1].id, null].sort());
});

it('deadlines are looked after by a clock that starts with the server', () => {
  const orders = h.orders as any;
  const sweep = jest.spyOn(orders, 'sweep').mockResolvedValue(undefined);
  expect(orders.sweepTimer._repeat).toBe(Number(process.env.CANCEL_SWEEP_SECONDS) * 1000);
  orders.sweepTimer._onTimeout();
  expect(sweep).toHaveBeenCalledTimes(1);
  sweep.mockRestore();
});
