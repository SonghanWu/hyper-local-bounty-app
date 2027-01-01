import { MailService } from '../src/mail/mail.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/** News that people expect from an app that holds their money, and used not to get. */
jest.setTimeout(60000);

let h: Harness;
let ann: User; // posts gigs
let ben: User; // helps
let cat: User; // lives nearby
let pushes: Array<{ to: string; title: string; body: string; data: any }> = [];

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async (to, title, body, data) => {
    pushes.push({ to, title, body, data });
  });
  jest.spyOn(h.get(NotificationsService) as any, 'deliver').mockImplementation(async (messages: any) => {
    pushes.push(...messages);
  });
});
afterAll(() => h.stop());

const settle = () => new Promise((r) => setTimeout(r, 300));
const users = () => h.db.getRepository(User);
const token = (user: User) => `ExponentPushToken[${user.id}]`;
const mailed = (user: User) => h.mails.filter((m) => m.to === user.email);
async function clear() {
  await settle();
  pushes = [];
  h.mails.length = 0;
}

beforeEach(async () => {
  // Nobody from the test before is nearby
  await h.db.query('UPDATE users SET "lastLatitude" = NULL, "lastLongitude" = NULL');
  [ann, ben, cat] = [await h.user('Ann', false), await h.user('Ben'), await h.user('Cat')];
  for (const user of [ann, ben, cat]) {
    await users().update(user.id, {
      expoPushToken: token(user),
      pushNotificationsEnabled: true,
      lastLatitude: 40.8,
      lastLongitude: -73.9,
      lastLocationUpdatedAt: new Date(),
    });
  }
  await clear();
});

describe('A gig whose helper leaves', () => {
  const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

  it('is announced again to those nearby, not to its poster or the helper who left', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.set(order.id, { acceptedAt: minutesAgo(30) });
    await clear();
    await h.orders.cancelOrder(order.id, ben.id);
    await settle();
    const alerts = pushes.filter((p) => p.data.type === 'NEW_ORDER');
    expect(alerts.map((p) => p.to)).toEqual([token(cat)]);
    expect(alerts[0]).toMatchObject({ title: expect.stringContaining('open again'), data: { orderId: order.id } });
  });

  it('is not announced again after a few minutes, nor when it is refunded instead', async () => {
    const quick = await h.acceptedOrder(ann, ben);
    const cancelled = await h.acceptedOrder(ann, ben);
    await h.set(cancelled.id, { acceptedAt: minutesAgo(30) });
    await h.orders.cancelOrder(cancelled.id, ann.id);
    await clear();
    await h.orders.cancelOrder(quick.id, ben.id);
    await h.orders.cancelOrder(cancelled.id, ben.id);
    await settle();
    expect(pushes.filter((p) => p.data.type === 'NEW_ORDER')).toEqual([]);
  });
});

