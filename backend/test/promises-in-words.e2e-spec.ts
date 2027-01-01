/**
 * What the website, the privacy policy and the messages promise people in
 * words, checked in the database and in Redis. Promises that other files here
 * already check (deadlines, fee, payout day and minimum, refunds, chargebacks,
 * who reads a chat) are not repeated.
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { io, Socket } from 'socket.io-client';
import { ChatService } from '../src/chat/chat.service';
import { MailService } from '../src/mail/mail.service';
import { NotificationsService, POSITION_COUNTS_MS } from '../src/notifications/notifications.service';
import { FakeDisputeJudge, renderCase } from '../src/orders/dispute-judge';
import { CANCEL_RESPONSE_MS, DONE_RESPONSE_MS } from '../src/orders/orders.service';
import { RedisService } from '../src/redis/redis.service';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';

jest.setTimeout(30000);

let h: Harness;
let sockets: Socket[] = [];

beforeAll(async () => {
  h = await Harness.start();
});
afterEach(() => {
  sockets.forEach((s) => s.disconnect());
  sockets = [];
});
afterAll(() => h.stop());

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => unknown | Promise<unknown>, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (await check()) return true;
  return false;
}
const redis = () => h.get(RedisService).getClient();
const row = (id: string) => h.db.getRepository(User).findOneByOrFail({ id });
const deleteAccount = async (who: User) =>
  expect((await h.http('DELETE', '/users/me', { as: who })).status).toBe(200);

/** The app's connection for positions, logged in as `who`. */
async function phone(who: User): Promise<Socket> {
  const socket = io(h.url, { auth: { token: h.token(who) }, transports: ['websocket'], reconnection: false });
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.on('connect', () => resolve());
    socket.on('connect_error', reject);
  });
  return socket;
}
const here = { latitude: 47.123456, longitude: 8.654321 };
const sendPosition = (socket: Socket, at = here) => socket.timeout(5000).emitWithAck('update_location', at);

/** Everything in every table and every Redis key that holds one of these. */
async function traces(words: string[]): Promise<string[]> {
  const found: string[] = [];
  const has = (text: string) => words.filter((w) => text.includes(w));
  const tables: Array<{ tablename: string }> = await h.db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public'`);
  for (const { tablename } of tables) {
    const rows: Array<{ r: string }> = await h.db.query(`SELECT row_to_json(t)::text AS r FROM "${tablename}" t`);
    rows.forEach(({ r }) => has(r).forEach((w) => found.push(`${tablename}: ${w}`)));
  }
  for (const key of await redis().keys('*')) {
    const type = await redis().type(key);
    const value =
      type === 'string' ? await redis().get(key) : type === 'zset' ? (await redis().zRange(key, 0, -1)).join() : '';
    has(`${key} ${value}`).forEach((w) => found.push(`redis ${key}: ${w}`));
  }
  return found;
}

const someone = () => {
  const n = randomUUID().replace(/-/g, '').slice(0, 12);
  return {
    name: `Zelda ${n}`,
    email: `zelda_${n}@test.com`,
    phone: `+1555${Math.floor(1e6 + Math.random() * 9e6)}`,
    password: 'Sunny123day',
  };
};

async function signUp(details = someone()) {
  const { status, body } = await h.http('POST', '/auth/register', { body: details });
  expect(status).toBe(201);
  await h.db.getRepository(User).update(body.user.id, { emailVerified: true });
  return { id: body.user.id as string, token: body.token as string, ...details };
}

