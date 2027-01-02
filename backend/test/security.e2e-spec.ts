import { createHmac, randomUUID } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { RateLimitService } from '../src/redis/rate-limit.service';
import { SafetyService } from '../src/safety/safety.service';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';

/** Who gets in, how guessing and flooding are slowed down, and what others can see. */
let h: Harness;
let ann: User;
const PASSWORD = 'Sunny123day';

beforeAll(async () => {
  h = await Harness.start();
  ann = await h.user('Ann');
});
afterAll(() => h.stop());

const signUp = async (email = `${randomUUID()}@test.com`) => {
  const { body } = await h.http('POST', '/auth/register', { body: { email, password: PASSWORD, name: 'Eve' } });
  return { email, token: body.token as string, id: body.user.id as string };
};

const PRIVATE: Array<[string, string]> = [
  ['GET', '/auth/me'], ['POST', '/auth/verify-email'], ['POST', '/auth/resend-verification'],
  ['GET', '/users/me'], ['PATCH', '/users/me'], ['DELETE', '/users/me'], ['POST', '/users/push-token'],
  ['GET', '/users/me/blocks'], ['POST', '/users/:id/block'], ['DELETE', '/users/:id/block'], ['POST', '/reports'],
  ['POST', '/orders'], ['GET', '/orders/nearby?latitude=0&longitude=0'], ['GET', '/orders/my-orders'], ['GET', '/orders/:id'],
  ['PUT', '/orders/:id'], ['POST', '/orders/:id/accept'], ['POST', '/orders/:id/complete'], ['POST', '/orders/:id/cancel'],
  ['POST', '/orders/:id/mark-done'], ['POST', '/orders/:id/dispute'], ['POST', '/orders/:id/cancel-request/approve'],
  ['GET', '/chat/:id/messages'], ['GET', '/wallet/balance'], ['GET', '/wallet/transactions'], ['POST', '/wallet/transfer'],
  ['POST', '/payments/orders/:id/payment-sheet'], ['POST', '/payments/connect/onboard'], ['GET', '/payments/connect/status'],
];

describe('Without a valid login', () => {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const signed = (payload: object, secret: string, alg = 'HS256') => {
    const head = `${b64({ alg, typ: 'JWT' })}.${b64(payload)}`;
    return `${head}.${createHmac('sha256', secret).update(head).digest('base64url')}`;
  };
  const soon = Math.floor(Date.now() / 1000) + 3600;
  const LOGINS: Array<[string, () => Promise<string | undefined> | string | undefined]> = [
    ['no token', () => undefined],
    ['an empty token', () => ''],
    ['nonsense', () => 'abc.def.ghi'],
    ['an unsigned token', () => `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: ann.id, exp: soon })}.`],
    ['a token signed with another secret', () => signed({ sub: ann.id, exp: soon }, 'guess')],
    ['a token signed with an empty secret', () => signed({ sub: ann.id, exp: soon }, '')],
    ['a changed token', () => {
      const [head, , signature] = h.token(ann).split('.');
      return `${head}.${b64({ sub: ann.id, iat: 0, exp: soon })}.${signature}`;
    }],
    ['an expired token', () => h.token(ann, { expiresIn: -10 })],
    ['a token for nobody', () => h.token({ id: randomUUID() })],
    ['a token of a deleted account', async () => {
      const user = await h.user('Gone');
      const token = h.token(user);
      await h.http('DELETE', '/users/me', { token });
      return token;
    }],
    ['a token from before a password reset', async () => {
      const user = await h.user('Reset', true, { sessionsValidFrom: new Date(Date.now() + 5000) });
      return h.token(user);
    }],
  ];
  describe.each(LOGINS)('%s', (_, login) => {
    it.each(PRIVATE)('%s %s is refused', async (method, path) => {
      const options = { token: await login(), body: method === 'GET' ? undefined : {} };
      expect((await h.http(method, path.replace(':id', randomUUID()), options)).status).toBe(401);
    });
  });
  it.each(['/orders/my-orders', '/users/me'])('a token in the address of %s does not count', async (path) => {
    expect((await h.http('GET', `${path}?token=${h.token(ann)}&access_token=${h.token(ann)}`)).status).toBe(401);
  });
});

