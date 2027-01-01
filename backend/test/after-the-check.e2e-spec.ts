import { randomUUID } from 'crypto';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { Harness } from './harness';

/** What was true when a request was let in may not be true when it writes. */
let h: Harness;
const PASSWORD = 'Sunny123day';

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

const row = (id: string) => h.db.getRepository(User).findOneByOrFail({ id });
const phone = () => `ExponentPushToken[${randomUUID()}]`;
const address = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 256)).join('.')}`;

describe('A push token sent while the login is ending', () => {
  it('is not kept when the password changed in between', async () => {
    const { body } = await h.http('POST', '/auth/register', {
      body: { email: `${randomUUID()}@test.com`, password: PASSWORD, name: 'Ann' },
    });
    const users = h.get(UsersService);
    const save = users.savePushToken.bind(users);
    jest.spyOn(users, 'savePushToken').mockImplementationOnce(async (...args) => {
      const changed = await h.http('PATCH', '/users/me', {
        token: body.token,
        body: { currentPassword: PASSWORD, newPassword: 'Cloudy456day' },
      });
      expect(changed.status).toBe(200);
      return save(...args);
    });

    const sent = await h.http('POST', '/users/push-token', { token: body.token, body: { expoPushToken: phone() } });

    expect(sent.status).toBe(201);
    expect((await row(body.user.id)).expoPushToken).toBeNull();
  });

  it('is kept for a login that still works, also after an earlier change', async () => {
    const ann = await h.user('Ann', false, { sessionsValidFrom: new Date(Date.now() - 60_000) });
    const token = phone();

    await h.http('POST', '/users/push-token', { as: ann, body: { expoPushToken: token } });

    expect((await row(ann.id)).expoPushToken).toBe(token);
  });
});

describe('Signing up again with an address that has an account', () => {
  const signUp = (email: string, password: string, ip: string) =>
    h.http('POST', '/auth/register', { ip, body: { email, password, name: 'Eve' } });

  it('counts wrong passwords like a login does', async () => {
    const email = `${randomUUID()}@test.com`;
    const [mine, other] = [address(), address()];
    await signUp(email, PASSWORD, mine);

    const answers: number[] = [];
    for (let i = 0; i < 12; i++) answers.push((await signUp(email, `Wrong${i}pass`, other)).status);

    expect(answers).toEqual([...Array(10).fill(409), 429, 429]);
    // Their own phone, trying again
    expect((await signUp(email, PASSWORD, mine)).status).toBe(201);
  });

  it('counts nothing against an account that a sign-up cannot open', async () => {
    const ann = await h.user('Ann', false);
    const ip = address();
    for (let i = 0; i < 12; i++) expect((await signUp(ann.email, PASSWORD, ip)).status).toBe(409);
  });
});