/** Ask for two things while the user's row is busy: they happen in the order asked. */
async function oneAfterTheOther(userId: string, first: () => Promise<unknown>, then: () => Promise<unknown>) {
  const holder = h.db.createQueryRunner();
  await holder.connect();
  await holder.startTransaction();
  const waiting = (n: number) =>
    until(async () => {
      const [{ count }] = await h.db.query(
        `SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      return count >= n;
    });
  try {
    await holder.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    const a = first();
    expect(await waiting(1)).toBe(true);
    const b = then();
    expect(await waiting(2)).toBe(true);
    await holder.commitTransaction();
    await Promise.all([a, b]);
  } finally {
    if (holder.isTransactionActive) await holder.rollbackTransaction();
    await holder.release();
  }
}

describe('"When you delete your account we erase your name, email, phone number, photo, saved location and push token"', () => {
  it('nothing of them is left in any table or Redis key, after a gig with chat and a connected phone', async () => {
    const ann = await h.user('Ann');
    const zed = await signUp();
    const avatar = `https://example.com/${randomUUID()}.png`;
    const token = `ExponentPushToken[${randomUUID()}]`;
    await h.db.getRepository(User).update(zed.id, { avatar, stripeAccountId: `acct_${zed.id}`, stripePayoutsEnabled: true });
    expect((await h.http('POST', '/users/push-token', { token: zed.token, body: { expoPushToken: token } })).status).toBe(201);
    const socket = await phone({ id: zed.id } as User);
    await sendPosition(socket);
    const order = await h.completedOrder(ann, { id: zed.id } as User);
    await h.say(order, { id: zed.id } as User, 'On my way');

    await deleteAccount({ id: zed.id } as User);

    expect(await traces([zed.name, zed.email, zed.phone, avatar, token])).toEqual([]);
    expect(await row(zed.id)).toMatchObject({
      name: 'Deleted user', email: null, phone: null, avatar: null, expoPushToken: null,
      lastLatitude: null, lastLongitude: null, lastLocationUpdatedAt: null,
    });
  });

  it('the saved location stays erased when the phone is in use during the deletion', async () => {
    const zed = await h.user('Zed');
    const socket = await phone(zed);
    let answered: Promise<unknown>;
    await oneAfterTheOther(
      zed.id,
      () => deleteAccount(zed),
      async () => {
        answered = sendPosition(socket).catch(() => undefined);
      },
    );
    await answered;
    await sleep(200);
    const { deletedAt, lastLatitude, lastLongitude } = await row(zed.id);
    expect(deletedAt).not.toBeNull();
    expect({ lastLatitude, lastLongitude }).toEqual({ lastLatitude: null, lastLongitude: null });
  });

  it('the push token stays erased when a second phone is in use during the deletion', async () => {
    const zed = await h.user('Zed');
    await oneAfterTheOther(
      zed.id,
      () => deleteAccount(zed),
      () => h.http('POST', '/users/push-token', { as: zed, body: { expoPushToken: `ExponentPushToken[${zed.id}]` } }),
    );
    const { deletedAt, expoPushToken } = await row(zed.id);
    expect(deletedAt).not.toBeNull();
    expect(expoPushToken).toBeNull();
  });
});

describe('"Records of completed gigs and payments are kept, without your personal details"', () => {
  it('the rows stay, and the other person sees "Deleted user" everywhere they look', async () => {
    const ann = await h.user('Ann');
    const zed = await h.user('Zed', true, { avatar: 'https://example.com/z.png' });
    const order = await h.completedOrder(ann, zed, 40);
    await h.say(order, zed, 'All done');
    await h.http('POST', `/users/${zed.id}/block`, { as: ann });
    await h.http('POST', '/reports', { as: ann, body: { orderId: order.id, reportedUserId: zed.id, reason: 'OTHER' } });
    await deleteAccount(zed);

    expect(await h.order(order.id)).toMatchObject({ helperId: zed.id, paymentStatus: 'PAID_OUT', stripeTransferId: order.stripeTransferId });
    const count = async (sql: string) => (await h.db.query(sql, [zed.id]))[0].count;
    expect(await count('SELECT count(*)::int AS count FROM chat_messages WHERE "senderId" = $1')).toBe(1);
    expect(await count('SELECT count(*)::int AS count FROM reports WHERE "reportedUserId" = $1')).toBe(1);

    const gone = { name: 'Deleted user', avatar: null };
    const mine = await h.http('GET', '/orders/my-orders', { as: ann });
    expect(mine.body.orders[0].helper).toMatchObject(gone);
    expect((await h.http('GET', `/orders/${order.id}`, { as: ann })).body.order.helper).toMatchObject(gone);
    expect((await h.http('GET', `/chat/${order.id}/messages`, { as: ann })).body.messages[0].senderName).toBe(gone.name);
    expect((await h.http('GET', '/users/me/blocks', { as: ann })).body.blocks.map((b: any) => b.name)).toEqual([gone.name]);
  });

  it('nothing more can be written to the person who left', async () => {
    const [ann, zed] = [await h.user('Ann'), await h.user('Zed')];
    const order = await h.completedOrder(ann, zed);
    await deleteAccount(zed);
    await expect(h.get(ChatService).saveMessage(order.id, ann.id, 'Are you there?')).rejects.toThrow('deleted their account');
    expect(await h.db.query('SELECT id FROM chat_messages WHERE "orderId" = $1', [order.id])).toEqual([]);
  });
});

