import { io, Socket } from 'socket.io-client';
import { ChatService } from '../src/chat/chat.service';
import { Order, OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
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
    for (const who of [ann, ben]) {
      expect(mailed(who)).toEqual([expect.stringContaining('took down')]);
      const { body } = await h.http('GET', `/orders/${order.id}`, { as: who });
      expect(body.order).toMatchObject({ status: 'CANCELLED', removedAt: expect.any(String) });
    }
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
    expect(mailed(eve).filter((text) => text.includes('no longer suspended'))).toHaveLength(1);
  });

  it('a helper is told which gig is not theirs any more, whether it opens again or ends', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const ending = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(ending.id, ann.id);
    await settle();
    await clear();
    expect((await moderate('suspend', ben.id)).code).toBe(0);
    await settle();
    expect((await h.order(order.id)).status).toBe(OrderStatus.PENDING);
    expect((await h.order(ending.id)).status).toBe(OrderStatus.CANCELLED);
    expect(mailed(ben)).toHaveLength(2);
    for (const text of mailed(ben)) expect(text).toMatch(/no longer the helper for "Carry boxes".*don't go there.*team@pin-gig\.com/s);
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
    await clear();
    const run = await moderate('suspend', ann.id);
    expect(run.code).toBe(0);
    // They can't open the app to see where their money went
    expect(mailed(ann)).toEqual([expect.stringMatching(/suspended.*"Carry boxes".*refunded.*team@pin-gig\.com/s)]);
    expect(mailed(ann)[0]).not.toContain('Open the PinGig app');
    expect(run.out).toContain(`Gig ${open.id}: cancelled`);
    expect(run.out).toContain(`remove-gig ${taken.id}`);
    await isRefunded(open);
    // The helper still gets paid for their work
    await h.orders.markDone(taken.id, ben.id);
    // Its mail goes out before the days pass
    await settle();
    await h.set(taken.id, { doneAt: new Date(Date.now() - 73 * 3600_000) });
    await h.orders.payUnansweredOrders();
    expect(h.transfersFor(taken)).toHaveLength(1);
    await settle();
    expect(mailed(ann)).toHaveLength(3);
    expect(mailed(ann).join()).not.toContain('Open the PinGig app');
  });

  it('tells whoever is on the way to them that nobody reads the messages, once, and how it goes on', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const done = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(done.id, ben.id);
    await settle();
    await clear();
    await moderate('suspend', ann.id);
    await moderate('suspend', ann.id);
    await settle();
    expect(mailed(ben)).toEqual([expect.stringMatching(/Ann can't use PinGig right now.*"Carry boxes".*mark it done.*drop out/s)]);
    expect(mailed(ben)[0]).not.toMatch(/suspend/i);
    await expect(h.get(ChatService).saveMessage(order.id, ben.id, 'I am at the door')).rejects.toThrow(/can't use PinGig right now/);
    // Both ways out that it names are open
    await h.orders.markDone(order.id, ben.id);
    await moderate('unsuspend', ann.id);
    await h.get(ChatService).saveMessage(order.id, ben.id, 'Good to have you back');
    const other = await h.acceptedOrder(ann, ben);
    await settle();
    await clear();
    await moderate('suspend', ann.id);
    await settle();
    expect(mailed(ben)).toHaveLength(1);
    await h.orders.cancelOrder(other.id, ben.id);
    await settle();
    await isRefunded(other);
  });

  it('says what could not be cancelled, and finishes when run again', async () => {
    const order = await h.paidOrder(ann);
    const refuse = jest.spyOn(h.stripe, 'refundPaymentIntent').mockRejectedValue(stripeError('StripeInvalidRequestError', 'Not now'));
    expect(await moderate('suspend', ann.id)).toMatchObject({ code: 1, out: expect.stringContaining(order.id) });
    // Nobody starts work for an account that is gone meanwhile
    const taking = await h.http('POST', `/orders/${order.id}/accept`, { as: ben });
    expect([taking.status, taking.body.message]).toEqual([400, 'This gig is no longer available']);
    refuse.mockRestore();
    expect((await moderate('suspend', ann.id)).code).toBe(0);
    await isRefunded(order);
  });

  it('is told that a gig they asked to cancel ends by itself, not that it goes on', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(order.id, ann.id);
    const { out } = await moderate('suspend', ann.id);
    expect(out).toMatch(new RegExp(`${order.id}.*open request to cancel.*48 hours`));
    expect(out).not.toContain('goes on');
  });

  it('whose refund Stripe refuses: nobody is offered their gig meanwhile', async () => {
    const order = await h.paidOrder(ann);
    const nearby = async () =>
      (await h.http('GET', `/orders/nearby?latitude=${order.latitude}&longitude=${order.longitude}&radius=1000`, { as: ben })).body.orders.map((o: Order) => o.id);
    const seen = async () => (await h.http('GET', `/orders/${order.id}`, { as: ben })).status;
    expect(await nearby()).toContain(order.id);
    expect(await seen()).toBe(200);
    await h.db.getRepository(User).update(ann.id, { suspendedAt: new Date() });
    expect(await nearby()).not.toContain(order.id);
    expect(await seen()).toBe(404);
    await h.db.getRepository(User).update(ann.id, { suspendedAt: null });
    expect(await nearby()).toContain(order.id);
  });

  it('can have the team decide about done work, which a suspended requester can no longer object to', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(order.id, ben.id);
    await expect(h.orders.resolveDispute(order.id, 'refund')).rejects.toThrow('no open dispute');
    const { out } = await moderate('suspend', ann.id);
    const [, id] = out.match(/resolve-dispute\.js (\S+) refund/)!;
    await clear();
    expect(await runScript(h, 'resolve-dispute', id, 'refund')).toMatchObject({ code: 0 });
    await isRefunded(order);
    for (const user of [ann, ben]) expect(mailed(user)).toEqual([expect.stringContaining('PinGig looked at "Carry boxes" and refunded the requester.')]);
    expect(h.transfersFor(order)).toEqual([]);
  });

  it('done work whose helper can never be paid does not hold the money for ever', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(order.id, ben.id);
    await h.set(order.id, { doneAt: new Date(Date.now() - 73 * 3600_000) });
    await h.orders.resolveDispute(order.id, 'refund');
    await isRefunded(order);
    await h.orders.payUnansweredOrders();
    expect(h.transfersFor(order)).toEqual([]);
  });

  it('a message that was on its way is refused', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await moderate('suspend', ben.id);
    await expect(h.get(ChatService).saveMessage(order.id, ben.id, 'Still here')).rejects.toThrow();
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

describe('Phones that are connected to the running server', () => {
  const connect = async (path: string, user: User) => {
    const socket = io(`${h.url}${path}`, { auth: { token: h.token(user) }, forceNew: true, reconnection: false, transports: ['websocket'] });
    sockets.push(socket);
    await new Promise((r) => socket.once('connect', () => r(null)));
    return socket;
  };

  it('a suspended person is hung up on, and gets no message or position through', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const [chat, live] = [await connect('/chat', ben), await connect('', ben)];
    await chat.timeout(5000).emitWithAck('join_chat', { orderId: order.id });
    const heard: string[] = [];
    chat.on('new_message', (m) => heard.push(m.message));
    expect((await moderate('suspend', ben.id)).code).toBe(0);
    await settle();
    expect([chat.connected, live.connected]).toEqual([false, false]);
    await expect(h.get(ChatService).saveMessage(order.id, ann.id, 'Door code 4711')).rejects.toThrow();
    expect(heard).toEqual([]);
  });

  it('the open gig page of the poster hears that the gig was removed', async () => {
    const order = await h.paidOrder(ann);
    const live = await connect('', ann);
    const news = new Promise<any>((r) => live.once('order_accepted', r));
    await moderate('remove-gig', order.id);
    expect(await news).toMatchObject({ orderId: order.id, status: 'CANCELLED' });
  });
});

