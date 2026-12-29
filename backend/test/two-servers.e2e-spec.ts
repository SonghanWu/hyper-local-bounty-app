import { randomUUID } from 'crypto';
import { io, Socket } from 'socket.io-client';
import { OrdersService } from '../src/orders/orders.service';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';
import { secondServer } from './two-servers';

/** Two servers on one database and Redis, as while a new version rolls out. */
let a: Harness;
let b: Harness;
let ann: User;
let ben: User;
const open: Socket[] = [];

beforeAll(async () => {
  a = await Harness.start();
  b = await secondServer(a);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(async () => {
  await b.stop();
  await a.stop();
});
beforeEach(async () => {
  [ann, ben] = [await a.user('Ann'), await a.user('Ben')];
  a.mails.length = 0;
  b.mails.length = 0;
});
afterEach(() => open.splice(0).forEach((s) => s.disconnect()));

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const onBoth = (run: (server: Harness) => Promise<unknown>) => Promise.all([run(a), run(b)]);
const mails = () => [...a.mails, ...b.mails];
const teamMailsAbout = (text: string) =>
  mails().filter((m) => m.to === 'team@example.com' && m.text.includes(text));

describe('Both servers run the same job at once', () => {
  it('deadline sweeps pay and refund each gig once', async () => {
    const done = [];
    const unanswered = [];
    for (let i = 0; i < 4; i++) {
      const paid = await a.acceptedOrder(ann, ben);
      await a.set(paid.id, { doneAt: ago(73) });
      done.push(paid);
      const cancelled = await a.acceptedOrder(ann, ben);
      await a.set(cancelled.id, { cancelRequestedAt: ago(49) });
      unanswered.push(cancelled);
    }
    await onBoth(async (s) => {
      await s.orders.expireCancelRequests();
      await s.orders.payUnansweredOrders();
    });
    for (const order of done) expect([a.transfersFor(order).length, a.refundsFor(order).length]).toEqual([1, 0]);
    for (const order of unanswered) expect([a.transfersFor(order).length, a.refundsFor(order).length]).toEqual([0, 1]);
  });

  it('monthly payouts pay each helper once', async () => {
    await a.completedOrder(ann, ben, 40);
    await onBoth((s) => (s.orders as any).monthlyHelperPayouts(new Date('2028-01-01T00:00:00Z')));
    expect(a.stripe.payouts.filter((p) => p.accountId === ben.stripeAccountId)).toHaveLength(1);
    expect(teamMailsAbout('Monthly payouts')).toEqual([]);
  });

  it.each(['[fake:refund]', '[fake:payout]', 'no marker'])('one dispute review, judged once: %s', async (marker) => {
    const order = await a.disputedOrder(ann, ben);
    await a.say(order, ann, marker);
    await onBoth((s) => s.orders.settleDisputes());
    await pause(100);
    expect(teamMailsAbout(order.id)).toHaveLength(1);
    expect(a.transfersFor(order).length + a.refundsFor(order).length).toBe(marker === 'no marker' ? 0 : 1);
    const decided = mails().filter((m) => m.to === ann.email && m.text.includes('reviewed the dispute'));
    expect(decided).toHaveLength(marker === 'no marker' ? 0 : 1);
  });

  it('payment news that could not be mailed goes to the team once', async () => {
    const order = await a.acceptedOrder(ann, ben);
    const down = jest.spyOn(a.get(OrdersService) as any, 'tellTeam').mockRejectedValue(new Error('mail is down'));
    await a.webhook('charge.dispute.created', { id: `dp_${order.id}`, payment_intent: order.paymentIntentId });
    down.mockRestore();
    expect((await a.order(order.id)).unsentTeamMail).toContain(order.id);
    await onBoth((s) => s.orders.retryTeamMails());
    expect(teamMailsAbout(order.id)).toHaveLength(1);
  });
});

async function connect(server: Harness, namespace: '' | '/chat', token: string) {
  const socket = io(server.url + namespace, { auth: { token }, reconnection: false, forceNew: true });
  open.push(socket);
  await new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(null));
    socket.once('connect_error', reject);
  });
  return socket;
}
const next = (socket: Socket, event: string) =>
  Promise.race([new Promise<any>((resolve) => socket.once(event, resolve)), pause(1000).then(() => 'nothing')]);

describe('Connected to one server, something happens on the other', () => {
  it('a chat message sent through B reaches the person on A', async () => {
    const order = await a.acceptedOrder(ann, ben);
    const [annOnA, benOnB] = [await connect(a, '/chat', a.token(ann)), await connect(b, '/chat', a.token(ben))];
    await annOnA.timeout(3000).emitWithAck('join_chat', { orderId: order.id });
    await benOnB.timeout(3000).emitWithAck('join_chat', { orderId: order.id });
    const received = next(annOnA, 'new_message');
    await benOnB.timeout(3000).emitWithAck('send_message', { orderId: order.id, message: 'On my way' });
    expect(await received).toMatchObject({ message: 'On my way' });
  });

  it('an accept on B reaches the requester on A', async () => {
    const order = await a.paidOrder(ann);
    const socket = await connect(a, '', a.token(ann));
    await pause(100);
    const received = next(socket, 'order_accepted');
    expect((await b.http('POST', `/orders/${order.id}/accept`, { as: ben, body: {} })).status).toBe(201);
    expect(await received).toMatchObject({ orderId: order.id, status: 'ACCEPTED' });
  });

  const PASSWORD = 'Sunny123day';
  const register = async () =>
    (
      await a.http('POST', '/auth/register', {
        body: { email: `${randomUUID()}@test.com`, password: PASSWORD, name: 'Eve' },
      })
    ).body.token as string;
  const END: Record<string, (token: string) => Promise<{ status: number }>> = {
    'a changed password': (token) =>
      b.http('PATCH', '/users/me', { token, body: { currentPassword: PASSWORD, newPassword: 'Rainy456day' } }),
    'a deleted account': (token) => b.http('DELETE', '/users/me', { token }),
  };

  it.each(Object.keys(END))('%s on B: A refuses the old login', async (event) => {
    const token = await register();
    expect((await END[event](token)).status).toBe(200);
    expect((await a.http('GET', '/users/me', { token })).status).toBe(401);
  });

  it.each([
    ['a changed password', 'gig updates'],
    ['a changed password', 'chat'],
    ['a deleted account', 'chat'],
  ])('%s on B ends the open %s connection on A', async (event, kind) => {
    const token = await register();
    const socket = await connect(a, kind === 'chat' ? '/chat' : '', token);
    await pause(100);
    const ended = next(socket, 'disconnect');
    await END[event](token);
    expect(await ended).not.toBe('nothing');
  });
});
