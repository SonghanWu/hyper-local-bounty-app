import { ConfigService } from '@nestjs/config';
import { EmailVerificationService } from '../src/auth/email-verification.service';
import { PasswordResetService } from '../src/auth/password-reset.service';
import { MailService } from '../src/mail/mail.service';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/** Shortcuts for tests and development that must not exist in production. */
let h: Harness;
let ann: User;
let ben: User;
let before: string;
jest.setTimeout(30000);

/** The same service as in the app, as it starts with these settings. Mail is still "log", the risky case. */
const startedWith = (Service: new (...args: any[]) => any, env: Record<string, string>) => {
  const running = h.get(Service) as any;
  const config = { get: (name: string) => env[name] } as ConfigService;
  const started =
    Service === PasswordResetService
      ? new Service(running.usersRepository, running.mailService, running.usersService, running.rateLimit, config)
      : new Service(running.usersRepository, running.mailService, running.rateLimit, config);
  return started;
};

const isConfirmed = async ({ id }: User) => (await h.db.getRepository(User).findOneByOrFail({ id })).emailVerified;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());
beforeEach(async () => {
  before = process.env.NODE_ENV;
  [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
  h.mails.length = 0;
});
afterEach(() => void (process.env.NODE_ENV = before));

it('never answers with the code that resets a password, and mails it', async () => {
  expect(h.get(MailService).isLogDriver).toBe(true);
  expect(await startedWith(PasswordResetService, { NODE_ENV: 'test' }).sendCode(ann.email, '10.0.0.1')).toEqual({
    devCode: expect.stringMatching(/^\d{8}$/),
  });

  const production = startedWith(PasswordResetService, { NODE_ENV: 'production' });
  h.mails.length = 0;
  expect(await production.sendCode(ben.email, '10.0.0.1')).toEqual({});
  expect(h.mails.map((m) => m.to)).toEqual([ben.email]);
  expect(h.mails[0].text).toMatch(/\b\d{8}\b/);
});

it('never answers with the code that confirms an address, and confirms none by itself', async () => {
  const domain = 'trusted.example';
  const settings = { NODE_ENV: 'production', TEST_AUTO_VERIFY_DOMAIN: domain };
  const cat = await h.user('Cat', false, { email: `cat-${ann.id}@${domain}`, emailVerified: false });

  expect(await startedWith(EmailVerificationService, settings).onRegistered(cat)).toEqual({});
  expect(await isConfirmed(cat)).toBe(false);
  expect(h.mails.map((m) => m.to)).toEqual([cat.email]);

  await startedWith(EmailVerificationService, { ...settings, NODE_ENV: 'test' }).onRegistered(cat);
  expect(await isConfirmed(cat)).toBe(true);
});

it('has no way to hand money to somebody without a gig', async () => {
  process.env.NODE_ENV = 'production';
  const { status } = await h.http('POST', '/wallet/transfer', { as: ann, body: { toUserId: ben.id, amount: 5 } });
  expect(status).toBe(404);
});

it('lets nobody block or report themselves, however their own id is written', async () => {
  for (const id of [ann.id, ann.id.toUpperCase()]) {
    expect((await h.http('POST', `/users/${id}/block`, { as: ann })).status).toBe(400);
    const report = await h.http('POST', '/reports', { as: ann, body: { reportedUserId: id, reason: 'SPAM' } });
    expect(report.status).toBe(400);
  }
  expect(h.mails).toEqual([]);
});
