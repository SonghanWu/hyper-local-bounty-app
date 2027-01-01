/** Lines no other test had run, each reached the way a real person would reach it. */
import { allTold } from '../src/common/before-leaving';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { randomUUID } from 'crypto';
import { io, Socket } from 'socket.io-client';
import { ChatMessage } from '../src/chat/chat-message.entity';
import { ChatService } from '../src/chat/chat.service';
import { MailService } from '../src/mail/mail.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PushReceiptsService } from '../src/notifications/push-receipts.service';
import { Order, OrderStatus } from '../src/orders/order.entity';
import { UnsentMail } from '../src/orders/unsent-mail.entity';
import { SafetyService } from '../src/safety/safety.service';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { Harness } from './harness';

let h: Harness;
let ann: User, ben: User;
let send: (to: string, subject: string, text: string) => Promise<void>;
const open: Socket[] = [];
const mailer = () => h.get(MailService).send as jest.Mock;

beforeAll(async () => {
  h = await Harness.start();
  send = mailer().getMockImplementation() as typeof send;
});
beforeEach(async () => {
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
  h.mails.length = 0;
});
afterEach(() => {
  open.splice(0).forEach((s) => s.disconnect());
  // restoreAllMocks would also take the mail stand-in away, so it is put back
  jest.restoreAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(h.get(MailService), 'send').mockImplementation(send);
});
afterAll(() => h.stop());

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: () => unknown) => {
  for (const end = Date.now() + 5000; !(await what()); await pause(20)) {
    if (Date.now() > end) throw new Error(`Never happened: ${what}`);
  }
};
const hiccup = () => new Error('Connection terminated unexpectedly');
const written = (order: Order) => h.db.getRepository(ChatMessage).findBy({ orderId: order.id });

async function connect(user: User, namespace: '' | '/chat' = '/chat') {
  const socket = io(h.url + namespace, { auth: { token: h.token(user) }, reconnection: false, forceNew: true });
  open.push(socket);
  await new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(null));
    socket.once('connect_error', reject);
  });
  return socket;
}
const ask = (socket: Socket, event: string, data?: unknown) =>
  socket.timeout(5000).emitWithAck(event, ...(data === undefined ? [] : [data]));

describe('A chat message while something goes wrong', () => {
  it('the database drops out before it is saved: said in plain words, and sending again works', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const socket = await connect(ben);
    const message = { id: randomUUID(), orderId: order.id, message: 'At the door' };
    jest.spyOn(h.get(SafetyService), 'isBlockedEitherWay').mockRejectedValueOnce(hiccup());
    expect(await ask(socket, 'send_message', message)).toEqual({
      error: 'PinGig could not send your message. Try again in a moment.',
    });
    expect(await written(order)).toHaveLength(0);
    expect(await ask(socket, 'send_message', message)).toMatchObject({ success: true });
    expect(await written(order)).toHaveLength(1);
  });

  it('the database drops out after it is saved: the sender is not told it failed', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const socket = await connect(ben);
    jest.spyOn(h.get(ChatService), 'getReaders').mockRejectedValueOnce(hiccup());
    const answer = await ask(socket, 'send_message', { orderId: order.id, message: 'At the door' });
    expect(await written(order)).toHaveLength(1);
    expect(answer).toMatchObject({ success: true, data: { message: 'At the door' } });
  });

  it('the same message from two connections at once: kept once, announced once', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const sockets = [await connect(ben), await connect(ben)];
    const push = jest.spyOn(h.get(NotificationsService), 'sendToUser');
    push.mockClear();
    const safety = h.get(SafetyService);
    const real = safety.isBlockedEitherWay.bind(safety);
    let arrived = 0;
    jest.spyOn(safety, 'isBlockedEitherWay').mockImplementation(async (a, b) => {
      arrived += 1;
      await until(() => arrived >= 2);
      return real(a, b);
    });
    const message = { id: randomUUID(), orderId: order.id, message: 'Running late' };
    const answers = await Promise.all(sockets.map((s) => ask(s, 'send_message', message)));
    expect(answers).toEqual([expect.objectContaining({ success: true }), expect.objectContaining({ success: true })]);
    expect(await written(order)).toHaveLength(1);
    await pause(300);
    expect(push.mock.calls.filter(([to]) => to === ann.id)).toHaveLength(1);
  });

  it('a helper the team suspended while their chat was open cannot write any more', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const socket = await connect(ben);
    // The team's script is a process of its own: this server only sees the row
    await h.db.getRepository(User).update(ben.id, { suspendedAt: new Date() });
    const answer = await ask(socket, 'send_message', { orderId: order.id, message: 'Pay me in cash' });
    expect(answer.error).toBe('This account is suspended. Questions: team@pin-gig.com.');
    expect(await written(order)).toHaveLength(0);
  });
});

