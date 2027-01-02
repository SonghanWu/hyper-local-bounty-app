import { ChatService } from '../src/chat/chat.service';
import { MailService } from '../src/mail/mail.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';
import { LIMITS } from '../src/orders/fair-use';

// One person takes and cancels more here than anyone may (fair-use.e2e-spec.ts has the limits)
Object.assign(LIMITS, { gigsToDo: 1000, paidCancels: 1000 });

/** Services that don't fail but never answer. Each hang is given up at the end of its test. */
let h: Harness;
let ann: User;
let ben: User;
let held: Array<() => void> = [];
let undo: Array<() => void> = [];
/** Requests still waiting on a hung service, to be finished before the next test. */
let waiting: Array<Promise<unknown>> = [];
jest.setTimeout(60000);

const hang = () => new Promise<never>((_, reject) => held.push(() => reject(new Error('gave up waiting'))));
const expoHangs = () => {
  const spy = jest.spyOn((h.get(NotificationsService) as any).expo, 'sendPushNotificationsAsync').mockImplementation(hang);
  undo.push(() => spy.mockRestore());
};
const mailHangs = () => {
  // The harness's own stand-in, put back afterwards
  const mail = h.get(MailService).send as unknown as jest.Mock;
  const usual = mail.getMockImplementation();
  mail.mockImplementation(hang);
  undo.push(() => mail.mockImplementation(usual));
};
const stripeHangs = (call: 'createTransfer' | 'getAccountStatus') => {
  const spy = jest.spyOn(h.stripe, call).mockImplementation(hang);
  undo.push(() => spy.mockRestore());
  return spy;
};
/** 'ok', or what happened instead. Five seconds is already long for a tap on a phone. */
const quick = (work: Promise<unknown>) => {
  const done = work.then(
    () => 'ok',
    (error) => `failed: ${error.message.slice(0, 80)}`,
  );
  waiting.push(done);
  let timer: NodeJS.Timeout;
  const late = new Promise<string>((r) => (timer = setTimeout(() => r('still waiting after 5 s'), 5000)));
  return Promise.race([done, late]).finally(() => clearTimeout(timer));
};
const post = async (as: User | undefined, path: string, body: unknown = {}) => {
  const r = await h.http('POST', path, { as, body });
  if (r.status >= 300) throw new Error(`${path}: ${r.status} ${r.body.message}`);
  return r.body;
};
const phone = async (user: User) => {
  await post(user, '/users/push-token', { expoPushToken: `ExponentPushToken[${user.id}]` });
  await h.db.getRepository(User).update(user.id, { lastLatitude: 40.8, lastLongitude: -73.9, lastLocationUpdatedAt: new Date() });
};

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(() => h.stop());
beforeEach(async () => {
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
});
afterEach(async () => {
  undo.splice(0).forEach((restore) => restore());
  held.splice(0).forEach((giveUp) => giveUp());
  await Promise.all(waiting.splice(0));
});

describe('Push and mail never answer', () => {
  it('posting, accepting, chatting, marking done, disputing, confirming and cancelling still finish', async () => {
    await phone(ann);
    await phone(ben);
    // Paid before the services stall
    const gig = await h.paidOrder(ann);
    const other = await h.paidOrder(ann);
    expoHangs();
    mailHangs();
    const seen: Record<string, string> = {};
    const step = async (name: string, work: () => Promise<unknown>) => (seen[name] = await quick(work()));
    await step('post', () => post(ann, '/orders', { title: 'Walk dog', rewardAmount: 20, latitude: 40.8, longitude: -73.9 }));
    await step('accept', () => post(ben, `/orders/${gig.id}/accept`));
    await step('chat', () => h.get(ChatService).saveMessage(gig.id, ben.id, 'On my way'));
    await step('done', () => post(ben, `/orders/${gig.id}/mark-done`));
    await step('dispute', () => post(ann, `/orders/${gig.id}/dispute`));
    await step('confirm', () => post(ann, `/orders/${gig.id}/complete`));
    await step('cancel', () => post(ann, `/orders/${other.id}/cancel`));
    expect(Object.entries(seen).filter(([, result]) => result !== 'ok')).toEqual([]);
  });

  it('Stripe’s news of a payment is answered while the push to people nearby hangs', async () => {
    await phone(ben);
    const { id } = await h.orders.createOrder(ann.id, { title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
    await h.payments.preparePayment(await h.order(id), ann);
    const { paymentIntentId } = await h.order(id);
    expoHangs();
    const paid = { id: paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } };
    expect(await quick(h.webhook('payment_intent.succeeded', paid))).toBe('ok');
  });

  it('a chargeback is answered, and the helper can still drop out, while the mail to the team hangs', async () => {
    const gig = await h.acceptedOrder(ann, ben);
    mailHangs();
    const stripe = quick(h.webhook('charge.dispute.created', { id: `dp_${gig.id}`, payment_intent: gig.paymentIntentId }));
    for (let i = 0; i < 100 && !(await h.order(gig.id)).chargebackAt; i++) await new Promise((r) => setTimeout(r, 50));
    const helper = quick(post(ben, `/orders/${gig.id}/cancel`));
    expect({ stripe: await stripe, helper: await helper }).toEqual({ stripe: 'ok', helper: 'ok' });
  });

  it('news of a returned payout is answered while push and mail hang, and its mail is kept', async () => {
    await phone(ben);
    expoHangs();
    mailHangs();
    const event = { type: 'payout.failed', account: ben.stripeAccountId, data: { object: { id: `po_${ben.id}`, amount: 3400 } } };
    expect(await quick(post(undefined, '/payments/webhook', event))).toBe('ok');
    // Stripe doesn't send it again, so without this nobody would ever hear of it
    const kept = await h.db.query('SELECT message FROM unsent_mails WHERE "userId" = $1', [ben.id]);
    expect(kept.map((m: any) => m.message).join()).toContain('Your bank returned your payout of $34.00');
  });

  it('many reports, and news for the team about many gigs: everyone else can still use the app', async () => {
    const gigs = [];
    for (let i = 0; i < 12; i++) gigs.push(await h.acceptedOrder(ann, ben));
    mailHangs();
    for (let i = 0; i < 12; i++) {
      const report = { reportedUserId: ben.id, reason: 'SPAM', details: `No. ${i}` };
      waiting.push(post(ann, '/reports', report).catch(() => undefined));
      const { id, paymentIntentId } = gigs[i];
      waiting.push(h.webhook('charge.dispute.created', { id: `dp_${id}`, payment_intent: paymentIntentId }).catch(() => undefined));
    }
    for (let i = 0; i < 100 && !held.length; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 1000));
    expect(await quick(h.http('GET', '/orders/nearby?latitude=40.8&longitude=-73.9', { as: await h.user('Cat') }))).toBe('ok');
  });

  it('signing up finishes while the mail service hangs (the app gives up after 15 s)', async () => {
    mailHangs();
    const email = `slow_${ann.id.slice(0, 8)}@test.com`;
    expect(await quick(post(undefined, '/auth/register', { name: 'Sam', email, password: 'Passw0rd!23' }))).toBe('ok');
  });
});

