import { createHash, randomUUID } from 'crypto';
import { AddressInfo, createConnection, createServer, Socket as NetSocket } from 'net';
import { io, Socket } from 'socket.io-client';
import { EmailVerificationService } from '../src/auth/email-verification.service';
import { MailService } from '../src/mail/mail.service';
import { RedisService } from '../src/redis/redis.service';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';
import { secondServer } from './two-servers';

/** The limits switched on, with the people they are about behind them. */
let a: Harness;
let b: Harness;
let port = 0;
const oldPort = process.env.REDIS_PORT;
const open: Socket[] = [];
const PASSWORD = 'Sunny123day';
jest.setTimeout(90000);

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: () => unknown, ms = 15000) => {
  for (const end = Date.now() + ms; !(await what()); await pause(20)) {
    if (Date.now() > end) throw new Error(`Never happened: ${what}`);
  }
};
const within = <T>(ms: number, work: Promise<T>) =>
  Promise.race([work, pause(ms).then(() => 'no answer' as const)]);

/** The way to Redis, which can be cut, or go silent without closing. */
const wires = new Set<NetSocket>();
let silent = false;
const way = createServer((near) => {
  const far = createConnection(Number(oldPort ?? 6379), process.env.REDIS_HOST ?? 'localhost');
  for (const [from, to] of [[near, far], [far, near]]) {
    wires.add(from);
    from.pipe(to);
    if (silent) from.pause();
    from.on('error', () => undefined);
    from.on('close', () => (wires.delete(from), to.destroy()));
  }
});
const openWay = () => new Promise<void>((resolve) => way.listen(port, resolve));
const ready = () => [a, b].map((s) => s.get(RedisService).getClient().isReady);
async function stopRedis() {
  way.close();
  wires.forEach((wire) => wire.destroy());
  await until(() => ready().every((up) => !up));
}
async function restoreRedis() {
  silent = false;
  wires.forEach((wire) => wire.resume());
  if (!way.listening) await openWay();
  await until(() => ready().every(Boolean));
}

beforeAll(async () => {
  await openWay();
  port = (way.address() as AddressInfo).port;
  process.env.REDIS_PORT = `${port}`;
  a = await Harness.start();
  b = await secondServer(a);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(async () => {
  await restoreRedis();
  await b.stop();
  await a.stop();
  way.close();
  if (oldPort === undefined) delete process.env.REDIS_PORT;
  else process.env.REDIS_PORT = oldPort;
});
afterEach(async () => {
  open.splice(0).forEach((s) => s.disconnect());
  await restoreRedis();
});

/** Limits outlast a test run, so every address is new. */
const address = () => `172.${[0, 0, 0].map(() => Math.floor(Math.random() * 256)).join('.')}`;

async function signUp(extra: object = {}) {
  const email = `${randomUUID()}@test.com`;
  const { body } = await a.http('POST', '/auth/register', { body: { email, password: PASSWORD, name: 'Eve', ...extra } });
  return { email, token: body.token as string, id: body.user.id as string };
}
const login = (ip: string, identifier: string, password = PASSWORD, server = a) =>
  server.http('POST', '/auth/login', { ip, body: { identifier, password } });
async function statuses(times: number, request: (i: number) => Promise<{ status: number }>) {
  const seen: number[] = [];
  for (let i = 0; i < times; i++) seen.push((await request(i)).status);
  return seen;
}
const wrongTries = (ip: string, identifier: string, times = 10) =>
  statuses(times, () => login(ip, identifier, 'Wrong123pass'));
const count = (seen: number[], status: number) => seen.filter((s) => s === status).length;

async function connect(namespace: '' | '/chat', token: string) {
  const socket = io(a.url + namespace, { auth: { token }, reconnection: false, forceNew: true, transports: ['websocket'] });
  open.push(socket);
  await new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(null));
    socket.once('connect_error', reject);
  });
  return socket;
}
const ask = (socket: Socket, event: string, data: object) => socket.timeout(15000).emitWithAck(event, data);

