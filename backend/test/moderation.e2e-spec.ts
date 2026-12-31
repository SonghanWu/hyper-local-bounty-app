import { io, Socket } from 'socket.io-client';
import { ChatService } from '../src/chat/chat.service';
import { Order, OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness, stripeError } from './harness';
import { compileScripts, runScript } from './run-script';

/**
 * The Terms promise that reports are acted on: content removed, accounts
 * suspended or deleted. scripts/moderate does it, as the team would type it.
 */
jest.setTimeout(120_000);

let h: Harness;
let ann: User; // posts gigs
let ben: User; // helps
const sockets: Socket[] = [];

beforeAll(async () => {
  compileScripts();
  h = await Harness.start();
});
afterAll(() => h.stop());
beforeEach(async () => {
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
});
afterEach(() => sockets.splice(0).forEach((s) => s.disconnect()));

const settle = () => new Promise((r) => setTimeout(r, 300));
const moderate = (...args: string[]) => runScript(h, 'moderate', ...args);
const mailed = (user: User) => h.mails.filter((m) => m.to === user.email).map((m) => m.text);
const clear = async () => {
  await settle();
  h.mails.length = 0;
};
const isRefunded = async (order: Order) => {
  expect(h.refundsFor(order)).toHaveLength(1);
  expect(await h.order(order.id)).toMatchObject({ status: OrderStatus.CANCELLED, paymentStatus: OrderPaymentStatus.REFUNDED });
};

describe('Taking a gig down', () => {
  it('works with the command from the report mail: refunded once, gone from nearby, the poster told why', async () => {
    const order = await h.paidOrder(ann);
    await h.http('POST', '/reports', { as: ben, body: { orderId: order.id, reason: 'SCAM' } });
    await settle();
    const mail = h.teamMails('New report').find((m) => m.text.includes(order.id))!;
    const [, id] = mail.text.match(/moderate\.js remove-gig (\S+)/)!;
    await clear();
    expect(await moderate('remove-gig', id)).toMatchObject({ code: 0, out: expect.stringContaining('CANCELLED') });
    await isRefunded(order);
    expect(mailed(ann)).toEqual([expect.stringMatching(/took down "Carry boxes".*refunded.*team@pin-gig\.com/s)]);
    const again = await moderate('remove-gig', id);
    expect(again).toMatchObject({ code: 1, out: expect.stringContaining('already cancelled') });
    expect(h.refundsFor(order)).toHaveLength(1);
  });

  it('a gig under way: refunded, and both are told by mail', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await clear();
    expect((await moderate('remove-gig', order.id)).code).toBe(0);
    await isRefunded(order);
    for (const who of [ann, ben]) expect(mailed(who)).toEqual([expect.stringContaining('took down')]);
  });

  it('work that is done is not taken from the helper: the script says what to do instead', async () => {
    const done = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(done.id, ben.id);
    expect(await moderate('remove-gig', done.id)).toMatchObject({ code: 1, out: expect.stringContaining('72 hours') });
    await h.orders.disputeOrder(done.id, ann.id);
    const disputed = await moderate('remove-gig', done.id);
    expect(disputed).toMatchObject({ code: 1, out: expect.stringContaining(`resolve-dispute.js ${done.id}`) });
    expect(h.refundsFor(done)).toEqual([]);
  });

  it('nothing changes when Stripe refuses or the bank holds the money, and the script says so', async () => {
    const order = await h.paidOrder(ann);
    const refuse = jest
      .spyOn(h.stripe, 'refundPaymentIntent')
      .mockRejectedValue(stripeError('StripeInvalidRequestError', 'Balance too low'));
    expect(await moderate('remove-gig', order.id)).toMatchObject({ code: 1, out: expect.stringContaining('Balance too low') });
    refuse.mockRestore();
    expect((await h.order(order.id)).status).toBe(OrderStatus.PENDING);
    const held = await h.acceptedOrder(ann, ben);
    await h.webhook('charge.dispute.created', { id: `dp_${held.id}`, payment_intent: held.paymentIntentId });
    expect((await moderate('remove-gig', held.id)).code).toBe(1);
    expect((await h.order(held.id)).status).toBe(OrderStatus.ACCEPTED);
  });
});

