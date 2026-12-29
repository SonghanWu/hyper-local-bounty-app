import * as bcrypt from 'bcrypt';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

let h: Harness;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

const stamp = Date.now();
const signUp = (email: string, password = 'Passw0rdNew') =>
  h.http('POST', '/auth/register', { body: { email, password, name: 'Cara' } });
const login = (identifier: string, password: string) =>
  h.http('POST', '/auth/login', { body: { identifier, password } });

describe('Accounts', () => {
  it('two sign-ups at once with one address in different letter case make one account', async () => {
    const email = `twice_${stamp}@example.org`;
    const results = await Promise.all([signUp(email), signUp(`  ${email.toUpperCase()} `)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('one reset code sent twice at once sets one password', async () => {
    const email = `reset_${stamp}@example.org`;
    await signUp(email);
    const { body } = await h.http('POST', '/auth/forgot-password', { body: { email } });
    const passwords = ['First1Password', 'Second2Password'];
    const results = await Promise.all(
      passwords.map((newPassword) =>
        h.http('POST', '/auth/reset-password', { body: { email, code: body.devResetCode, newPassword } }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const logins = await Promise.all(passwords.map((p) => login(email, p)));
    expect(logins.filter((r) => r.status === 201)).toHaveLength(1);
  });

  it('nobody can lock out an older account by signing up with its address in small letters', async () => {
    const email = `Old.Owner_${stamp}@Example.org`;
    await h.db.getRepository(User).save({
      name: 'Old Owner',
      email,
      password: await bcrypt.hash('Passw0rdOld', 10),
      emailVerified: true,
    });
    expect((await login(email, 'Passw0rdOld')).status).toBe(201);

    await signUp(email.toLowerCase(), 'Passw0rdStranger');
    expect((await login(email, 'Passw0rdOld')).status).toBe(201);
  });
});