describe('"You can no longer sign in; the account cannot be restored"', () => {
  it('the same email and phone make a new, empty account, and nothing old comes with it', async () => {
    const ann = await h.user('Ann');
    const zed = await signUp();
    const old = { id: zed.id } as User;
    await h.db.getRepository(User).update(zed.id, { stripeAccountId: `acct_${zed.id}`, stripePayoutsEnabled: true });
    const order = await h.completedOrder(ann, old);
    await h.say(order, old, 'Done');
    await h.http('POST', `/users/${ann.id}/block`, { token: zed.token });
    const reset = await h.http('POST', '/auth/forgot-password', { body: { email: zed.email } });
    await deleteAccount(old);

    h.mails.length = 0;
    await h.http('POST', '/auth/forgot-password', { body: { email: zed.email } });
    expect(h.mails).toEqual([]);
    for (const identifier of [zed.email, zed.phone]) {
      expect((await h.http('POST', '/auth/login', { body: { identifier, password: zed.password } })).status).toBe(401);
    }

    const again = await signUp({ name: 'Zelda', email: zed.email, phone: zed.phone, password: zed.password });
    expect(again.id).not.toBe(zed.id);
    expect((await h.http('GET', '/users/me', { token: zed.token })).status).toBe(401);
    expect((await h.http('GET', '/orders/my-orders', { token: again.token })).body.orders).toEqual([]);
    expect((await h.http('GET', `/chat/${order.id}/messages`, { token: again.token })).status).toBe(403);
    expect((await h.http('GET', '/users/me/blocks', { token: again.token })).body.blocks).toEqual([]);
    expect((await h.http('GET', '/wallet/transactions', { token: again.token })).body.transactions).toEqual([]);
    const body = { email: zed.email, code: reset.body.devResetCode, newPassword: 'Another123day' };
    expect((await h.http('POST', '/auth/reset-password', { body })).status).toBe(400);
    expect((await row(again.id)).stripeAccountId).toBeNull();
  });
});

describe('"Open gigs must be completed or cancelled first"', () => {
  it('a gig whose card payment was never finished can be cancelled, and money arriving after the account is gone goes back', async () => {
    const ann = await h.user('Ann');
    const { id } = await h.orders.createOrder(ann.id, { title: 'Water plants', rewardAmount: 20, ...here });
    await h.payments.preparePayment(await h.order(id), ann);
    expect((await h.http('DELETE', '/users/me', { as: ann })).status).toBe(400);
    expect((await h.http('POST', `/orders/${id}/cancel`, { as: ann })).status).toBe(201);
    await deleteAccount(ann);
    const { paymentIntentId } = await h.order(id);
    expect(await h.webhook('payment_intent.succeeded', { id: paymentIntentId, metadata: { orderId: id } })).toBe(200);
    expect(await h.order(id)).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED' });
    expect(h.refundsFor(await h.order(id))).toHaveLength(1);
  });
});

describe('"Your real-time position is kept temporarily in a cache and removed when you disconnect"', () => {
  it('nothing in the cache has it, not even what an older version left there', async () => {
    await redis().geoAdd('users:locations', { ...here, member: randomUUID() });
    await h.stop();
    h = await Harness.start();
    const zed = await h.user('Zed');
    await sendPosition(await phone(zed));
    expect(await redis().exists('users:locations')).toBe(0);
    expect((await traces([zed.id])).filter((t) => t.startsWith('redis'))).toEqual([]);
  });

  it('it is kept only where the policy says', async () => {
    const log = console.log as unknown as jest.Mock;
    const socket = await phone(await h.user('Zed'));
    log.mockClear();
    await sendPosition(socket);
    const written = log.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('47.123456') || l.includes('8.654321'));
    expect(written).toEqual([]);
  });
});