describe('Suspending an account', () => {
  const login = (user: User) => h.http('POST', '/auth/login', { body: { identifier: user.email, password: 'Sunny123day' } });
  /** Someone with a password. */
  async function member() {
    const email = `member-${Date.now()}-${Math.random()}@test.com`;
    await h.http('POST', '/auth/register', { body: { email, password: 'Sunny123day', name: 'Eve' } });
    const users = h.db.getRepository(User);
    await users.update({ email }, { emailVerified: true });
    return users.findOneByOrFail({ email });
  }

  it('ends every login, says why at the next one, and can be lifted', async () => {
    const eve = await member();
    const old = (await login(eve)).body.token;
    expect((await moderate('suspend', eve.email)).code).toBe(0);
    expect((await h.http('GET', '/users/me', { token: old })).status).toBe(401);
    const refused = await login(eve);
    expect(refused).toMatchObject({ status: 403, body: { message: expect.stringContaining('suspended') } });
    const wrong = await h.http('POST', '/auth/login', { body: { identifier: eve.email, password: 'Guess123' } });
    expect(wrong.status).toBe(401);
    expect((await moderate('unsuspend', eve.id)).code).toBe(0);
    expect((await login(eve)).status).toBe(201);
  });

  it('nobody can register the address again meanwhile', async () => {
    const eve = await member();
    await moderate('suspend', eve.id);
    const again = await h.http('POST', '/auth/register', { body: { email: eve.email, password: 'Sunny123day', name: 'Eve' } });
    expect(again.status).toBe(409);
  });

  it('cancels and refunds what nobody has taken, and lists what goes on with someone else', async () => {
    const open = await h.paidOrder(ann);
    const taken = await h.acceptedOrder(ann, ben);
    const run = await moderate('suspend', ann.id);
    expect(run.code).toBe(0);
    expect(run.out).toContain(`Gig ${open.id}: cancelled`);
    expect(run.out).toContain(`remove-gig ${taken.id}`);
    await isRefunded(open);
    // The helper still gets paid for their work
    await h.orders.markDone(taken.id, ben.id);
    await h.set(taken.id, { doneAt: new Date(Date.now() - 73 * 3600_000) });
    await h.orders.payUnansweredOrders();
    expect(h.transfersFor(taken)).toHaveLength(1);
  });

  it('says what could not be cancelled, and finishes when run again', async () => {
    const order = await h.paidOrder(ann);
    const refuse = jest.spyOn(h.stripe, 'refundPaymentIntent').mockRejectedValue(stripeError('StripeInvalidRequestError', 'Not now'));
    expect(await moderate('suspend', ann.id)).toMatchObject({ code: 1, out: expect.stringContaining(order.id) });
    refuse.mockRestore();
    expect((await moderate('suspend', ann.id)).code).toBe(0);
    await isRefunded(order);
  });

  it('a chat that was open cannot be written in any more', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const socket = io(`${h.url}/chat`, { auth: { token: h.token(ben) }, forceNew: true, transports: ['websocket'] });
    sockets.push(socket);
    await new Promise((r) => socket.once('connect', () => r(null)));
    await moderate('suspend', ben.id);
    const answer = await socket.timeout(5000).emitWithAck('send_message', { orderId: order.id, message: 'Still here' });
    expect(answer.error).toContain('suspended');
    expect(await h.get(ChatService).getMessages(order.id, ann.id)).toEqual([]);
  });

  it('gets no more alerts, and posting, accepting and an AI agent stop', async () => {
    const order = await h.paidOrder(ann);
    await h.db.getRepository(User).update(ben.id, { expoPushToken: 'ExponentPushToken[x]', lastLatitude: 40.8, lastLongitude: -73.9 });
    await moderate('suspend', ben.id);
    expect(await h.db.getRepository(User).findOneByOrFail({ id: ben.id })).toMatchObject({ expoPushToken: null, lastLatitude: null });
    await expect(h.orders.acceptOrder(order.id, ben.id)).rejects.toThrow();
    await expect(
      h.orders.createOrder(ben.id, { title: 'More', rewardAmount: 20, latitude: 40.8, longitude: -73.9 }),
    ).rejects.toThrow();
  });
});

describe('Deleting an account for someone who asked by email', () => {
  it('erases it like the button in the app, and refuses while a gig is open', async () => {
    const order = await h.paidOrder(ann);
    expect(await moderate('delete-account', ann.email)).toMatchObject({ code: 1, out: expect.stringContaining('open gig') });
    await h.orders.cancelOrder(order.id, ann.id);
    expect((await moderate('delete-account', ann.email)).code).toBe(0);
    expect(await h.db.getRepository(User).findOneByOrFail({ id: ann.id })).toMatchObject({ email: null, name: 'Deleted user' });
    expect(await moderate('delete-account', ann.id)).toMatchObject({ code: 1, out: expect.stringContaining('No such account') });
  });
});

it.each([[[]], [['remove-gig']], [['remove-gig', 'abc']], [['ban', 'x@y.z']], [['suspend', 'nobody@test.com']]])(
  'moderate %j does nothing and says what is wrong',
  async (args) => {
    const run = await moderate(...(args as string[]));
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/Usage|No such account/);
  },
);