describe('Stripe never answers', () => {
  it('30 people confirm at once: everyone else can still use the app', async () => {
    const gigs = [];
    for (let i = 0; i < 30; i++) gigs.push(await h.acceptedOrder(ann, ben));
    const someone = await h.user('Cat');
    stripeHangs('createTransfer');
    waiting.push(...gigs.map((gig) => post(ann, `/orders/${gig.id}/complete`).catch(() => undefined)));
    for (let i = 0; i < 100 && !held.length; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 300)); // the other 29 queue up behind
    expect(
      await quick(h.http('GET', '/orders/nearby?latitude=40.8&longitude=-73.9', { as: someone })),
    ).toBe('ok');
  });

  it('a helper can still say no to cancelling while many payments wait', async () => {
    const asked = await h.acceptedOrder(ann, ben);
    await post(ann, `/orders/${asked.id}/cancel`);
    const gigs = [];
    for (let i = 0; i < 8; i++) gigs.push(await h.acceptedOrder(ann, ben));
    const hanging = stripeHangs('createTransfer');
    waiting.push(...gigs.map((gig) => post(ann, `/orders/${gig.id}/complete`).catch(() => undefined)));
    for (let i = 0; i < 100 && hanging.mock.calls.length < 4; i++) await new Promise((r) => setTimeout(r, 50));
    expect(await quick(post(ben, `/orders/${asked.id}/cancel-request/decline`))).toBe('ok');
  });

  it('news from the bank about many gigs at once leaves the app usable', async () => {
    const gigs = [];
    for (let i = 0; i < 12; i++) gigs.push(await h.completedOrder(ann, ben));
    const slow = jest.spyOn(h.stripe, 'reverseTransfer').mockImplementation(hang);
    undo.push(() => slow.mockRestore());
    waiting.push(...gigs.map(({ id, paymentIntentId }) =>
      h.webhook('charge.dispute.created', { id: `dp_${id}`, payment_intent: paymentIntentId }).catch(() => undefined)));
    for (let i = 0; i < 100 && !slow.mock.calls.length; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 500));
    expect(await quick(h.http('GET', '/orders/nearby?latitude=40.8&longitude=-73.9', { as: await h.user('Cat') }))).toBe('ok');
  });

  it('a newcomer whose payout setup is being checked doesn’t keep the gig from others', async () => {
    const newcomer = await h.user('New', false, { stripeAccountId: `acct_new_${ann.id}`, stripePayoutsEnabled: false });
    const gig = await h.paidOrder(ann);
    const check = stripeHangs('getAccountStatus');
    waiting.push(post(newcomer, `/orders/${gig.id}/accept`).catch(() => undefined));
    for (let i = 0; i < 100 && !check.mock.calls.length; i++) await new Promise((r) => setTimeout(r, 50));
    expect(await quick(post(ben, `/orders/${gig.id}/accept`))).toBe('ok');
  });
});

describe('The dispute judge never answers', () => {
  it('the gig isn’t locked meanwhile, and the next sweep settles the others', async () => {
    // A sweep takes ten at a time, and other files leave disputes behind
    await h.db.query('UPDATE orders SET "aiReviewedAt" = now() WHERE "aiReviewedAt" IS NULL');
    const stuck = await h.disputedOrder(ann, ben, 30);
    const next = await h.disputedOrder(ann, ben, 26);
    await h.say(next, ann, '[fake:refund]');
    const judge = jest.spyOn(h.orders.disputeJudge, 'judge').mockImplementationOnce(hang);
    undo.push(() => judge.mockRestore());
    waiting.push(h.orders.settleDisputes());
    for (let i = 0; i < 100 && !judge.mock.calls.length; i++) await new Promise((r) => setTimeout(r, 50));
    expect(await quick(h.orders.settleDisputes())).toBe('ok');
    expect(h.refundsFor(next)).toHaveLength(1);
    expect(await quick(h.orders.completeOrder(stuck.id, ann.id))).toBe('ok');
    expect((await h.order(stuck.id)).status).toBe(OrderStatus.COMPLETED);
  });
});