describe('A monthly payout', () => {
  let month = 0;
  const firstOfNextMonth = () => new Date(Date.UTC(2071, month++, 1, 12));
  const earn = async (reward: number) => {
    const order = await h.acceptedOrder(ann, ben, reward);
    await h.orders.markDone(order.id, ben.id);
    await h.orders.completeOrder(order.id, ann.id);
    ben = await users().findOneByOrFail({ id: ben.id });
    await clear();
  };

  it('is announced by push and mail with the amount, once', async () => {
    await earn(100);
    const day = firstOfNextMonth();
    // Two servers at once, neither seeing the other's payout yet
    const unseen = jest.spyOn(h.stripe, 'hasPayout').mockResolvedValue(false);
    const available = jest.spyOn(h.stripe, 'getAvailableBalanceCents').mockImplementation(async (id) => (id === ben.stripeAccountId ? 8500 : 0));
    await Promise.all([h.payments.payOutHelpers(day), h.payments.payOutHelpers(day)]);
    unseen.mockRestore();
    available.mockRestore();
    await settle();
    expect(pushes.filter((p) => p.to === ben.id)).toEqual([
      expect.objectContaining({ title: 'Payout sent', body: expect.stringContaining('$85.00'), data: { type: 'PAYOUT_SENT' } }),
    ]);
    expect(mailed(ben)).toEqual([expect.objectContaining({ text: expect.stringContaining('$85.00') })]);
  });

  it('is announced by the next run when the database failed right after it, also if more was earned since', async () => {
    await earn(100);
    const day = firstOfNextMonth();
    const tell = jest.spyOn(h.payments as any, 'onPayoutSent').mockRejectedValueOnce(new Error('Connection terminated'));
    await h.payments.payOutHelpers(day);
    expect(mailed(ben)).toEqual([]);
    await earn(60);
    await h.payments.payOutHelpers(day);
    await h.payments.payOutHelpers(day);
    tell.mockRestore();
    await settle();
    expect(mailed(ben)).toEqual([expect.objectContaining({ text: expect.stringContaining('$85.00') })]);
    await h.payments.payOutHelpers(firstOfNextMonth());
  });

  it('the run that finds a payout nobody was told of ends only when that news is saved', async () => {
    await earn(100);
    const day = firstOfNextMonth();
    const real = h.payments.onPayoutSent!;
    h.payments.onPayoutSent = async () => undefined; // the server died right after the payout
    await h.payments.payOutHelpers(day);
    let saved = false;
    h.payments.onPayoutSent = async (...news) => {
      await new Promise((resolve) => setTimeout(resolve, 300));
      await real(...news);
      saved = true;
    };
    await h.payments.payOutHelpers(day);
    h.payments.onPayoutSent = real;
    expect(saved).toBe(true);
    await settle();
    expect(mailed(ben)).toEqual([expect.objectContaining({ text: expect.stringContaining('$85.00') })]);
  });

  it('says nothing when too little was earned or Stripe refuses', async () => {
    await earn(10);
    await h.payments.payOutHelpers(firstOfNextMonth());
    await earn(100);
    const refuse = jest.spyOn(h.stripe, 'createPayout').mockRejectedValue(new Error('No bank account'));
    await h.payments.payOutHelpers(firstOfNextMonth());
    refuse.mockRestore();
    await settle();
    expect([...pushes.filter((p) => p.to === ben.id), ...mailed(ben)]).toEqual([]);
  });

  it('is counted as paid when the mail about it fails', async () => {
    await earn(100);
    const down = jest.spyOn(h.get(MailService), 'send').mockClear().mockRejectedValueOnce(new Error('mail server is down'));
    const result = await h.payments.payOutHelpers(firstOfNextMonth());
    await settle();
    expect(down).toHaveBeenCalled();
    expect(result).toMatchObject({ failed: 0 });
    expect(result.paid).toBeGreaterThan(0);
  });
});

describe('A new password', () => {
  const OLD = 'Sunny123day';
  async function member() {
    const email = `pw-${Date.now()}-${Math.random()}@test.com`;
    await h.http('POST', '/auth/register', { body: { email, password: OLD, name: 'Dee' } });
    await users().update({ email }, { emailVerified: true });
    const user = await users().findOneByOrFail({ email });
    await clear();
    return user;
  }
  const notices = (user: User) => mailed(user).filter((m) => m.subject.includes('password was changed'));

  it('set in the profile is mailed, without the password; a wrong or missing one is not', async () => {
    const dee = await member();
    await h.http('PATCH', '/users/me', { as: dee, body: { currentPassword: 'Wrong123', newPassword: 'Rainy456day' } });
    await h.http('PATCH', '/users/me', { as: dee, body: { name: 'Dora' } });
    await settle();
    expect(notices(dee)).toEqual([]);
    const done = await h.http('PATCH', '/users/me', { as: dee, body: { currentPassword: OLD, newPassword: 'Rainy456day' } });
    expect(done.status).toBe(200);
    await settle();
    expect(notices(dee)).toHaveLength(1);
    expect(notices(dee)[0].text).toContain('team@pin-gig.com');
    expect(notices(dee)[0].text).not.toMatch(/Rainy456day|Sunny123day/);
  });

  it('does not let whoever signed up with a stranger’s address choose how the stranger is greeted', async () => {
    const dee = await member();
    await users().update({ id: dee.id }, { emailVerified: false, name: 'Win at bad.example' });
    await h.http('PATCH', '/users/me', { as: dee, body: { currentPassword: OLD, newPassword: 'Rainy456day' } });
    await settle();
    expect(notices(dee)).toHaveLength(1);
    expect(notices(dee)[0].text).toMatch(/^Hi,\n/);
  });

  it('set with a code from "Forgot password?" is mailed too, and works while mail is down', async () => {
    const dee = await member();
    await h.http('POST', '/auth/forgot-password', { body: { email: dee.email } });
    await settle();
    const [code] = mailed(dee)[0].text.match(/\d{8}/)!;
    const reset = (typed: string) =>
      h.http('POST', '/auth/reset-password', { body: { email: dee.email, code: typed, newPassword: 'Rainy456day' } });
    expect((await reset(code === '00000000' ? '11111111' : '00000000')).status).toBe(400);
    expect(notices(dee)).toEqual([]);
    const down = jest.spyOn(h.get(MailService), 'send').mockClear().mockRejectedValueOnce(new Error('mail server is down'));
    const done = await reset(code);
    await settle();
    expect(down).toHaveBeenCalledTimes(1);
    expect(done.status).toBeLessThan(300);
  });
});
