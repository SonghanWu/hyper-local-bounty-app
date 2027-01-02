import { randomUUID } from 'crypto';
import { RedisService } from '../src/redis/redis.service';
import { OrderStatus } from '../src/orders/order.entity';
import { Harness } from './harness';
import { compileScripts, runScript } from './run-script';

/** What stays of someone who left, and what the team's scripts say when things go wrong. */
jest.setTimeout(120000);

let h: Harness;

beforeAll(async () => {
  compileScripts();
  h = await Harness.start();
});
afterAll(() => h.stop());

describe('the team scripts', () => {
  it('say what the team can do when the helper account is gone', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const order = await h.disputedOrder(ann, ben);
    // The fake's transfer doesn't mind a gone account, the real one does
    (h.stripe as any).goneAccounts.add(ben.stripeAccountId);
    const transfer = jest.spyOn(h.stripe, 'createTransfer').mockRejectedValue(new Error('no account'));
    h.mails.length = 0;

    const { code, out } = await runScript(h, 'resolve-dispute', order.id, 'payout');
    transfer.mockRestore();

    expect(code).toBe(1);
    expect(out).toContain("The helper's Stripe account is gone, so they have to set up payouts again. The reward is still held.\nOnce that is sorted out, run the same command again.");
    expect(h.mails.filter((m) => m.to === ann.email)).toEqual([]);
    expect((await h.order(order.id)).status).toBe(OrderStatus.ACCEPTED);
  });

  it('answer a wrong id in plain words', async () => {
    for (const id of ['abc', randomUUID()]) {
      for (const [name, ...args] of [['resolve-dispute', id, 'refund'], ['moderate', 'delete-account', id]]) {
        const run = await runScript(h, name, ...args);
        expect([name, id, run.code]).toEqual([name, id, 1]);
        expect(run.out).not.toMatch(/syntax|QueryFailed|TypeError|undefined/);
      }
    }
  });

  it('do not say the helper was paid when nobody was', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const order = await h.acceptedOrder(ann, ben);
    const dispute = (type: string, id: string, extra = {}) =>
      h.webhook(`charge.dispute.${type}`, { id, payment_intent: order.paymentIntentId, amount: 500, ...extra });
    h.mails.length = 0;
    await dispute('created', 'dp_1', { status: 'needs_response' });
    await dispute('created', 'dp_2', { status: 'needs_response' });
    await dispute('closed', 'dp_1', { status: 'lost' });
    await dispute('closed', 'dp_2', { status: 'lost' });

    const news = h.teamMails('').map((m) => m.text);
    expect(news.filter((t) => t.includes('was lost'))).toHaveLength(2);
    expect(news.join('\n')).not.toContain('after the helper was paid');
  });
});