describe('Guessing a password or a code', () => {
  it('counts wrong passwords the same when they arrive together', async () => {
    const [{ email }, ip] = [await signUp(), address()];
    const seen = (await Promise.all(Array.from({ length: 40 }, () => login(ip, email, 'Wrong123pass')))).map((r) => r.status);
    expect([count(seen, 401), count(seen, 429)]).toEqual([10, 30]);
  });

  it('counts them for one account however its phone number is typed', async () => {
    const digits = `${Math.floor(1e9 + Math.random() * 8e9)}`;
    const [p, q, r] = [digits.slice(0, 3), digits.slice(3, 6), digits.slice(6)];
    await signUp({ phone: digits });
    const ip = address();
    expect((await login(ip, `${p}-${q}-${r}`)).status).toBe(201);
    expect(count(await wrongTries(ip, digits), 401)).toBe(10);
    expect((await login(ip, `(${p}) ${q}-${r}`, 'Wrong123pass')).status).toBe(429);
  });

  it('gives no extra tries or reset mails for a made-up X-Forwarded-For', async () => {
    const [{ email }, ip] = [await signUp(), address()];
    const seen = await statuses(11, (i) => login(`10.0.${i}.1, ${ip}`, email, 'Wrong123pass'));
    expect(seen).toEqual([...Array(10).fill(401), 429]);
    const mails = await statuses(11, (i) =>
      a.http('POST', '/auth/forgot-password', { ip: `10.1.${i}.1,${ip}`, body: { email: `${randomUUID()}@test.com` } }),
    );
    expect(mails).toEqual([...Array(10).fill(200), 429]);
  });

  /** A fresh reset code, a wrong one, and a way to type either from some address */
  const resetCode = async () => {
    const { email } = await signUp();
    const { body } = await a.http('POST', '/auth/forgot-password', { body: { email } });
    const right: string = body.devResetCode;
    const wrong = right === '00000000' ? '00000001' : '00000000';
    const reset = (ip: string, code: string) =>
      a.http('POST', '/auth/reset-password', { ip, body: { email, code, newPassword: 'Rainy456day' } });
    return { email, right, wrong, reset };
  };

  it("five wrong reset codes from a stranger don't use up the owner's code", async () => {
    const { right, wrong, reset } = await resetCode();
    const stranger = address();
    await Promise.all(Array.from({ length: 30 }, () => reset(stranger, wrong)));
    expect((await reset(address(), right)).status).toBe(200);
  });

  it('stops one address after five wrong reset codes, even with the right one', async () => {
    const { right, wrong, reset } = await resetCode();
    const ip = address();
    for (let i = 0; i < 5; i++) expect((await reset(ip, wrong)).status).toBe(400);
    expect((await reset(ip, right)).status).toBe(400);
  });

  it('stops a reset code after twenty guesses, from however many addresses, also all at once', async () => {
    const { email, right, wrong, reset } = await resetCode();
    await Promise.all(Array.from({ length: 19 }, () => reset(address(), wrong)));
    const column = async () => (await a.db.getRepository(User).findOneBy({ email })).passwordResetAttempts;
    expect(await column()).toBe(19);
    await Promise.all(Array.from({ length: 20 }, () => reset(address(), wrong)));
    expect(await column()).toBe(20);
    // Says no more to a real account than to nobody
    const late = await reset(address(), right);
    const nobody = await a.http('POST', '/auth/reset-password', {
      body: { email: `${randomUUID()}@test.com`, code: right, newPassword: 'Rainy456day' },
    });
    expect([late.status, late.body]).toEqual([400, nobody.body]);
  });

  it('closes an open reset code when the password is changed, and takes one only until it runs out', async () => {
    const users = a.db.getRepository(User);
    const open = await resetCode();
    const sentAgo = (ms: number) => users.update({ email: open.email }, { passwordResetSentAt: new Date(Date.now() - ms) });
    await sentAgo(15 * 60_000 + 1000);
    expect((await open.reset(address(), open.right)).status).toBe(400);
    await sentAgo(15 * 60_000 - 5000);
    expect((await open.reset(address(), open.right)).status).toBe(200);

    const other = await resetCode();
    const { id } = await users.findOneBy({ email: other.email });
    const changed = await a.http('PATCH', '/users/me', {
      as: { id },
      body: { currentPassword: 'Sunny123day', newPassword: 'Windy789day' },
    });
    expect(changed.status).toBe(200);
    expect((await other.reset(address(), other.right)).status).toBe(400);
  });

  it('stops a sign-up code after five guesses, also all at once', async () => {
    const user = await a.user('New', false, { emailVerified: false });
    const sent = (await a.http('POST', '/auth/resend-verification', { as: user, body: {} })).body.devVerificationCode;
    const verify = (code: string) => a.http('POST', '/auth/verify-email', { as: user, body: { code } });
    await Promise.all(Array.from({ length: 20 }, () => verify(sent === '000000' ? '000001' : '000000')));
    expect((await verify(sent)).status).toBe(400);
  });

  it('stops guesses at one account from many addresses, but not its owner at home', async () => {
    const [{ email }, home] = [await signUp(), address()];
    expect((await login(home, email)).status).toBe(201);
    const seen: number[] = [];
    for (let i = 0; i < 11; i++) seen.push(...(await wrongTries(address(), email)));
    expect([count(seen, 401), count(seen, 429)]).toEqual([100, 10]);
    // Even the right password doesn't tell a stranger anything now
    expect((await login(address(), email)).status).toBe(429);
    expect((await login(home, email, 'Wrong123pass')).status).toBe(401);
    expect((await login(home, email)).status).toBe(201);

    // The owner somewhere new gets in with a mailed code
    const away = address();
    expect((await login(away, email)).status).toBe(429);
    const { body } = await a.http('POST', '/auth/forgot-password', { ip: away, body: { email } });
    const newPassword = 'Rainy456day';
    await a.http('POST', '/auth/reset-password', { ip: away, body: { email, code: body.devResetCode, newPassword } });
    expect((await login(away, email, newPassword)).status).toBe(201);
  });

  it('mails one address ten codes a day at most, and the newest one keeps working', async () => {
    const user = await a.user('New', false, { emailVerified: false });
    const ask = async () => {
      await a.db.getRepository(User).update(user.id, { emailVerificationSentAt: null });
      return a.http('POST', '/auth/resend-verification', { as: user, body: {} });
    };
    const seen = [await ask()];
    // Impatient taps are refused for a minute, and don't use the day up
    const taps = await statuses(15, () => a.http('POST', '/auth/resend-verification', { as: user, body: {} }));
    expect(taps).toEqual(Array(15).fill(429));
    // Neither do a database or a mail server that fail
    const [codes, mails] = [a.get(EmailVerificationService) as any, a.get(MailService)];
    for (const [service, method] of [[codes.usersRepository, 'createQueryBuilder'], [mails, 'send']] as const) {
      const broken = jest.spyOn(service as any, method as any).mockImplementation(() => {
        throw new Error('Down');
      });
      for (let i = 0; i < 12; i++) await expect(codes.sendCode(user, { ignoreCooldown: true })).rejects.toThrow('Down');
      broken.mockRestore();
    }
    for (let i = 0; i < 10; i++) seen.push(await ask());
    expect(seen.map((r) => r.status)).toEqual([...Array(10).fill(200), 429]);
    expect(seen[10].body.message).toMatch(/newest one works for 15 minutes/);
    const code = seen[9].body.devVerificationCode;
    expect((await a.http('POST', '/auth/verify-email', { as: user, body: { code } })).status).toBe(200);
  });

  it('mails one address ten reset codes a day at the usual pace, then one an hour', async () => {
    const [{ email }, home] = [await signUp(), address()];
    expect((await login(home, email)).status).toBe(201);
    const users = a.db.getRepository(User);
    /** Whether asking `minutes` after the last mail sends another one */
    const mailedAfter = async (minutes: number, ip = address()) => {
      await users.update({ email }, { passwordResetSentAt: new Date(Date.now() - minutes * 60_000) });
      const { status, body } = await a.http('POST', '/auth/forgot-password', { ip, body: { email } });
      expect(status).toBe(200);
      return !!body.devResetCode;
    };
    // Mails that could not be sent don't use the day up
    const down = jest.spyOn(a.get(MailService), 'send').mockRejectedValue(new Error('Down'));
    try {
      for (let i = 0; i < 12; i++) expect(await mailedAfter(2)).toBe(true);
    } finally {
      down.mockRestore();
    }
    for (let i = 0; i < 10; i++) expect(await mailedAfter(2)).toBe(true);
    expect(await mailedAfter(2)).toBe(false);
    expect(await mailedAfter(59)).toBe(false);
    expect(await mailedAfter(61)).toBe(true);
    // Where the owner logged in before, nothing changes
    expect(await mailedAfter(2, home)).toBe(true);
  });

  it('lets the owner in right after they reset the password', async () => {
    const [{ email }, ip] = [await signUp(), address()];
    // They forgot it, tried until told to stop, then asked for a code
    await wrongTries(ip, email);
    const { body } = await a.http('POST', '/auth/forgot-password', { ip, body: { email } });
    const newPassword = 'Rainy456day';
    const reset = await a.http('POST', '/auth/reset-password', { ip, body: { email, code: body.devResetCode, newPassword } });
    expect(reset.status).toBe(200);
    expect((await login(ip, email, newPassword)).status).toBe(201);
  });
});

