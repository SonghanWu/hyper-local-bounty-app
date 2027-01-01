import { randomUUID } from 'crypto';
import { MailService } from '../src/mail/mail.service';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';

let h: Harness;
let requester: User;
let helper: User;
let send: jest.Mock;

beforeAll(async () => {
  h = await Harness.start();
  send = h.get(MailService).send as unknown as jest.Mock;
});
afterAll(() => h.stop());
beforeEach(async () => {
  requester = await h.user('Ann', false);
  helper = await h.user('Ben');
  h.mails.length = 0;
});

const PASSWORD = 'Passw0rd1';
const post = (path: string, body: unknown, token?: string) => h.http('POST', path, { body, token });
const signUp = async (name = 'Nia') => {
  const email = `${randomUUID().slice(0, 8)}@example.org`;
  const { status, body } = await post('/auth/register', { email, password: PASSWORD, name });
  expect(status).toBe(201);
  return { email, token: body.token as string, id: body.user.id as string };
};
const mailsTo = (to: string) => h.mails.filter((m) => m.to === to);
const codeFor = (to: string) => mailsTo(to).at(-1).text.match(/code is (\d+)/)[1];
const resetCodeFor = async (email: string) => {
  expect((await post('/auth/forgot-password', { email })).status).toBe(200);
  return codeFor(email);
};
const column = (id: string, values: Partial<User>) => h.db.getRepository(User).update(id, values);
const later = () => new Promise((r) => setTimeout(r, 200));
const mailDownOnce = () => send.mockImplementationOnce(async () => Promise.reject(new Error('mail provider down')));
const teamMailDownOnce = () => {
  const working = send.getMockImplementation();
  let failed = false;
  send.mockImplementation(async (to: string, subject: string, text: string) => {
    if (to === 'team@example.com' && !failed) {
      failed = true;
      throw new Error('mail provider down');
    }
    return working(to, subject, text);
  });
  return () => send.mockImplementation(working);
};

describe('Codes in emails, followed to the end', () => {
  it('a sign-up code works for its own account only, and not after it expired', async () => {
    const nia = await signUp();
    const oto = await signUp('Oto');
    const first = codeFor(nia.email);
    if (first !== codeFor(oto.email)) {
      expect((await post('/auth/verify-email', { code: first }, oto.token)).status).toBe(400);
    }

    await column(nia.id, { emailVerificationExpiresAt: new Date(Date.now() - 1000) });
    expect((await post('/auth/verify-email', { code: first }, nia.token)).status).toBe(400);

    await column(nia.id, { emailVerificationSentAt: new Date(Date.now() - HOUR) });
    expect((await post('/auth/resend-verification', {}, nia.token)).status).toBe(200);
    expect((await post('/auth/verify-email', { code: codeFor(nia.email) }, nia.token)).status).toBe(200);
  });

  it('a reset code sets the password once, for its own account only', async () => {
    const nia = await signUp();
    const oto = await signUp('Oto');
    const code = await resetCodeFor(nia.email);
    await resetCodeFor(oto.email);
    const reset = (email: string) => post('/auth/reset-password', { email, code, newPassword: 'N3wPassword' });

    if (code !== codeFor(oto.email)) expect((await reset(oto.email)).status).toBe(400);
    expect((await reset(` ${nia.email.toUpperCase()} `)).status).toBe(200);
    expect((await reset(nia.email)).status).toBe(400);
    expect((await h.http('GET', '/auth/me', { token: nia.token })).status).toBe(401);
    expect((await post('/auth/login', { identifier: nia.email, password: 'N3wPassword' })).status).toBe(201);
  });
});

describe('Forgotten again straight after', () => {
  const login = (nia: { email: string }, password: string) => post('/auth/login', { identifier: nia.email, password });
  const resetAgain = async (nia: { email: string }) => {
    h.mails.length = 0;
    const code = await resetCodeFor(nia.email);
    expect((await post('/auth/reset-password', { email: nia.email, code, newPassword: 'F0urthPassword' })).status).toBe(200);
    expect((await login(nia, 'F0urthPassword')).status).toBe(201);
  };

  it('a new code comes at once after the last one was used', async () => {
    const nia = await signUp();
    const code = await resetCodeFor(nia.email);
    expect((await post('/auth/reset-password', { email: nia.email, code, newPassword: 'N3wPassword' })).status).toBe(200);
    await resetAgain(nia);
  });

  it('and after a password change made the last one useless', async () => {
    const nia = await signUp();
    await resetCodeFor(nia.email);
    const changed = await h.http('PATCH', '/users/me', {
      token: nia.token,
      body: { currentPassword: PASSWORD, newPassword: 'N3wPassword' },
    });
    expect(changed.status).toBe(200);
    await resetAgain(nia);
  });
});