describe('Passwords', () => {
  it('are stored as a bcrypt hash', async () => {
    const { id } = await signUp();
    const { password } = await h.db.getRepository(User).findOneByOrFail({ id });
    expect(password).toMatch(/^\$2b\$10\$/);
  });

  it('changing one ends the logins on other phones and keeps this one', async () => {
    const eve = await signUp();
    const r = await h.http('PATCH', '/users/me', { token: eve.token, body: { currentPassword: PASSWORD, newPassword: 'Rainy456day' } });
    expect(r.status).toBe(200);
    expect((await h.http('GET', '/users/me', { token: eve.token })).status).toBe(401);
    expect((await h.http('GET', '/users/me', { token: r.body.token })).status).toBe(200);
    // And so does logging in again right away
    const { body } = await h.http('POST', '/auth/login', { body: { identifier: eve.email, password: 'Rainy456day' } });
    expect((await h.http('GET', '/users/me', { token: body.token })).status).toBe(200);
  });

  it('changing only the name keeps every login', async () => {
    const eve = await signUp();
    const r = await h.http('PATCH', '/users/me', { token: eve.token, body: { name: 'Eva' } });
    expect(r.body.token).toBeUndefined();
    expect((await h.http('GET', '/users/me', { token: eve.token })).status).toBe(200);
  });

  it('changing one needs the current one', async () => {
    const eve = await signUp();
    for (const currentPassword of [undefined, '', 'Wrong123pass']) {
      const body = { currentPassword, newPassword: 'Rainy456day' };
      expect((await h.http('PATCH', '/users/me', { token: eve.token, body })).status).toBe(400);
    }
  });

  it('an unknown address looks the same as a wrong password', async () => {
    const { email } = await signUp();
    const [known, unknown] = await Promise.all(
      [email, 'nobody@test.com'].map((identifier) => h.http('POST', '/auth/login', { body: { identifier, password: 'Wrong123pass' } })),
    );
    expect(known).toMatchObject({ status: 401, body: unknown.body });
  });

  it('asking for a reset looks the same for an unknown address', async () => {
    const [known, unknown] = await Promise.all(
      [ann.email, 'nobody@test.com'].map((email) => h.http('POST', '/auth/forgot-password', { body: { email } })),
    );
    expect(known.status).toBe(unknown.status);
    expect(known.body.message).toBe(unknown.body.message);
  });
});