describe('Who else a limit reaches', () => {
  it('one person on the campus Wi-Fi using theirs up leaves the others alone', async () => {
    const ip = address();
    const [mine, theirs] = [await signUp(), await signUp()];
    await wrongTries(ip, mine.email, 12);
    expect((await login(ip, theirs.email)).status).toBe(201);
    const [ann, ben] = [await a.user('Ann'), await a.user('Ben')];
    const post = (as: User) =>
      a.http('POST', '/orders', { ip, as, body: { title: 'Boxes', rewardAmount: 20, latitude: 0, longitude: 0 } });
    expect((await statuses(31, () => post(ann))).at(-1)).toBe(429);
    expect((await post(ben)).status).toBe(201);
  });

  it('two servers share one count', async () => {
    const [{ email }, ip] = [await signUp(), address()];
    const seen = await statuses(10, (i) => login(ip, email, 'Wrong123pass', i % 2 ? a : b));
    expect(seen).toEqual(Array(10).fill(401));
    for (const server of [a, b]) expect((await login(ip, email, PASSWORD, server)).status).toBe(429);
  });

  it('ends after the 15 minutes it says, and trying meanwhile does not push that back', async () => {
    const [{ email }, ip] = [await signUp(), address()];
    await wrongTries(ip, email);
    const redis = a.get(RedisService).getClient();
    const key = `rate_limit:${createHash('sha256').update(`login:${email}|${ip}`).digest('hex')}`;
    await redis.expire(key, 30);
    const refused = await login(ip, email);
    expect(refused).toMatchObject({ status: 429, body: { message: expect.stringMatching(/15 minutes/) } });
    await wrongTries(ip, email, 3);
    expect(await redis.ttl(key)).toBeLessThanOrEqual(30);
    await redis.pExpire(key, 50);
    await pause(100);
    expect((await login(ip, email)).status).toBe(201);
  });
});