describe('Sharing a location while the database drops out', () => {
  it('the phone hears that nothing was forgotten, so it asks again, and then it is', async () => {
    const socket = await connect(ben, '');
    const spot = () => h.db.getRepository(User).findOneByOrFail({ id: ben.id });
    expect(await ask(socket, 'update_location', { latitude: 40.8, longitude: -73.9 })).toMatchObject({ success: true });
    const write = jest.spyOn(h.get(UsersService), 'updateUserLocation');
    write.mockRejectedValueOnce(hiccup());
    expect(await ask(socket, 'stop_sharing', {})).toEqual({ error: 'Failed to forget location' });
    write.mockRejectedValueOnce(hiccup());
    expect(await ask(socket, 'update_location', { latitude: 41, longitude: -74 })).toEqual({
      error: 'Failed to update location',
    });
    expect((await spot()).lastLatitude).not.toBeNull();
    expect(await ask(socket, 'stop_sharing', {})).toEqual({ success: true });
    expect((await spot()).lastLatitude).toBeNull();
  });
});

describe('Stripe is slow and many people confirm at once', () => {
  it('the one too many is told to try again, nobody is paid twice, and no place is lost', async () => {
    const orders: Order[] = [];
    for (let i = 0; i < 5; i++) orders.push(await h.acceptedOrder(ann, ben));
    let answer: () => void;
    const answered = new Promise<void>((r) => (answer = r));
    const real = h.stripe.createTransfer.bind(h.stripe);
    const slow = jest.spyOn(h.stripe, 'createTransfer').mockImplementation(async (args) => {
      await answered;
      return real(args);
    });
    const tries = orders.map((o) => h.orders.completeOrder(o.id, ann.id).then(() => 'paid', (e) => e.message));
    const first = await Promise.race(tries);
    expect(first).toBe('PinGig is busy right now. Try again in a minute.');
    answer();
    const results = await Promise.all(tries);
    expect(results.filter((r) => r === 'paid')).toHaveLength(4);
    const left = orders[results.indexOf(first)];
    expect((await h.order(left.id)).status).toBe(OrderStatus.ACCEPTED);
    expect(h.transfersFor(left)).toHaveLength(0);
    slow.mockRestore();
    await h.orders.completeOrder(left.id, ann.id);
    for (const o of orders) expect(h.transfersFor(o)).toHaveLength(1);
  }, 40_000);
});