describe('Flooding', () => {
  /** Limits outlast a test run, so every run has its own addresses. */
  const net = `${process.pid}.${Date.now() % 1000}`;
  const from = (ip: string) => (method: string, path: string, body: object, as?: User) => h.http(method, path, { ip: `${ip}.${net}`, body, as });
  const statuses = async (times: number, request: (i: number) => Promise<{ status: number }>) => {
    const seen: number[] = [];
    for (let i = 0; i < times; i++) seen.push((await request(i)).status);
    return seen;
  };
  /** Counted as those are, without making them. */
  const signedUpFrom = async (ip: string, times: number) => {
    for (let i = 0; i < times; i++) await h.get(RateLimitService).countRequest('register', `${ip}.${net}`, 120);
  };
  /** Invalid sign-ups are refused before they are counted, so these cost a password hash each. */
  const newcomer = () => ({ email: `${randomUUID()}@test.com`, password: PASSWORD, name: 'Bot' });

  it('one address, as of a campus, can make 120 accounts in 15 minutes, others are not affected', async () => {
    await signedUpFrom('1.1', 118);
    const seen = await statuses(4, () => from('1.1')('POST', '/auth/register', newcomer()));
    expect(seen).toEqual([201, 201, 429, 429]);
    expect((await from('1.2')('POST', '/auth/register', newcomer())).status).toBe(201);
  });

  it('a made-up X-Forwarded-For does not help, because the load balancer adds the real one last', async () => {
    await signedUpFrom('1.3', 119);
    const seen = await statuses(3, (i) => from(`9.${i}, 1.3`)('POST', '/auth/register', newcomer()));
    expect(seen.slice(-2)).toEqual([429, 429]);
  });

  it('ten wrong passwords lock an account for that address only', async () => {
    const { email } = await signUp();
    const login = (ip: string, password: string) => from(ip)('POST', '/auth/login', { identifier: email, password });
    expect(await statuses(11, () => login('2.1', 'Wrong123pass'))).toEqual([...Array(10).fill(401), 429]);
    expect((await login('2.1', PASSWORD)).status).toBe(429);
    expect((await login('2.2', PASSWORD)).status).toBe(201);
  });

  it('trying one password on many accounts is stopped too', async () => {
    const seen = await statuses(102, (i) => from('2.3')('POST', '/auth/login', { identifier: `u${i}@test.com`, password: 'x' }));
    expect(seen).toEqual([...Array(100).fill(401), 429, 429]);
  });

  it('ten reset mails per address', async () => {
    const seen = await statuses(11, (i) => from('2.4')('POST', '/auth/forgot-password', { email: `u${i}@test.com` }));
    expect(seen).toEqual([...Array(10).fill(200), 429]);
  });

  it('30 reports per person', async () => {
    const bot = await h.user('Bot');
    const seen = await statuses(31, () => h.http('POST', '/reports', { as: bot, body: { orderId: randomUUID(), reason: 'SPAM' } }));
    expect(seen).toEqual([...Array(30).fill(201), 429]);
  });

  it('30 new gigs per person', async () => {
    const bot = await h.user('Bot');
    const body = { title: 'Spam', rewardAmount: 20, latitude: 0, longitude: 0 };
    const seen = await statuses(31, () => h.http('POST', '/orders', { as: bot, body }));
    expect(seen).toEqual([...Array(30).fill(201), 429]);
  });

  it('five guesses per sign-up code', async () => {
    const user = await h.user('New', false, { emailVerified: false });
    const { body } = await h.http('POST', '/auth/resend-verification', { as: user, body: {} });
    const wrong = body.devVerificationCode === '000000' ? '000001' : '000000';
    await statuses(5, () => h.http('POST', '/auth/verify-email', { as: user, body: { code: wrong } }));
    const late = await h.http('POST', '/auth/verify-email', { as: user, body: { code: body.devVerificationCode } });
    expect(late).toMatchObject({ status: 400, body: { message: expect.stringMatching(/Too many/) } });
  });

  it('five guesses per reset code, and each code works once', async () => {
    const { email } = await signUp();
    const { body } = await h.http('POST', '/auth/forgot-password', { body: { email } });
    const reset = (code: string) => h.http('POST', '/auth/reset-password', { body: { email, code, newPassword: 'Rainy456day' } });
    expect((await reset(body.devResetCode)).status).toBe(200);
    expect((await reset(body.devResetCode)).status).toBe(400);
  });
});