describe('A suspended helper', () => {
  it('leaves the gig to others with the money still held, and the requester is told', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await clear();
    const run = await moderate('suspend', ben.id);
    expect(run).toMatchObject({ code: 0, out: expect.stringContaining(`Gig ${order.id}: open again`) });
    expect(await h.order(order.id)).toMatchObject({ status: OrderStatus.PENDING, helperId: null, paymentStatus: OrderPaymentStatus.PAID });
    expect(mailed(ann)).toEqual([expect.stringContaining('dropped out')]);
    expect(h.refundsFor(order)).toEqual([]);
    const cat = await h.user('Cat');
    await h.orders.acceptOrder(order.id, cat.id);
  });

  it('the script says cancelled, not open again, when leaving ends the gig', async () => {
    const asked = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(asked.id, ann.id);
    const held = await h.acceptedOrder(ann, ben);
    await h.webhook('charge.dispute.created', { id: `dp_${held.id}`, payment_intent: held.paymentIntentId });
    const run = await moderate('suspend', ben.id);
    expect(run.code).toBe(0);
    for (const { id } of [asked, held]) {
      expect(run.out).toContain(`Gig ${id}: cancelled`);
      expect((await h.order(id)).status).toBe(OrderStatus.CANCELLED);
    }
    expect(run.out).not.toContain('open again');
  });

  it('is still paid for work that was done before', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.markDone(order.id, ben.id);
    expect((await moderate('suspend', ben.id)).out).toContain(`Gig ${order.id} ("Carry boxes") is marked done`);
    await h.orders.completeOrder(order.id, ann.id);
    expect(h.transfersFor(order)).toHaveLength(1);
  });

  it('can not store a position any more', async () => {
    await moderate('suspend', ben.id);
    await h.get(UsersService).updateUserLocation(ben.id, { lastLatitude: 40.8, lastLongitude: -73.9 } as any);
    expect((await h.db.getRepository(User).findOneByOrFail({ id: ben.id })).lastLatitude).toBeNull();
  });
});

it('someone waiting for a row that another request holds is told to try again, and nothing is saved later', async () => {
  const order = await h.paidOrder(ann);
  const holder = h.db.createQueryRunner();
  await holder.startTransaction();
  await holder.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [order.id]);
  try {
    await expect(h.http('POST', `/orders/${order.id}/accept`, { as: ben })).rejects.toThrow(/Try again in a minute.*503/);
  } finally {
    await holder.rollbackTransaction();
    await holder.release();
  }
  await settle();
  expect(await h.order(order.id)).toMatchObject({ status: OrderStatus.PENDING, helperId: null });
});