describe('"Turning off Alerts for new gigs erases your last known location"', () => {
  it('from the database', async () => {
    const zed = await h.user('Zed');
    const socket = await phone(zed);
    await sendPosition(socket);
    await socket.timeout(5000).emitWithAck('stop_sharing');
    expect(await row(zed.id)).toMatchObject({ lastLatitude: null, lastLongitude: null, lastLocationUpdatedAt: null });
  });
});

describe('"Other users: your name, photo, ratings, the gigs you post and their approximate location"', () => {
  it('someone only looking at an open gig is shown what the policy lists', async () => {
    const [ann, cat] = [await h.user('Ann'), await h.user('Cat')];
    const { id } = await h.paidOrder(ann);
    const { body, status } = await h.http('GET', `/orders/${id}`, { as: cat });
    expect(status).toBe(200);
    expect(Object.keys(body.order).filter((k) => /^(stripe|paymentIntent)/.test(k) && body.order[k])).toEqual([]);
  });
});

describe('"We review every report within 24 hours"', () => {
  it('a report made while mail is down still reaches the team once mail works again', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    h.mails.length = 0;
    (h.get(MailService).send as jest.Mock).mockImplementationOnce(async () => {
      throw new Error('SES is down');
    });
    const made = await h.http('POST', '/reports', { as: ann, body: { reportedUserId: ben.id, reason: 'SAFETY' } });
    expect(made.status).toBe(201);
    await sleep(100);
    // Everything the server does on its timer
    await (h.orders as any).sweep();
    await sleep(100);
    // Other files leave reports behind that the sweep mails as well
    expect(h.teamMails('New report').filter((m) => m.text.includes(made.body.report?.id ?? ben.id))).toHaveLength(1);
  });
});

describe('"The gig details and the gig’s chat are reviewed by an AI model. Only the data of the disputed gig is used"', () => {
  const judge = () => h.orders.disputeJudge as FakeDisputeJudge;
  async function judged(description: string, said: string) {
    const [ann, ben] = [await h.user('Annabel'), await h.user('Benedict')];
    const other = await h.acceptedOrder(ann, ben);
    await h.say(other, ann, 'about the other gig');
    const order = await h.acceptedOrder(ann, ben);
    await h.set(order.id, { description });
    await h.say(order, ben, said);
    await h.orders.markDone(order.id, ben.id);
    await h.orders.disputeOrder(order.id, ann.id);
    await h.set(order.id, { disputedAt: new Date(Date.now() - 25 * HOUR) });
    judge().cases.length = 0;
    await h.orders.settleDisputes();
    expect(judge().cases).toHaveLength(1);
    return { ann, ben, sent: judge().cases[0] };
  }

  it('it is given the listed details and this chat, and nothing about who or where they are', async () => {
    const { ann, ben, sent } = await judged('Two boxes', 'I carried them');
    expect(Object.keys(sent).sort()).toEqual(
      ['acceptedAt', 'cancelDeclinedAt', 'cancelRequestedAt', 'description', 'disputedAt', 'doneAt', 'kind', 'messages', 'rewardUsd', 'title'],
    );
    expect(sent.messages.map((m) => m.text)).toEqual(['I carried them']);
    const text = renderCase(sent);
    for (const secret of [ann.name, ben.name, ann.email, ben.email, ann.id, ben.id, '40.8', '-73.9']) {
      expect(text).not.toContain(secret);
    }
  });

  it('the whole description reaches the model (the app allows 1000 characters)', async () => {
    const { sent } = await judged(`${'Please be careful. '.repeat(40)}The blue box must not be tilted.`, 'Done');
    expect(renderCase(sent)).toContain('must not be tilted');
  });

  it('a long explanation in the chat reaches the model whole (the chat allows 2000 characters)', async () => {
    const { sent } = await judged('Two boxes', `${'First I went there. '.repeat(40)}The photo proves I left it at the door.`);
    expect(renderCase(sent)).toContain('left it at the door');
  });
});

