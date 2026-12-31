/** Found by reading the server code. A failing test here is something a person would run into. */
import axios from 'axios';
import { Harness } from './harness';
import { User } from '../src/users/user.entity';

let h: Harness;
let ann: User;

beforeAll(async () => {
  h = await Harness.start();
  ann = await h.user('Ann');
});
afterAll(() => h.stop());

const post = (title: string) =>
  h.http('POST', '/orders', { as: ann, body: { title, rewardAmount: 20, latitude: 40.8, longitude: -73.9 } });

const register = (name: string, email: string) =>
  h.http('POST', '/auth/register', { body: { name, email, password: 'Sunny123day' } });

const address = (who: string) => `${who}_${Date.now()}_${Math.floor(Math.random() * 1e9)}@test.com`;

describe('Ordinary words the content filter takes for something else', () => {
  it('lets someone called Kike (short for Enrique) sign up', async () => {
    const { status, body } = await register('Kike García', address('kike'));
    expect({ status, message: body.message }).toMatchObject({ status: 201 });
  });

  it.each([
    ['a car model', 'Jump-start my Ford Escort'],
    ['a lab errand', 'Take my test kit to the lab'],
    ['ID photos and papers (Chinese: get documents)', '陪我去办证件'],
    ['a famous fried dough twist (Chinese)', '帮我买天津大麻花'],
    ['a big sack (Chinese)', '帮我搬一个大麻袋'],
    ['an Arsenal shirt (Chinese)', '帮我买一件枪手队球衣'],
  ])('lets someone post a gig about %s: "%s"', async (_, title) => {
    const { status, body } = await post(title);
    expect({ status, message: body.message }).toMatchObject({ status: 201 });
  });
});

describe('Getting past the content filter', () => {
  it('still refuses a blocked word with an invisible character inside it', async () => {
    const { status } = await post('Buy co\u200Bcaine for me');
    expect(status).toBe(400);
  });
});

describe('Mail that goes to an address nobody has proved is theirs', () => {
  it("does not carry a stranger's link and extra lines, written into the name field", async () => {
    const victim = address('victim');
    await register('Ann\n\nClaim $500: http://evil.example', victim);
    const text = h.mails.filter((m) => m.to === victim).map((m) => m.text).join('\n');
    expect(text).not.toContain('evil.example');
  });
});

describe('The deep health check, which anyone on the internet can call', () => {
  const deep = () => axios.get(`${h.url}/health/deep`, { validateStatus: () => true });
  const breakDatabase = () =>
    jest
      .spyOn(h.db, 'query')
      .mockRejectedValueOnce(new Error('password authentication failed for user "pingig_admin"'));

  it('answers 503 and names the broken part, which the watchdog redeploys on', async () => {
    expect((await deep()).status).toBe(200);
    breakDatabase();
    const r = await deep();
    expect(r.status).toBe(503);
    expect(r.data.checks).toMatchObject({ database: { status: 'error' }, redis: { status: 'ok' } });
  });

  it('does not tell a stranger the database user name', async () => {
    breakDatabase();
    expect(JSON.stringify((await deep()).data)).not.toContain('pingig_admin');
  });
});

describe('A password reset code that was asked for earlier', () => {
  it('no longer works once the password was changed in Profile', async () => {
    const email = address('sam');
    const { body } = await register('Sam', email);
    const reset = await h.http('POST', '/auth/forgot-password', { body: { email } });
    const changed = await h.http('PATCH', '/users/me', {
      token: body.token,
      body: { currentPassword: 'Sunny123day', newPassword: 'Rainy456day' },
    });
    expect(changed.status).toBe(200);
    const late = { email, code: reset.body.devResetCode, newPassword: 'Windy789day' };
    expect((await h.http('POST', '/auth/reset-password', { body: late })).status).toBe(400);
    expect((await h.http('POST', '/auth/login', { body: { identifier: email, password: 'Rainy456day' } })).status).toBe(201);
  });
});
