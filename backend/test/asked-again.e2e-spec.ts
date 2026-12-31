/** Answers that were slow or never came. */
import * as bcrypt from 'bcrypt';
import { io } from 'socket.io-client';
import { MailService } from '../src/mail/mail.service';
import { RateLimitService } from '../src/redis/rate-limit.service';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { Harness } from './harness';

jest.setTimeout(30000);

const OLD = 'Sunny123day';

let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());
afterEach(() => jest.restoreAllMocks());

const settle = () => new Promise((r) => setTimeout(r, 200));
const sweep = (): Promise<void> => (h.orders as any).sweep();
const member = async () => h.user('Dee', false, { password: await bcrypt.hash(OLD, 4) });
const change = (who: User) =>
  h.http('PATCH', '/users/me', { as: who, body: { currentPassword: OLD, newPassword: 'Rainy456day' } });

describe('The mail about a new password', () => {
  it.each([false, true])('is sent once mail is back, and only once (database out too: %s)', async (databaseToo) => {
    const dee = await member();
    const arrived: string[] = [];
    let down = true;
    jest.spyOn(h.get(MailService), 'send').mockImplementation(async (to, subject, text) => {
      if (down) throw new Error('mail is down');
      if (to === dee.email) arrived.push(`${subject}\n${text}`);
    });
    const real = h.db.getRepository.bind(h.db);
    const out = jest.spyOn(h.db, 'getRepository').mockImplementation((entity: any) => {
      if (!databaseToo || entity?.name !== 'UnsentMail') return real(entity);
      return { insert: async () => Promise.reject(new Error('Connection terminated unexpectedly')) } as any;
    });
    expect((await change(dee)).status).toBe(200);
    await settle();
    out.mockRestore();
    await sweep(); // still down
    down = false;
    await sweep();
    await sweep();
    expect(arrived).toEqual([expect.stringMatching(/password was changed[\s\S]*changed on .* GMT[\s\S]*Forgot password/)]);
  });
});

describe('A password change', () => {
  it('answers from what is stored now', async () => {
    const dee = await member();
    const newer = await bcrypt.hash('Newer789day', 4);
    const limits = h.get(RateLimitService);
    const count = limits.countRequest.bind(limits);
    jest.spyOn(limits, 'countRequest').mockImplementationOnce(async (...args) => {
      await h.db.getRepository(User).update(dee.id, { password: newer });
      return count(...args);
    });
    const answer = await change(dee);
    expect(answer.status).toBe(400);
    expect(answer.body.token).toBeUndefined();
    expect((await h.db.getRepository(User).findOneByOrFail({ id: dee.id })).password).toBe(newer);
  });
});

describe('A live connection', () => {
  it.each(['', '/chat'])('to "%s" goes by the current account', async (namespace) => {
    const dee = await member();
    const users = h.get(UsersService);
    const find = users.findById.bind(users);
    // The answer is on its way while the account changes
    jest.spyOn(users, 'findById').mockImplementationOnce(async (id) => {
      const found = await find(id);
      await users.suspend(id);
      await settle();
      return found;
    });
    const socket = io(`${h.url}${namespace}`, { auth: { token: h.token(dee) }, transports: ['websocket'], reconnection: false });
    const hungUp = await new Promise((resolve) => {
      socket.on('disconnect', () => resolve(true));
      setTimeout(() => resolve(false), 2000);
    });
    socket.close();
    expect(hungUp).toBe(true);
  });
});