describe('"You can ask for a person to review an automatic decision within 7 days"', () => {
  it.each(['refund', 'payout'])('after an automatic %s both are told how, by email too', async (verdict) => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const order = await h.disputedOrder(ann, ben);
    await h.say(order, ann, `[fake:${verdict}]`);
    h.mails.length = 0;
    await h.orders.settleDisputes();
    for (const who of [ann, ben]) {
      const told = h.mails.filter((m) => m.to === who.email).map((m) => m.text);
      expect(told).toHaveLength(1);
      expect(told[0]).toMatch(/team@pin-gig\.com within 7 days/);
    }
  });
});

describe('Numbers that the app and the AI agents are told in words', () => {
  const source = (path: string) => readFileSync(join(__dirname, '../..', path), 'utf8');
  const config = async () => (await h.http('GET', '/payments/config', { as: await h.user('Ann') })).body;
  const hours = (ms: number) => ms / HOUR;

  it('the app and the agent API give the hours the server counts', () => {
    const app = source('mobile/src/screens/OrderDetailScreen.tsx');
    const [done, cancel] = [hours(DONE_RESPONSE_MS), hours(CANCEL_RESPONSE_MS)];
    expect(app).toContain(`within ${done} hours, you are paid automatically`);
    expect(app).toContain(`hoursAfter(order.doneAt, ${done})`);
    expect(app).toContain(`within ${cancel} hours, the gig is cancelled and you are refunded`);
    expect(app).toContain(`hoursAfter(order.cancelRequestedAt, ${cancel})`);
    expect(source('backend/src/agents/agents.service.ts')).toContain(`paid ${done} hours after marking it done`);
    expect(source('mobile/src/screens/HomeScreen.tsx')).toContain(
      `Near where you last opened PinGig, for ${hours(POSITION_COUNTS_MS)} hours`,
    );
  });

  it('the Wallet names the smallest payout', async () => {
    const { minPayoutUsd } = await config();
    expect(source('mobile/src/screens/WalletScreen.tsx')).toContain(`once they reach $${minPayoutUsd};`);
  });

  it('an AI agent is told the fee and the smallest reward', async () => {
    const { platformFeePercentage, minRewardUsd } = await config();
    const tools = source('backend/src/agents/mcp.controller.ts');
    expect(tools).toContain(`PinGig keeps ${platformFeePercentage}% of it.`);
    expect(tools).toContain(`You may offer $${minRewardUsd} to `);
  });
});

describe('"A notification about a message says who sent it, not what it says"', () => {
  it('has the sender and the gig, and none of the words', async () => {
    const [ann, ben] = [await h.user('Annabel'), await h.user('Benedict')];
    const order = await h.acceptedOrder(ann, ben);
    const push = jest.spyOn(h.get(NotificationsService), 'sendToUser');
    await h.get(ChatService).saveMessage(order.id, ben.id, 'The door code is 4711');
    expect(await until(() => push.mock.calls.some(([to]) => to === ann.id))).toBe(true);
    const sent = JSON.stringify(push.mock.calls.filter(([to]) => to === ann.id).map((c) => c.slice(1, 3)));
    expect(sent).toContain(ben.name);
    expect(sent).not.toContain('4711');
    push.mockRestore();
  });
});

describe('"You need a verified email address to post or accept a gig"', () => {
  it('refuses both without one', async () => {
    const [ann, nia] = [await h.user('Ann'), await h.user('Nia', false, { emailVerified: false })];
    const { id } = await h.paidOrder(ann);
    const gig = { title: 'Water plants', rewardAmount: 20, ...here };
    for (const answer of [
      await h.http('POST', '/orders', { as: nia, body: gig }),
      await h.http('POST', `/orders/${id}/accept`, { as: nia }),
    ]) {
      expect(answer.status).toBe(403);
      expect(answer.body.error).toBe('EMAIL_NOT_VERIFIED');
    }
  });
});