describe('after an account is deleted', () => {
  it('nothing they typed or were called stays, except what the policy keeps', async () => {
    const mark = `zq${randomUUID().slice(0, 8)}`;
    const phone = `+15555${String(Date.now()).slice(-6)}`;
    const mia = await h.user(`Mia${mark}`, false, { phone, stripeAccountId: `acct_${randomUUID()}`, stripePayoutsEnabled: true });
    const ben = await h.user('Ben');
    const as = mia;
    const statuses: string[] = [];
    const post = async (path: string, body: unknown) => {
      const { status } = await h.http('POST', path, { as, body });
      if (status >= 300) statuses.push(`${path} ${status}`);
    };

    const posted = await h.completedOrder(mia, ben);
    const helped = await h.completedOrder(ben, mia);
    await h.say(posted, mia, `said ${mark}`);
    await h.set(posted.id, { title: `title ${mark}`, description: `about ${mark}` });
    await post('/reports', { reportedUserId: ben.id, reason: 'OTHER', details: `report ${mark}` });
    await h.http('PATCH', '/users/me/location', { as, body: { latitude: 40.8, longitude: -73.9 } });
    await post('/users/push-token', { expoPushToken: `ExponentPushToken[${mark}]` });
    await post('/agent-keys', { name: `key ${mark}`, maxRewardUsd: 10 });
    const open = await h.disputedOrder(mia, ben);
    await h.say(open, mia, `dispute ${mark}`);
    await h.orders.resolveDispute(open.id, 'refund');
    await post(`/users/${ben.id}/block`, {});
    await h.db.query(`INSERT INTO unsent_mails ("userId", message, since) VALUES ($1, $2, now())`, [mia.id, `unsent ${mark}`]);

    expect(statuses).toEqual([]);
    expect((await h.http('DELETE', '/users/me', { as })).status).toBeLessThan(300);

    const found: string[] = [];
    const needles = [mark, mia.email, phone];
    const columns = await h.db.query(
      `SELECT table_name AS t, column_name AS c FROM information_schema.columns
       WHERE table_schema = 'public' AND data_type IN ('text', 'character varying', 'json', 'jsonb', 'ARRAY')`,
    );
    for (const { t, c } of columns) {
      for (const needle of needles) {
        const [{ n }] = await h.db.query(`SELECT count(*)::int AS n FROM "${t}" WHERE strpos("${c}"::text, $1) > 0`, [needle]);
        if (n) found.push(`${t}.${c} ${needle === mark ? 'marker' : needle === phone ? 'phone' : 'email'}`);
      }
    }
    const redis = h.get(RedisService).getClient();
    for (const key of await redis.keys('*')) {
      const type = await redis.type(key);
      const value =
        type === 'string' ? await redis.get(key)
        : type === 'set' ? await redis.sMembers(key)
        : type === 'hash' ? await redis.hGetAll(key)
        : type === 'list' ? await redis.lRange(key, 0, -1)
        : type === 'zset' ? await redis.zRange(key, 0, -1)
        : null;
      if (needles.some((n) => `${key} ${JSON.stringify(value)}`.includes(n))) found.push(`redis ${key}`);
    }
    // Messages, reports and the records of gigs are kept (privacy.html, delete-account.html).
    // Names of agent keys are not on that list
    expect([...new Set(found)].sort()).toEqual([
      'chat_messages.message marker',
      'orders.description marker',
      'orders.title marker',
      'reports.details marker',
    ]);

    // The other one's lists and chat still open
    const mine = await h.http('GET', '/orders/my/accepted', { as: ben });
    const chat = await h.http('GET', `/chat/${posted.id}/messages`, { as: ben });
    for (const r of [mine, chat]) {
      expect(JSON.stringify(r.body)).not.toContain(mia.email);
      expect(JSON.stringify(r.body)).not.toContain(`Mia${mark}`);
    }
    expect(helped.helperId).toBe(mia.id);
  });

  it('is refused while money is held, and works once when asked twice at once', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const order = await h.disputedOrder(ann, ben);
    const refused = (who: typeof ann) => h.http('DELETE', '/users/me', { as: who }).then(({ status, body }) => `${status} ${body.message}`);
    for (const who of [ann, ben]) {
      expect(await refused(who)).toBe('400 You have 1 open gig. Complete or cancel it before deleting your account.');
    }
    const more = await h.paidOrder(ann);
    expect(await refused(ann)).toBe('400 You have 2 open gigs. Complete or cancel them before deleting your account.');
    await h.orders.cancelOrder(more.id, ann.id);
    const run = await runScript(h, 'moderate', 'delete-account', ann.id);
    expect(run.out).toContain('open gig');
    await h.orders.resolveDispute(order.id, 'payout');

    const both = await Promise.all([1, 2].map(() => runScript(h, 'moderate', 'delete-account', ann.id)));
    expect(both.map((r) => r.code).sort()).toEqual([0, 1]);
    expect(both.find((r) => r.code === 1)!.out).toMatch(/No such account|User not found/);
    expect((await runScript(h, 'moderate', 'suspend', ann.id)).out).toContain('No such account');
    const again = await runScript(h, 'resolve-dispute', order.id, 'payout');
    expect(again.out).toContain('no open dispute');
    expect((await runScript(h, 'moderate', 'remove-gig', order.id)).out).toContain('already completed');
    expect(h.transfersFor(order)).toHaveLength(1);
  });
});