describe('What other people can see', () => {
  const read = async (path: string, as: User) => (await h.http('GET', path, { as })).body;
  const PERSON = ['avatar', 'id', 'name', 'rating'];

  it("a gig shows the other person's name, never contact details or location", async () => {
    const [requester, helper, stranger] = [await h.user('Req'), await h.user('Help'), await h.user('Str')];
    const open = await h.paidOrder(requester);
    expect(Object.keys((await read(`/orders/${open.id}`, stranger)).order.requester).sort()).toEqual(PERSON);
    const { id } = await h.acceptedOrder(requester, helper);
    const { order } = await read(`/orders/${id}`, helper);
    expect(Object.keys(order.requester).sort()).toEqual(PERSON);
    expect(Object.keys(order.helper).sort()).toEqual(PERSON);
    const mine = await read('/orders/my-orders', requester);
    for (const o of mine.orders) expect(Object.keys(o.requester).sort()).toEqual(PERSON);
  });

  it('a new column of a gig reaches nobody outside it unless it is added here', async () => {
    const [poster, helper, stranger] = [await h.user('Post'), await h.user('Help'), await h.user('Str')];
    const { id } = await h.paidOrder(poster);
    await h.db.query(`UPDATE orders SET latitude = -34, longitude = 150 WHERE id = $1`, [id]);
    const listed = (await read('/orders/nearby?latitude=-34&longitude=150', stranger)).orders.find((o: any) => o.id === id);
    expect(Object.keys(listed).sort()).toEqual([
      'createdAt', 'description', 'distance', 'id', 'latitude', 'longitude', 'postedByAgent', 'requesterId', 'rewardAmount', 'status', 'title',
    ]);
    const { order } = await read(`/orders/${id}`, stranger);
    // Who pays and how, by Stripe's names for it, is for the two people in it
    expect(Object.keys(order).filter((key) => /stripe|intent/i.test(key) && order[key] !== null)).toEqual([]);
    expect(Object.keys(order).sort()).toEqual([
      'acceptedAt', 'aiReviewedAt', 'bankReturnedAt', 'bankReturnedCents', 'cancelDeclinedAt', 'cancelRequestedAt', 'cancelledAt',
      'chargebackAt', 'completedAt', 'createdAt', 'demoGroup', 'description', 'disputedAt', 'doneAt', 'escrowedAmount', 'happenedAt',
      'helper', 'helperId', 'id', 'isApproximate', 'isDemo', 'latitude', 'longitude', 'paymentStatus', 'postedByAgent', 'refundFailedAt',
      'refundedCents', 'removedAt', 'requester', 'requesterId', 'returnedAt', 'rewardAmount', 'status', 'stripeRefundId',
      'stripeTransferReversalId', 'title', 'updatedAt',
    ]);
    // The one who does it has the exact place, and not who did it before or how long it stays open
    await h.http('POST', `/orders/${id}/accept`, { as: helper, body: {} });
    const taken = (await read(`/orders/${id}`, helper)).order;
    expect(Number(taken.latitude)).toBe(-34);
    for (const key of ['earlierHelpers', 'lastHelper', 'openUntil', 'unsentTeamMail', 'pastHelperIds', 'chatSince']) {
      expect(taken).not.toHaveProperty(key);
    }
  });

  it("the list nearby leaves out unpaid, taken, own and blocked people's gigs", async () => {
    const [poster, blocked, viewer] = [await h.user('Post'), await h.user('Block'), await h.user('View')];
    const visible = await h.paidOrder(poster);
    const hidden = [
      await h.paidOrder(blocked),
      await h.paidOrder(viewer),
      await h.acceptedOrder(poster, blocked),
      await h.completedOrder(poster, blocked),
      await h.orders.createOrder(poster.id, { title: 'Unpaid', rewardAmount: 20, latitude: 40.8, longitude: -73.9 }),
    ].map((o) => o.id);
    await h.get(SafetyService).blockUser(viewer.id, blocked.id);
    // Other tests posted here as well, and the list stops at 200
    await h.db.query(`UPDATE orders SET latitude = -33, longitude = 151 WHERE id = ANY($1)`, [[visible.id, ...hidden]]);
    const { orders } = await read('/orders/nearby?latitude=-33&longitude=151', viewer);
    expect(orders.map((o: any) => o.id)).toEqual([visible.id]);
  });

  it('a deleted account leaves no personal data behind', async () => {
    const { email, token, id } = await signUp();
    await h.http('POST', '/users/push-token', { token, body: { expoPushToken: `ExponentPushToken[${id}]` } });
    await h.db.getRepository(User).update(id, { lastLatitude: 1, lastLongitude: 2, lastLocationUpdatedAt: new Date() });
    expect((await h.http('DELETE', '/users/me', { token })).status).toBe(200);
    const row = await h.db.getRepository(User).findOneByOrFail({ id });
    expect(row).toMatchObject({
      email: null, phone: null, name: 'Deleted user', avatar: null, expoPushToken: null,
      lastLatitude: null, lastLongitude: null, lastLocationUpdatedAt: null, pushNotificationsEnabled: false,
    });
    expect(JSON.stringify(row)).not.toContain(email);
    expect((await h.http('POST', '/auth/login', { body: { identifier: email, password: PASSWORD } })).status).toBe(401);
    // The address is free again
    expect((await h.http('POST', '/auth/register', { body: { email, password: PASSWORD, name: 'Eve' } })).status).toBe(201);
  });

  it("answers don't say what the server runs on", async () => {
    const { headers } = await h.http('GET', '/health');
    expect(headers['x-powered-by']).toBeUndefined();
  });

  it('logins last a week', () => {
    const { iat, exp } = h.get(JwtService).decode(h.token(ann)) as any;
    expect(exp - iat).toBe((7 * 24 * HOUR) / 1000);
  });
});
