import { randomUUID } from 'crypto';
import { OrderPaymentStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/**
 * Every field a person (or a script) can send, at and around its limits.
 * h.http() also fails a test when the server breaks or gives away a secret.
 */
let h: Harness;
let ann: User;

beforeAll(async () => {
  // Hundreds of gigs from one person
  process.env.RATE_LIMITS = 'off';
  h = await Harness.start();
  ann = await h.user('Ann');
});
afterAll(async () => {
  delete process.env.RATE_LIMITS;
  await h.stop();
});

type Case = [description: string, value: unknown, stored: unknown];
const REFUSED = Symbol('refused');
const show = (v: unknown) => (v === REFUSED ? 'refused' : 'accepted');

const ZERO_WIDTH = '\u200b';
const HOSTILE: Array<[string, string]> = [
  ['HTML', '<script>alert(1)</script>'],
  ['an image tag', '<img src=x onerror=alert(1)>'],
  ['SQL in quotes', "'; DROP TABLE orders; --"],
  ['an SQL condition', "' OR '1'='1"],
  ['a template', '{{7*7}} ${7*7} <%= 7*7 %>'],
  ['a path', '../../../etc/passwd'],
  ['a format string', '%s%s%n%x'],
  ['a backslash', 'a\\b\\\\c'],
  ['quotes', `"double" 'single' \`back\``],
  ['a prototype key', '__proto__'],
  ['the word null', 'null'],
  ['the word undefined', 'undefined'],
  ['a new line', 'one\ntwo'],
  ['Chinese', '帮我搬家到三楼'],
  ['Arabic', 'مساعدة في النقل'],
  ['emoji', 'Move 📦📦 today 💪🏽'],
  ['a family emoji', '👨‍👩‍👧‍👦 needs help'],
  ['accents', 'Déménagement à Genève'],
  ['a zero-width space', `in${ZERO_WIDTH}side`],
  ['a right-to-left mark', 'left\u202eright'],
];

/** What a text field must do with anything thrown at it. */
/** Whatever needs at least one character is a title or a name, and those are one line. */
function textCases({ min, max, required, nullable }: { min: number; max: number; required: boolean; nullable: boolean }): Case[] {
  const atLeast = (text: string) => (text.length >= min ? text : REFUSED);
  return [
    ['nothing', undefined, required ? REFUSED : undefined],
    ['null', null, nullable ? null : REFUSED],
    ['a number', 12345, REFUSED],
    ['a boolean', true, REFUSED],
    ['an object', { a: 1 }, REFUSED],
    ['a list', ['text'], REFUSED],
    ['empty text', '', atLeast('')],
    ['only spaces', '    ', atLeast('')],
    ['only a NUL byte', '\u0000', atLeast('')],
    ['only zero-width characters', `${ZERO_WIDTH}\u2060\ufeff`, atLeast('')],
    ['only fillers that look like nothing', '\u3164\u2800', atLeast('')],
    ['one letter', 'x', atLeast('x')],
    ['the shortest allowed', 'x'.repeat(Math.max(min, 1)), 'x'.repeat(Math.max(min, 1))],
    ['one more than the shortest', 'x'.repeat(min + 1), 'x'.repeat(min + 1)],
    ['one less than the longest', 'x'.repeat(max - 1), 'x'.repeat(max - 1)],
    ['the longest allowed', 'x'.repeat(max), 'x'.repeat(max)],
    ['one more than the longest', 'x'.repeat(max + 1), REFUSED],
    ['far too long', 'x'.repeat(max * 10), REFUSED],
    ['the longest with spaces around it', `  ${'x'.repeat(max)}  `, 'x'.repeat(max)],
    ['a NUL byte inside', 'be\u0000fore', 'before'],
    ...HOSTILE.map(([what, text]): Case => [what, text, min ? text.replace('\n', ' ') : text]),
  ];
}

const table = (cases: Case[]) =>
  cases.map(([what, value, stored]): [string, string, unknown, unknown] => [show(stored), what, value, stored]);

const ORDER = { title: 'Carry boxes', description: 'Two boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9 };

/** Send one field and compare what was stored with what should have been. */
async function check(request: { method: string; path: string; body: object; as?: User }, stored: unknown, read: (body: any) => unknown) {
  const { method, path, body, as } = request;
  const r = await h.http(method, path, { as, body });
  if (stored === REFUSED) {
    expect(r.status).toBe(400);
    // The app shows this in an alert, so it has to be one readable text
    expect(typeof r.body.message).toBe('string');
    expect(r.body.message.length).toBeGreaterThan(0);
    return;
  }
  expect([200, 201]).toContain(r.status);
  if (stored !== undefined) expect(read(r.body)).toEqual(stored);
}

describe('Posting a gig', () => {
  const post = (field: string, value: unknown, stored: unknown, as = (n: unknown) => n) =>
    check({ method: 'POST', path: '/orders', as: ann, body: { ...ORDER, [field]: value } }, stored, (b) => as(b.order[field]));

  describe('title', () => {
    it.each(table(textCases({ min: 1, max: 100, required: true, nullable: false })))('%s: %s', (_, __, value, stored) =>
      post('title', value, stored),
    );
  });

  describe('description', () => {
    it.each(table(textCases({ min: 0, max: 1000, required: false, nullable: true })))('%s: %s', (_, __, value, stored) =>
      post('description', value, stored),
    );
  });

  describe('reward ($10 to $200)', () => {
    it.each(
      table([
        ...[undefined, null, '', '20', 'abc', '20 dollars', true, [20], { amount: 20 }].map((v): Case => [`${JSON.stringify(v)}`, v, REFUSED]),
        ...[0, -0.01, -10, -200, 0.01, 1, 5, 9, 9.98, 9.99, 200.01, 201, 250, 999, 1000, 9999.99, 10000, 10000.01, 1e9, 1e21, -1e21].map(
          (v): Case => [`$${v}`, v, REFUSED],
        ),
        ...[10.001, 19.999, 20.123, 100.0001, 10.005].map((v): Case => [`a fraction of a cent, $${v}`, v, REFUSED]),
        ...[10, 10.01, 10.1, 10.99, 11, 12.34, 12.5, 15, 19.99, 20, 25, 33.33, 49.95, 50, 66.67, 75, 99.99, 100, 123.45, 150, 199, 199.99, 200].map(
          (v): Case => [`$${v}`, v, v],
        ),
      ]),
    )('%s: %s', (_, __, value, stored) => post('rewardAmount', value, stored, Number));
  });

  describe.each([
    ['latitude', 90],
    ['longitude', 180],
  ])('%s', (field, max) => {
    it.each(
      table([
        ...[undefined, null, '', '40.8', 'north', true, [40], {}, max + 0.0001, -max - 0.0001, max + 1, -max - 1, 999, -999, 1e9].map(
          (v): Case => [`${JSON.stringify(v)}`, v, REFUSED],
        ),
        ...[0, 0.000001, -0.000001, 1, -1, 40.8, -40.8, max - 0.000001, max, -max + 0.000001, -max].map((v): Case => [`${v}`, v, v]),
      ]),
    )('%s: %s', (_, __, value, stored) => post(field, value, stored, Number));
  });

  it('posting again with the same id gives the same gig, and never touches someone else’s', async () => {
    const post = (as: User, id: string, title = 'Carry boxes') =>
      h.http('POST', '/orders', { as, body: { ...ORDER, id, title } });
    const ben = await h.user('Ben');
    const id = randomUUID();
    expect((await post(ann, id)).body.order.id).toBe(id);
    expect((await post(ann, id)).body.order.id).toBe(id);
    const before = await h.order(id);
    expect((await post(ben, id, 'Mine now')).status).toBe(400);
    expect(await h.order(id)).toEqual(before);
    // Nor does a late second try undo the payment, or what was edited meanwhile
    await h.set(id, { paymentStatus: OrderPaymentStatus.PAID, title: 'Carry two boxes' });
    const paid = await h.order(id);
    expect((await post(ann, id)).body.order).toMatchObject({ id, title: 'Carry two boxes', paymentStatus: 'PAID' });
    expect(await h.order(id)).toEqual(paid);
    for (const bad of ['abc', '', null, 1]) expect((await post(ann, bad as string)).status).toBe(400);
    expect((await h.http('PUT', `/orders/${id}`, { as: ann, body: { id: randomUUID() } })).status).toBe(400);
  });

  // Anything that decides money, ownership or progress is up to the server
  it.each([
    ['status', 'COMPLETED'],
    ['paymentStatus', 'PAID'],
    ['escrowedAmount', 1000],
    ['requesterId', randomUUID()],
    ['requester', { id: randomUUID() }],
    ['helperId', randomUUID()],
    ['paymentIntentId', 'pi_1'],
    ['stripeChargeId', 'ch_1'],
    ['stripeTransferId', 'tr_1'],
    ['stripeRefundId', 're_1'],
    ['acceptedAt', '2020-01-01'],
    ['doneAt', '2020-01-01'],
    ['disputedAt', '2020-01-01'],
    ['chargebackAt', '2020-01-01'],
    ['completedAt', '2020-01-01'],
    ['createdAt', '2020-01-01'],
    ['anything', 1],
  ])("can't set %s", async (field, value) => {
    const created = await h.http('POST', '/orders', { as: ann, body: { ...ORDER, [field]: value } });
    expect(created.status).toBe(400);
    const { id } = await h.paidOrder(ann);
    const before = await h.order(id);
    const edited = await h.http('PUT', `/orders/${id}`, { as: ann, body: { [field]: value } });
    expect(edited.status).toBe(400);
    expect(await h.order(id)).toEqual(before);
  });
});

describe('Editing a gig', () => {
  let id: string;
  beforeAll(async () => {
    id = (await h.paidOrder(ann)).id;
  });
  const put = (body: object, stored: unknown, field: string) =>
    check({ method: 'PUT', path: `/orders/${id}`, as: ann, body }, stored, (b) => b.order[field]);

  describe('title', () => {
    it.each(table(textCases({ min: 1, max: 100, required: false, nullable: false })))('%s: %s', (_, __, value, stored) =>
      put({ title: value }, stored, 'title'),
    );
  });
  describe('description', () => {
    it.each(table(textCases({ min: 0, max: 1000, required: false, nullable: true })))('%s: %s', (_, __, value, stored) =>
      put({ description: value }, stored, 'description'),
    );
  });
  it.each([null, '20', 0, 19.99, 20.01, 21, -20, 20.001, true, {}, []])('the paid reward stays $20 when sent %j', async (rewardAmount) => {
    expect((await h.http('PUT', `/orders/${id}`, { as: ann, body: { rewardAmount } })).status).toBe(400);
    expect(Number((await h.order(id)).rewardAmount)).toBe(20);
  });
});

describe('Signing up', () => {
  const PASSWORD = 'Sunny123day';
  const email = () => `${randomUUID()}@test.com`;
  const register = (body: object, stored: unknown, read: (b: any) => unknown) =>
    check({ method: 'POST', path: '/auth/register', body: { email: email(), password: PASSWORD, name: 'Eve', ...body } }, stored, read);

  describe('name', () => {
    it.each(table(textCases({ min: 1, max: 50, required: true, nullable: false })))('%s: %s', (_, __, name, stored) =>
      register({ name }, stored, (b) => b.user.name),
    );
  });

  describe('email', () => {
    const n = () => randomUUID().slice(0, 8);
    it.each(
      table([
        ...[undefined, null, '', ' ', 5, true, {}, ['a@test.com']].map((v): Case => [`${JSON.stringify(v)}`, v, REFUSED]),
        ...[
          'plain', '@test.com', 'a@', 'a@b', 'a b@test.com', 'a@te st.com', 'a@@test.com', 'a@test..com', '.a@test.com', 'a.@test.com',
          'a..b@test.com', 'a@test.com, b@test.com', 'a@test.com\nBcc: b@test.com', 'a@-test.com', 'a@test.c',
          'Ann <a@test.com>', 'javascript:alert(1)', `${'a'.repeat(65)}@test.com`, `a@${'b'.repeat(250)}.com`, 'a@[127.0.0.1]', 'a@test.com.',
        ].map((v): Case => [JSON.stringify(v).slice(0, 40), v, REFUSED]),
        ...[`a${n()}@test.com`, `a.b${n()}@test.com`, `a+tag${n()}@test.com`, `a_${n()}@mail.test.co.uk`, `1${n()}@1test.com`, `a-${n()}@te-st.com`].map(
          (v): Case => [v, v, v],
        ),
        ...[`  B${n()}@Test.COM `, `UPPER${n()}@TEST.COM`].map((v): Case => [`${v} becomes lower case`, v, v.trim().toLowerCase()]),
      ]),
    )('%s: %s', (_, __, value, stored) => register({ email: value }, stored, (b) => b.user.email));
  });

  const PASSWORDS: Array<[string, unknown, boolean]> = [
    ['nothing', undefined, false],
    ['null', null, false],
    ['a number', 12345678, false],
    ['a list', ['Sunny123day'], false],
    ['empty', '', false],
    ['7 characters', 'Sunny12', false],
    ['8 characters', 'Sunny123', true],
    ['9 characters', 'Sunny1234', true],
    ['127 characters', 'Aa1' + 'x'.repeat(124), true],
    ['128 characters', 'Aa1' + 'x'.repeat(125), true],
    ['129 characters', 'Aa1' + 'x'.repeat(126), false],
    ['10,000 characters', 'Aa1' + 'x'.repeat(9997), false],
    ['no capital', 'sunny123day', false],
    ['no small letter', 'SUNNY123DAY', false],
    ['no digit', 'SunnySunnyDay', false],
    ['only digits', '1234567890', false],
    ['spaces inside', 'Sunny 123 day', true],
    ['symbols', 'Sunny123!@#$%^&*()', true],
    ['Chinese characters as well', 'Sunny123密码', true],
    ['emoji as well', 'Sunny123🔑', true],
    ['quotes', `Sunny123'";--`, true],
  ];

  describe('password', () => {
    it.each(PASSWORDS)('%s', async (_, password, ok) => {
      const address = email();
      await register({ email: address, password }, ok ? address : REFUSED, (b) => b.user.email);
      const login = await h.http('POST', '/auth/login', { body: { identifier: address, password } });
      expect(login.status).toBe(ok ? 201 : typeof password === 'string' ? 401 : 400);
    });
  });

  describe('changing the password later', () => {
    it.each(PASSWORDS.filter(([what]) => what !== 'nothing'))('%s', async (_, newPassword, ok) => {
      const { body } = await h.http('POST', '/auth/register', { body: { email: email(), password: PASSWORD, name: 'Eve' } });
      const r = await h.http('PATCH', '/users/me', { token: body.token, body: { currentPassword: PASSWORD, newPassword } });
      expect(r.status).toBe(ok ? 200 : 400);
      const old = await h.http('POST', '/auth/login', { body: { identifier: body.user.email, password: PASSWORD } });
      expect(old.status).toBe(ok ? 401 : 201);
    });
  });

  describe('phone', () => {
    const phone = `+1${Date.now()}`;
    it.each(
      table([
        ['nothing', undefined, null],
        ['null', null, null],
        ['empty text', '', null],
        ['only spaces', '   ', null],
        ['a phone number', phone, phone],
        ['spaces around it', ` ${phone}9 `, `${phone}9`],
        ['32 characters', phone.padEnd(32, '1'), phone.padEnd(32, '1')],
        ['33 characters', phone.padEnd(33, '1'), REFUSED],
        ['a number', 12125550100, REFUSED],
        ['an object', {}, REFUSED],
      ]),
    )('%s: %s', (_, __, value, stored) => register({ phone: value }, stored, (b) => b.user.phone ?? null));
  });

  it.each([
    ['id', randomUUID()],
    ['balance', 1_000_000],
    ['rating', 5],
    ['emailVerified', true],
    ['stripePayoutsEnabled', true],
    ['stripeAccountId', 'acct_1'],
    ['stripeCustomerId', 'cus_1'],
    ['role', 'admin'],
    ['isAdmin', true],
    ['deletedAt', null],
    ['sessionsValidFrom', '2020-01-01'],
    ['avatar', 'https://example.com/a.png'],
  ])("can't set %s when signing up or editing the profile", async (field, value) => {
    const body = { email: email(), password: PASSWORD, name: 'Eve', [field]: value };
    expect((await h.http('POST', '/auth/register', { body })).status).toBe(400);
    const before = await h.db.getRepository(User).findOneByOrFail({ id: ann.id });
    expect((await h.http('PATCH', '/users/me', { as: ann, body: { [field]: value } })).status).toBe(400);
    expect(await h.db.getRepository(User).findOneByOrFail({ id: ann.id })).toEqual(before);
  });
});

describe('Profile', () => {
  it.each(table(textCases({ min: 1, max: 50, required: false, nullable: false })))('name %s: %s', (_, __, name, stored) =>
    check({ method: 'PATCH', path: '/users/me', as: ann, body: { name } }, stored, (b) => b.user.name),
  );

  it.each(
    table([
      ...[null, 0, -500, 499, 501, 999, 1500, 5001, 1e9, '1000', true, [1000], {}].map((v): Case => [`${JSON.stringify(v)}`, v, REFUSED]),
      ...[500, 1000, 2000, 5000].map((v): Case => [`${v}`, v, v]),
    ]),
  )('notification radius %s: %s', (_, __, notificationRadius, stored) =>
    check({ method: 'PATCH', path: '/users/me', as: ann, body: { notificationRadius } }, stored, (b) => b.user.notificationRadius),
  );

  it.each([
    [undefined, false], [null, false], ['', false], [123, false], [{}, false], [['ExponentPushToken[a]'], false],
    ['token', false], ['ExponentPushToken[', false], ['ExponentPushToken[abc]', true], ['ExpoPushToken[abc]', true],
    ['ExponentPushToken[a\u0000b]', true], ['x'.repeat(5000), false],
  ])('push token %j', async (expoPushToken, ok) => {
    expect((await h.http('POST', '/users/push-token', { as: ann, body: { expoPushToken } })).status).toBe(ok ? 201 : 400);
  });
});

describe('Searching nearby', () => {
  const search = (query: string) => h.http('GET', `/orders/nearby?${query}`, { as: ann });
  it.each([
    ['', 400], ['latitude=40.8', 400], ['longitude=-73.9', 400], ['latitude=abc&longitude=-73.9', 400],
    ['latitude=NaN&longitude=-73.9', 400], ['latitude=Infinity&longitude=0', 400], ['latitude=91&longitude=0', 400],
    ['latitude=-91&longitude=0', 400], ['latitude=0&longitude=181', 400], ['latitude=0&longitude=-181', 400],
    ['latitude=1&latitude=2&longitude=0', 400], ['latitude[a]=1&longitude=0', 400], ["latitude=1'&longitude=0", 400],
    ['latitude=1;SELECT 1&longitude=0', 400], ['latitude=40.8&longitude=-73.9&extra=1', 400],
    ['latitude=90&longitude=180', 200], ['latitude=-90&longitude=-180', 200], ['latitude=0&longitude=0', 200],
    ['latitude=40.8&longitude=-73.9', 200],
    ...[0, 1, 99, 99.9, -1, 50001, 1e9, 'abc', 'NaN', '1000m'].map((r): [string, number] => [`latitude=40.8&longitude=-73.9&radius=${r}`, 400]),
    ...[100, 100.5, 500, 1000, 2000, 5000, 10000, 49999, 50000].map((r): [string, number] => [`latitude=40.8&longitude=-73.9&radius=${r}`, 200]),
  ])('%s gives %d', async (query, status) => {
    expect((await search(query)).status).toBe(status);
  });
});

describe('Reports', () => {
  const report = (body: object) => h.http('POST', '/reports', { as: ann, body });
  it.each(['SPAM', 'INAPPROPRIATE', 'HARASSMENT', 'SCAM', 'SAFETY', 'OTHER'])('accepts %s', async (reason) => {
    expect((await report({ orderId: randomUUID(), reason })).status).toBe(201);
  });
  it.each([undefined, null, '', 'spam', 'NOPE', 1, true, {}, ['SPAM']])('refuses the reason %j', async (reason) => {
    expect((await report({ orderId: randomUUID(), reason })).status).toBe(400);
  });
  it.each(['reportedUserId', 'orderId', 'messageId'])('checks %s', async (field) => {
    for (const bad of ['', '1', 5, {}, `${randomUUID()}'`, '\u0000']) {
      expect((await report({ [field]: bad, reason: 'SPAM' })).status).toBe(400);
    }
    expect((await report({ [field]: randomUUID(), reason: 'SPAM' })).status).toBe(201);
  });
  it.each(
    table(
      textCases({ min: 0, max: 1000, required: false, nullable: true })
        // Free text for the team, kept as it was typed
        .filter(([what]) => what !== 'the longest with spaces around it'),
    ),
  )('details %s: %s', async (_, __, details, stored) => {
    expect((await report({ orderId: randomUUID(), reason: 'OTHER', details })).status).toBe(stored === REFUSED ? 400 : 201);
  });
  it('a password whose only capital is Ü or Ñ has one', async () => {
    for (const password of ['Über2024x', 'Ñandú2024'])
      expect((await h.http('POST', '/auth/register', { body: { email: `${randomUUID()}@test.com`, password, name: 'Eve' } })).status).toBe(201);
    for (const password of ['über2024x', 'ÜBER2024X', 'Übermorgen'])
      expect((await h.http('POST', '/auth/register', { body: { email: `${randomUUID()}@test.com`, password, name: 'Eve' } })).status).toBe(400);
  });

  it('needs a subject, and not yourself', async () => {
    expect((await report({ reason: 'SPAM' })).status).toBe(400);
    expect((await report({ reason: 'SPAM', reportedUserId: ann.id })).status).toBe(400);
  });
});

describe('Ids in the address', () => {
  const ENDPOINTS = [
    ['GET', '/orders/:id'], ['PUT', '/orders/:id'], ['POST', '/orders/:id/accept'], ['POST', '/orders/:id/complete'],
    ['POST', '/orders/:id/cancel'], ['POST', '/orders/:id/mark-done'], ['POST', '/orders/:id/dispute'],
    ['POST', '/orders/:id/cancel-request/approve'], ['POST', '/orders/:id/cancel-request/decline'],
    ['GET', '/chat/:id/messages'], ['POST', '/payments/orders/:id/payment-sheet'],
    ['POST', '/users/:id/block'], ['DELETE', '/users/:id/block'],
  ];
  const BAD = ['1', 'null', 'undefined', "'", '%00', '%27%20OR%201=1', '00000000-0000-0000-0000-00000000000', 'g0000000-0000-4000-8000-000000000000', '..%2f..%2fetc', 'x'.repeat(2000)];
  describe.each(ENDPOINTS)('%s %s', (method, path) => {
    it.each(BAD.map((id) => [id.slice(0, 40), id]))('refuses %s', async (_, id) => {
      expect((await h.http(method, path.replace(':id', id), { as: ann, body: method === 'GET' ? undefined : {} })).status).toBe(400);
    });
    it("says so when it doesn't exist", async () => {
      const { status } = await h.http(method, path.replace(':id', randomUUID()), { as: ann, body: method === 'GET' ? undefined : {} });
      // Unblocking someone you never blocked is fine
      expect(status).toBe(method === 'DELETE' ? 200 : 404);
    });
  });
  it.each(['', 'APPROVE', 'yes', 'approve%00', '__proto__', 'constructor'])('refuses the answer "%s"', async (answer) => {
    const { status } = await h.http('POST', `/orders/${randomUUID()}/cancel-request/${answer}`, { as: ann, body: {} });
    expect([400, 404]).toContain(status);
  });
});

describe('Broken requests', () => {
  const POSTS = [
    '/auth/register', '/auth/login', '/auth/forgot-password', '/auth/reset-password', '/auth/verify-email',
    '/orders', '/reports', '/users/push-token', '/wallet/transfer', '/payments/orders/x/payment-sheet',
  ];
  const BODIES: Array<[string, string]> = [
    ['half a JSON object', '{"title": "x"'],
    ['no JSON at all', 'hello'],
    ['null', 'null'],
    ['a list', '[]'],
    ['a list of nulls', '[null]'],
    ['a text', '"text"'],
    ['nothing', ''],
    ['an empty object', '{}'],
    ['a prototype attack', '{"__proto__": {"isAdmin": true}, "constructor": {"prototype": {"isAdmin": true}}}'],
    ['deep nesting', '{"a":'.repeat(500) + '1' + '}'.repeat(500)],
  ];
  describe.each(POSTS)('POST %s', (path) => {
    // The code is counted as a wrong guess, which is refused as well
    const unverified = () => h.user('New', false, { emailVerified: false });
    it.each(BODIES)('refuses %s', async (_, body) => {
      const { status } = await h.http('POST', path, { as: await unverified(), body });
      expect([400, 403]).toContain(status);
      expect(({} as any).isAdmin).toBeUndefined();
    });
    it('refuses a body of 1 MB', async () => {
      expect((await h.http('POST', path, { as: ann, body: { title: 'x'.repeat(1_000_000) } })).status).toBe(413);
    });
    it('refuses a form', async () => {
      const headers = { 'Content-Type': 'text/plain' };
      expect([400, 403]).toContain((await h.http('POST', path, { as: await unverified(), body: 'title=x', headers })).status);
    });
  });
});

describe('Logging in and resetting a password', () => {
  it.each([undefined, null, '', 5, true, {}, [], { $ne: null }])('refuses %j as a login', async (value) => {
    for (const body of [{ identifier: value, password: 'Sunny123day' }, { identifier: ann.email, password: value }]) {
      const { status } = await h.http('POST', '/auth/login', { body });
      expect(status).toBe(value === '' ? 401 : 400);
    }
  });
  it.each([...HOSTILE, ['a NUL byte', 'a\u0000b'], ['a very long text', 'x'.repeat(50_000)]])('survives %s as a login', async (_, text) => {
    expect((await h.http('POST', '/auth/login', { body: { identifier: text, password: 'x' } })).status).toBe(401);
    expect((await h.http('POST', '/auth/login', { body: { identifier: ann.email, password: text } })).status).toBe(401);
  });
  it.each([undefined, null, '', 'abc', 12345678, '1234567', '123456789', '1234567a', ' 12345678', '１２３４５６７８', ['12345678']])(
    'refuses the reset code %j',
    async (code) => {
      const body = { email: ann.email, code, newPassword: 'Sunny123day' };
      expect((await h.http('POST', '/auth/reset-password', { body })).status).toBe(400);
    },
  );
  it.each([undefined, null, '', '12345', '1234567', 'abcdef', {}, [], 123456, '\u0000'])('refuses the sign-up code %j', async (code) => {
    const user = await h.user('New', false, { emailVerified: false, emailVerificationCodeHash: 'a'.repeat(64), emailVerificationExpiresAt: new Date(Date.now() + 1e6) });
    expect((await h.http('POST', '/auth/verify-email', { as: user, body: { code } })).status).toBe(400);
  });
  it.each([
    ['', 200], ['limit=1', 200], ['limit=50', 200], ['limit=100', 200],
    ['limit=0', 400], ['limit=-1', 400], ['limit=101', 400], ['limit=abc', 400], ['limit=1e9', 200], ['limit[]=5', 200],
  ])('transactions?%s gives %d', async (query, status) => {
    expect((await h.http('GET', `/wallet/transactions?${query}`, { as: ann })).status).toBe(status);
  });
});