describe('Using the app a lot', () => {
  it('opening every tab and pulling to refresh, over and over, is never refused', async () => {
    const [ann, ben, ip] = [await a.user('Ann'), await a.user('Ben'), address()];
    const { id } = await a.acceptedOrder(ann, ben);
    const screens = [
      '/auth/me', '/users/me', '/orders/nearby?latitude=40.8&longitude=-73.9', '/orders/my-orders', `/orders/${id}`,
      `/chat/${id}/messages`, '/wallet/balance', '/wallet/transactions', '/payments/connect/status', '/users/me/blocks',
    ];
    for (let round = 0; round < 40; round++) {
      const seen = await Promise.all(screens.map((path) => a.http('GET', path, { ip, as: round % 2 ? ann : ben })));
      // Virtual-credit screens may say no, but never "slow down"
      expect(seen.map((r) => r.status)).not.toContain(429);
    }
  });

  it('a quick back and forth of 100 messages, reconnecting all the time, all gets through', async () => {
    const [ann, ben] = [await a.user('Ann'), await a.user('Ben')];
    const { id: orderId } = await a.acceptedOrder(ann, ben);
    for (let round = 0; round < 20; round++) {
      const phone = await connect('/chat', a.token(round % 2 ? ann : ben));
      expect(await ask(phone, 'join_chat', { orderId })).toHaveProperty('success', true);
      const said = await Promise.all(
        Array.from({ length: 5 }, (_, i) => ask(phone, 'send_message', { id: randomUUID(), orderId, message: `${i}` })),
      );
      expect(said.filter((s) => !s.success)).toEqual([]);
      phone.disconnect();
    }
  });

  it('a phone flooding positions and typing does not stop others being served', async () => {
    const [ann, ben] = [await a.user('Ann'), await a.user('Ben')];
    const { id: orderId } = await a.acceptedOrder(ann, ben);
    const [gps, chat] = [await connect('', a.token(ann)), await connect('/chat', a.token(ann))];
    const flood = Promise.all([
      ...Array.from({ length: 1500 }, () => ask(gps, 'update_location', { latitude: 40.8, longitude: -73.9 })),
      ...Array.from({ length: 500 }, () => ask(chat, 'typing', { orderId, isTyping: true })),
    ]);
    const other = await within(8000, a.http('GET', '/orders/my-orders', { as: ben }));
    expect(other).toMatchObject({ status: 200 });
    const answers = await flood;
    expect(answers.filter((r) => !r.success)).toEqual([]);
  });
});

describe('Redis in trouble', () => {
  it('gone: nobody is turned away for having tried too often', async () => {
    const [{ email }, ip] = [await signUp(), address()];
    await stopRedis();
    expect(await wrongTries(ip, email, 12)).toEqual(Array(12).fill(401));
    expect(await within(5000, login(ip, email))).toMatchObject({ status: 201 });
    expect(await within(5000, signUp())).toHaveProperty('token');
  });

  it('silent, with the connection still open: people can still log in', async () => {
    const [{ email }, ip] = [await signUp(), address()];
    silent = true;
    wires.forEach((wire) => wire.pause());
    const work = login(ip, email);
    const answer = await within(10000, work);
    await restoreRedis();
    await work;
    expect(answer).toMatchObject({ status: 201 });
  });
});