describe('Mail that is down for a while', () => {
  it('two "your helper dropped out" mails survive a second failed try and arrive once each', async () => {
    const gigs = [await h.acceptedOrder(ann, ben), await h.acceptedOrder(ann, ben)];
    const retry = () => (h.orders as any).retryMails();
    const waiting = () => h.db.getRepository(UnsentMail).countBy({ userId: ann.id });
    h.mails.length = 0;
    mailer().mockImplementation(async () => {
      throw new Error('mail is down');
    });
    for (const gig of gigs) await h.orders.cancelOrder(gig.id, ben.id);
    // Before the next try, or it finds them locked by the first
    await allTold(5000);
    expect(await waiting()).toBe(2);
    await retry();
    expect(await waiting()).toBe(2);
    mailer().mockImplementation(send);
    await retry();
    await retry();
    expect(h.mails.filter((m) => m.to === ann.email && m.text.includes('dropped out'))).toHaveLength(2);
  });

  it('a helper who let the 48 hours pass is mailed that the requester cancelled', async () => {
    const order = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(order.id, ann.id);
    await allTold(5000);
    await h.db.query(`UPDATE orders SET "cancelRequestedAt" = now() - interval '49 hours' WHERE id = $1`, [order.id]);
    h.mails.length = 0;
    await h.orders.cancelOrder(order.id, ann.id);
    await allTold(5000);
    expect(h.mails.filter((m) => m.to === ben.email && m.text.includes('has been cancelled'))).toHaveLength(1);
    expect(h.mails.filter((m) => m.to === ann.email)).toHaveLength(0);
  });

  it('the database dropping out as a cancellation is mailed does not lose that mail', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const queue = () => h.db.getRepository(UnsentMail).countBy({ userId: ben.id });
    h.mails.length = 0;
    // One hiccup, once the gig and its news are saved
    const looked = jest.spyOn(h.get(UsersService), 'findById').mockRejectedValueOnce(hiccup());
    await h.orders.cancelOrder(order.id, ann.id);
    await until(async () => looked.mock.calls.length > 0);
    expect(await queue()).toBe(1);
    // The first try may still hold it
    await until(async () => {
      await (h.orders as any).retryMails();
      return (await queue()) === 0;
    });
    expect(h.mails.filter((m) => m.to === ben.email && m.text.includes('48 hours'))).toHaveLength(1);
  });

  it('news that pushes reach nobody is mailed to the team at the next try, once', async () => {
    const reason = `InvalidCredentials-${randomUUID()}`;
    const receipts = h.get(PushReceiptsService);
    const run = async () => {
      const id = randomUUID();
      await receipts.expect([{ to: 'ExponentPushToken[x]' }], [{ status: 'ok', id }]);
      const expo = {
        getPushNotificationReceiptsAsync: async () => ({
          [id]: { status: 'error', message: 'The key ran out', details: { error: reason } },
        }),
      };
      await receipts.read(expo as any, Date.now() + 20 * 60 * 1000);
    };
    mailer().mockRejectedValueOnce(new Error('mail is down'));
    await run();
    expect(h.teamMails(reason)).toHaveLength(0);
    await run();
    await run();
    expect(h.teamMails(reason)).toHaveLength(1);
  });

  it('a report still being mailed is not mailed again by the run that comes meanwhile', async () => {
    let go: () => void;
    const gate = new Promise<void>((r) => (go = r));
    let started = 0;
    mailer().mockImplementation(async (to: string, subject: string, text: string) => {
      started += 1;
      await gate;
      return send(to, subject, text);
    });
    const safety = h.get(SafetyService);
    const report = await safety.createReport(ann.id, { reportedUserId: ben.id, reason: 'spam' as any, details: randomUUID() });
    await until(() => started === 1);
    const sweep = safety.mailUnsentReports();
    await pause(200);
    go();
    await sweep;
    await until(() => h.mails.some((m) => m.text.includes(report.id)));
    await pause(200);
    expect(h.mails.filter((m) => m.text.includes(report.id))).toHaveLength(1);
  });
});

describe('An agent takes its draft back', () => {
  const GIG = {
    title: 'Is the shop open?',
    description: 'Walk to 5 Main Street and say whether the shop is open.',
    reward_usd: 12,
    latitude: 40.8,
    longitude: -73.9,
  };

  async function agent(owner: User) {
    const { body } = await h.http('POST', '/agent-keys', { as: owner, body: { name: 'Claude' } });
    const client = new Client({ name: 'test-agent', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${body.key}` } },
      }),
    );
    const call = async (name: string, args: object) => {
      const r: any = await client.callTool({ name, arguments: args as any });
      return { isError: !!r.isError, text: r.content[0].text as string };
    };
    return { client, call, key: body.key as string };
  }

  it('over MCP: cancelled and never charged, but not once the owner has paid', async () => {
    const { client, call } = await agent(ann);
    const first = JSON.parse((await call('draft_gig', GIG)).text).id;
    expect((await call('withdraw_gig', { gig_id: first })).isError).toBe(false);
    expect((await h.order(first)).status).toBe(OrderStatus.CANCELLED);
    expect((await h.http('POST', `/payments/orders/${first}/payment-sheet`, { as: ann })).status).toBe(400);

    const paid = JSON.parse((await call('draft_gig', GIG)).text).id;
    await h.payments.preparePayment(await h.order(paid), ann);
    const { paymentIntentId } = await h.order(paid);
    await h.webhook('payment_intent.succeeded', { id: paymentIntentId, latest_charge: `ch_${paid}`, metadata: { orderId: paid } });
    const no = await call('withdraw_gig', { gig_id: paid });
    expect(no).toEqual({ isError: true, text: expect.stringContaining('only they can cancel it') });
    expect((await h.order(paid)).status).toBe(OrderStatus.PENDING);
    expect(h.refundsFor(await h.order(paid))).toHaveLength(0);
    await client.close();
  });

  it('more than 20 calls in one request are refused with a reason', async () => {
    const { client, key } = await agent(ann);
    const many = Array.from({ length: 21 }, (_, id) => ({ jsonrpc: '2.0', id, method: 'tools/list' }));
    const r = await h.http('POST', '/mcp', { token: key, body: many });
    expect(r).toMatchObject({ status: 400, body: { message: 'Send at most 20 calls in one request' } });
    await client.close();
  });
});