describe('The mail provider is down', () => {
  it('after a failed sign-up mail, "send again" works straight away', async () => {
    mailDownOnce();
    const nia = await signUp();
    expect(mailsTo(nia.email)).toEqual([]);

    const again = await post('/auth/resend-verification', {}, nia.token);
    expect(again.status).toBe(200);
    expect((await post('/auth/verify-email', { code: codeFor(nia.email) }, nia.token)).status).toBe(200);
  });

  it('a failed reset mail looks no different, and a later try delivers a code', async () => {
    const nia = await signUp();
    h.mails.length = 0;
    mailDownOnce();
    expect((await post('/auth/forgot-password', { email: nia.email })).status).toBe(200);
    await column(nia.id, { passwordResetSentAt: new Date(Date.now() - 61_000) });
    const code = await resetCodeFor(nia.email);
    expect((await post('/auth/reset-password', { email: nia.email, code, newPassword: 'N3wPassword' })).status).toBe(200);
  });

  it('marking work done and reporting a problem still succeed', async () => {
    const order = await h.acceptedOrder(requester, helper);
    send.mockImplementationOnce(async () => Promise.reject(new Error('mail provider down')));
    expect((await h.http('POST', `/orders/${order.id}/mark-done`, { as: helper })).status).toBeLessThan(300);
    await later();
    mailDownOnce();
    expect((await h.http('POST', `/orders/${order.id}/dispute`, { as: requester })).status).toBeLessThan(300);
    await later();
    expect((await h.order(order.id)).disputedAt).not.toBeNull();
  });

  it('a dispute left for the team still reaches them after the mail comes back', async () => {
    jest.spyOn((h.orders as any).disputeJudge, 'judge').mockResolvedValue({
      decision: 'needs_human',
      confidence: 0,
      reason: 'Nothing to go on.',
    });
    const order = await h.disputedOrder(requester, helper);
    const restore = teamMailDownOnce();
    await h.orders.settleDisputes();
    await later();
    await h.orders.settleDisputes();
    await later();
    restore();
    expect(h.teamMails('Dispute needs a person').filter((m) => m.text.includes(order.id))).toHaveLength(1);
  });

  it.each([
    ['a failed refund', 'refund.failed', 'refund failed', true],
    ['a chargeback', 'charge.dispute.created', 'chargeback opened', false],
  ])('%s still reaches the team after the mail comes back, once', async (_, type, subject, cancelled) => {
    const order = await h.paidOrder(requester);
    if (cancelled) await h.orders.cancelOrder(order.id, requester.id);
    await later();
    const event = { id: `x_${order.id}`, payment_intent: order.paymentIntentId };
    const restore = teamMailDownOnce();
    expect(await h.webhook(type, event)).toBe(200);
    expect(h.teamMails(subject)).toHaveLength(0);
    await h.orders.retryTeamMails();
    await h.orders.retryTeamMails();
    restore();
    const mails = h.teamMails(subject);
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain(order.id);
    const { body } = await h.http('GET', `/orders/${order.id}`, { token: h.token(requester) });
    expect(JSON.stringify(body)).not.toMatch(/unsentTeamMail/);
  });
});

describe('What goes into an email', () => {
  it('goes to the right person, keeps typed text as typed, and keeps it out of the subject', async () => {
    const title = 'Fix <b>"Tom & Jo\'s"</b>\r\nBcc: x@example.org';
    const posted = await h.paidOrder(requester);
    await h.set(posted.id, { title });
    await h.orders.acceptOrder(posted.id, helper.id);
    await later();
    h.mails.length = 0;

    await h.orders.markDone(posted.id, helper.id);
    await later();

    expect(h.mails.map((m) => m.to)).toEqual([requester.email]);
    expect(h.mails[0].subject).toBe('News about your PinGig gig');
    expect(h.mails[0].text).toContain('Hi Ann,');
    expect(h.mails[0].text).toContain(title);
  });
});

describe('Reports', () => {
  it('can still be made about a cancelled gig and a person who has left', async () => {
    const order = await h.acceptedOrder(requester, helper);
    await h.orders.cancelOrder(order.id, helper.id);
    await h.orders.cancelOrder(order.id, requester.id);
    expect((await h.http('DELETE', '/users/me', { as: helper })).status).toBe(200);

    for (const about of [{ orderId: order.id }, { reportedUserId: helper.id }]) {
      const made = await post('/reports', { ...about, reason: 'SAFETY' }, h.token(requester));
      expect(made.status).toBe(201);
    }
  });
});
