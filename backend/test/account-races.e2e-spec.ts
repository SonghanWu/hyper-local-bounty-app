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

  it('the same sign-up sent again with corrections keeps those, but never takes a number of someone else', async () => {
    // No American number has a 0 or 1 after the area code
    const digits = `5${String(stamp).slice(-6)}`;
    const form = { email: `again_${stamp}@example.org`, password: 'Passw0rdNew', name: 'Cara' };
    const register = (changes: object) => h.http('POST', '/auth/register', { body: { ...form, ...changes } });
    await register({ email: `other_${stamp}@example.org`, phone: `+1646${digits}` });
    const first = await register({ name: 'Craa', phone: `+1212${digits}` });

    const second = await register({ phone: `+1917${digits}` });
    expect(second.body.user).toMatchObject({ id: first.body.user.id, name: 'Cara' });
    expect((await login(`917${digits}`, form.password)).body.user.id).toBe(first.body.user.id);
    expect((await login(`212${digits}`, form.password)).status).toBe(401);

    expect((await register({ phone: `+1646${digits}` })).status).toBe(409);
    expect((await register({ phone: `+1917${digits}`, password: 'N0tTheirsAtAll' })).status).toBe(409);
    expect((await login(`917${digits}`, form.password)).status).toBe(201);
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
