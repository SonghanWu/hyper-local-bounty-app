import { randomUUID } from 'crypto';
import { EmailVerificationService } from '../src/auth/email-verification.service';
import { MailService } from '../src/mail/mail.service';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

let h: Harness;
let send: jest.Mock;

beforeAll(async () => {
  h = await Harness.start();
  send = h.get(MailService).send as unknown as jest.Mock;
});
afterAll(() => h.stop());

const post = (path: string, body: unknown, token?: string) => h.http('POST', path, { body, token });
const signUp = async (email = `${randomUUID().slice(0, 8)}@example.org`, name = 'Nia') => {
  const { status, body } = await post('/auth/register', { email, password: 'Passw0rd1', name });
  expect(status).toBe(201);
  return { email: body.user.email as string, token: body.token as string, id: body.user.id as string };
};
const codeFor = (to: string) => h.mails.filter((m) => m.to === to).at(-1).text.match(/code is (\d+)/)[1];
const mailDownOnce = () => send.mockImplementationOnce(async () => Promise.reject(new Error('mail provider down')));
/** "Send a new code" a minute later, with mail down. The harness takes no 500, so past the controller. */
const resendWithMailDown = async (id: string) => {
  const users = h.db.getRepository(User);
  await users.update(id, { emailVerificationSentAt: new Date(Date.now() - 61_000) });
  mailDownOnce();
  const codes = h.get(EmailVerificationService);
  await expect(codes.sendCode(await users.findOneByOrFail({ id }))).rejects.toThrow('mail provider down');
};

describe('A code that could not be mailed', () => {
  it('leaves the sign-up code they already have working', async () => {
    const nia = await signUp();
    const first = codeFor(nia.email);
    await resendWithMailDown(nia.id);
    expect((await post('/auth/verify-email', { code: first }, nia.token)).status).toBe(200);
  });

  it('gives a used-up sign-up code no new guesses', async () => {
    const nia = await signUp();
    const first = codeFor(nia.email);
    const wrong = first === '000000' ? '000001' : '000000';
    for (let i = 0; i < 5; i++) await post('/auth/verify-email', { code: wrong }, nia.token);
    await resendWithMailDown(nia.id);
    const answer = await post('/auth/verify-email', { code: first }, nia.token);
    expect(answer.body.message).toMatch(/Too many wrong attempts/);
  });

  it('makes nobody wait to ask for their first reset code again', async () => {
    const nia = await signUp();
    h.mails.length = 0;
    mailDownOnce();
    expect((await post('/auth/forgot-password', { email: nia.email })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    expect((await post('/auth/forgot-password', { email: nia.email })).status).toBe(200);
    const body = { email: nia.email, code: codeFor(nia.email), newPassword: 'N3wPassword' };
    expect((await post('/auth/reset-password', body)).status).toBe(200);
  });
});

describe('Unusual but real sign-ups', () => {
  it('a plus address, capitals, spaces around and an emoji name all get back in', async () => {
    const tag = randomUUID().slice(0, 8);
    const nia = await signUp(`  Nia+Gigs.${tag}@Example.org `, ' Zoë 👩‍🔧 ');
    expect(nia.email).toBe(`nia+gigs.${tag}@example.org`);
    const login = await post('/auth/login', { identifier: ` NIA+gigs.${tag}@example.ORG `, password: 'Passw0rd1' });
    expect(login.status).toBe(201);
    expect(login.body.user.name).toBe('Zoë 👩‍🔧');
  });
});
