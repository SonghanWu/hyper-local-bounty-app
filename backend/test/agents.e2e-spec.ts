import { randomUUID } from 'crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { AGENT_NOTE, AGENT_PREFIX } from '../src/agents/agent-policy';
import { Order } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());
afterEach(() => {
  process.env.AGENT_API = 'on';
});

const GIG = {
  title: 'Is the pharmacy open?',
  description: 'Go to 2920 Broadway, look at the door and write me the opening hours on the sign.',
  rewardAmount: 15,
  latitude: 40.8075,
  longitude: -73.9626,
};

async function connect(owner: User, body: object = {}): Promise<{ key: string; id: string }> {
  const r = await h.http('POST', '/agent-keys', { as: owner, body: { name: 'Claude', ...body } });
  expect(r.status).toBe(201);
  return { key: r.body.key, id: r.body.agent.id };
}

const draft = (key: string, body: object = {}) => h.http('POST', '/agent/gigs', { token: key, body: { ...GIG, ...body } });

/** The owner taps Pay in the app, and Stripe confirms. */
async function pay(owner: User, id: string) {
  expect((await h.http('POST', `/payments/orders/${id}/payment-sheet`, { as: owner })).status).toBe(200);
  const { paymentIntentId } = await h.order(id);
  await h.webhook('payment_intent.succeeded', { id: paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } });
}

const nearby = async (helper: User): Promise<any[]> =>
  (await h.http('GET', `/orders/nearby?latitude=${GIG.latitude}&longitude=${GIG.longitude}&radius=1000`, { as: helper })).body.orders;

async function mcp(key: string, versionNegotiation?: any) {
  const client = new Client({ name: 'test-agent', version: '1' }, versionNegotiation && { versionNegotiation });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${h.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }),
  );
  const call = async (name: string, args: object = {}) => {
    const r: any = await client.callTool({ name, arguments: args as any });
    return { isError: !!r.isError, text: r.content[0].text as string, json: () => JSON.parse(r.content[0].text) };
  };
  return { client, call };
}

describe('an agent hires a person', () => {
  it.each([
    ['clients from 2025', undefined],
    ['clients from 2026', { mode: 'auto' }],
  ])('from draft to payout over MCP, with %s', async (_, negotiation) => {
    const [owner, helper] = [await h.user('Owner'), await h.user('Helper')];
    const { key } = await connect(owner);
    const { client, call } = await mcp(key, negotiation);
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([
      'draft_gig', 'get_gig', 'list_gigs', 'message_helper', 'withdraw_gig',
    ]);

    const { rewardAmount, ...rest } = GIG;
    const drafted = (await call('draft_gig', { ...rest, reward_usd: rewardAmount })).json();
    const { id } = drafted;
    expect(drafted.state).toBe('waiting_for_owner_approval');

    // Nobody but the owner knows of it, and the owner was told
    expect((await nearby(helper)).map((o) => o.id)).not.toContain(id);
    expect((await h.http('POST', `/orders/${id}/accept`, { as: helper })).status).toBe(400);
    // It is sent after the agent has its answer
    const mail = () => h.mails.find((m) => m.to === owner.email);
    for (let i = 0; i < 100 && !mail(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(mail().text).toContain('Your AI agent "Claude" wants to post "Is the pharmacy open?" for $15.00');

    await pay(owner, id);
    const seen = (await nearby(helper)).find((o) => o.id === id);
    expect(seen).toMatchObject({ postedByAgent: true, description: GIG.description + AGENT_NOTE });
    expect(seen).not.toHaveProperty('agentKeyId');
    expect((await call('get_gig', { gig_id: id })).json().state).toBe('waiting_for_helper');

    await h.http('POST', `/orders/${id}/accept`, { as: helper });
    await call('message_helper', { gig_id: id, message: 'Please also check the back door.' });
    await h.say(await h.order(id), helper, 'Open 8am to 10pm, back door closed.');
    await h.http('POST', `/orders/${id}/mark-done`, { as: helper });

    const result = (await call('get_gig', { gig_id: id })).json();
    expect(result.state).toBe('helper_says_done');
    expect(result.messages.map((m) => [m.from, m.text])).toEqual([
      ['agent', `${AGENT_PREFIX}Please also check the back door.`],
      ['helper', 'Open 8am to 10pm, back door closed.'],
    ]);
    // Nothing says who the helper is
    expect(JSON.stringify(result)).not.toContain(helper.id);
    expect(h.transfersFor(await h.order(id))).toHaveLength(0);

    await h.http('POST', `/orders/${id}/complete`, { as: owner });
    expect((await call('list_gigs')).json().gigs[0]).toMatchObject({ id, state: 'completed' });
    expect(h.transfersFor(await h.order(id))).toHaveLength(1);
    await client.close();
  });

  it('gets readable errors over MCP', async () => {
    const { key } = await connect(await h.user('Owner'));
    const { client, call } = await mcp(key);
    const { rewardAmount, ...rest } = GIG;
    const refused = await call('draft_gig', { ...rest, description: 'Send me the verification code from your phone', reward_usd: 15 });
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('verification codes') });
    expect((await call('draft_gig', { ...rest, reward_usd: 100 })).text).toContain('at most $20');
    expect((await call('draft_gig', { ...rest, title: ' ', reward_usd: 15 })).isError).toBe(true);
    expect((await call('get_gig', { gig_id: randomUUID() })).text).toBe('Gig not found');
    await client.close();
  });
});

describe('what a key cannot do', () => {
  it('is no login, and a login is no key', async () => {
    const owner = await h.user('Owner');
    const { key } = await connect(owner);
    for (const path of ['/orders/my-orders', '/users/me', '/auth/me', '/agent-keys']) {
      expect((await h.http('GET', path, { token: key })).status).toBe(401);
    }
    expect((await h.http('GET', '/agent/gigs', { as: owner })).status).toBe(401);
    expect((await h.http('GET', '/agent/gigs')).status).toBe(401);
    expect((await h.http('POST', '/mcp', { body: {} })).status).toBe(401);
    expect((await h.http('GET', '/agent/gigs', { token: `${key}x` })).status).toBe(401);
  });

  it('is never stored or shown again', async () => {
    const owner = await h.user('Owner');
    const { key, id } = await connect(owner);
    const [row] = await h.db.query('SELECT * FROM agent_keys WHERE id = $1', [id]);
    expect(JSON.stringify(row)).not.toContain(key);
    const list = await h.http('GET', '/agent-keys', { as: owner });
    expect(list.body.agents).toEqual([
      { id, name: 'Claude', lastFour: key.slice(-4), maxRewardUsd: 20, createdAt: expect.any(String) },
    ]);
  });

  it('sees only the gigs it wrote', async () => {
    const owner = await h.user('Owner');
    const [one, two] = [await connect(owner), await connect(owner)];
    const byHand = await h.paidOrder(owner);
    const { id } = (await draft(one.key)).body.gig;
    for (const [key, gig] of [[two.key, id], [one.key, byHand.id]]) {
      expect((await h.http('GET', `/agent/gigs/${gig}`, { token: key })).status).toBe(404);
      expect((await h.http('DELETE', `/agent/gigs/${gig}`, { token: key })).status).toBe(404);
      expect((await h.http('POST', `/agent/gigs/${gig}/messages`, { token: key, body: { message: 'hi' } })).status).toBe(404);
    }
    expect((await h.http('GET', '/agent/gigs', { token: two.key })).body.gigs).toEqual([]);
    // An id of someone else's gig gives nothing away either
    expect((await draft(one.key, { id: byHand.id })).status).toBe(409);
  });

  it('cannot cancel, confirm or change what is paid', async () => {
    const [owner, helper] = [await h.user('Owner'), await h.user('Helper')];
    const { key } = await connect(owner);
    const { id } = (await draft(key)).body.gig;
    await pay(owner, id);
    expect((await h.http('DELETE', `/agent/gigs/${id}`, { token: key })).status).toBe(400);
    await h.orders.acceptOrder(id, helper.id);
    expect((await h.http('DELETE', `/agent/gigs/${id}`, { token: key })).status).toBe(400);
    for (const action of ['complete', 'cancel', 'dispute']) {
      expect((await h.http('POST', `/orders/${id}/${action}`, { token: key })).status).toBe(401);
    }
    expect((await h.order(id)).status).toBe('ACCEPTED');
    expect(h.refundsFor(await h.order(id))).toHaveLength(0);
  });

  it('withdraws a draft, which can then not be paid', async () => {
    const owner = await h.user('Owner');
    const { key } = await connect(owner);
    const { id } = (await draft(key)).body.gig;
    expect((await h.http('DELETE', `/agent/gigs/${id}`, { token: key })).body.gig.state).toBe('cancelled');
    expect((await h.http('POST', `/payments/orders/${id}/payment-sheet`, { as: owner })).status).toBe(400);
  });
});

describe('limits', () => {
  it('three drafts wait at once, also when asked for at the same time, and ten a day', async () => {
    const owner = await h.user('Owner');
    const { key } = await connect(owner);
    const { key: other } = await connect(owner);
    const all = await Promise.all([key, other, key, other, key, other].map((k) => draft(k)));
    expect(all.filter((r) => r.status === 201)).toHaveLength(3);
    const waiting = () => h.db.getRepository(Order).findBy({ requesterId: owner.id, paymentStatus: 'REQUIRES_PAYMENT' as any });
    for (let made = 3; made < 10; made++) {
      const [first] = await waiting();
      await h.orders.cancelOrder(first.id, owner.id);
      expect((await draft(key)).status).toBe(201);
    }
    await h.orders.cancelOrder((await waiting())[0].id, owner.id);
    const refused = await draft(key);
    expect(refused).toMatchObject({ status: 400, body: { message: expect.stringContaining('10 gigs a day') } });
    // The owner is not limited by what the agents did
    expect((await h.http('POST', '/orders', { as: owner, body: GIG })).status).toBe(201);
  });

  it('trying again makes one gig and one mail', async () => {
    const owner = await h.user('Owner');
    const { key } = await connect(owner);
    const id = randomUUID();
    const tries = await Promise.all([1, 2, 3].map(() => draft(key, { id })));
    expect(tries.map((r) => r.body.gig?.id)).toEqual([id, id, id]);
    await new Promise((r) => setTimeout(r, 200));
    expect(h.mails.filter((m) => m.to === owner.email)).toHaveLength(1);
  });

  it('says so when an id comes again with other words: the gig is still the first one', async () => {
    const { key } = await connect(await h.user('Owner'));
    const id = randomUUID();
    expect((await draft(key, { id })).body.gig.note).toBeUndefined();
    expect((await draft(key, { id })).body.gig.note).toBeUndefined();
    const { body } = await draft(key, { id, title: 'Something else entirely' });
    expect(body.gig).toMatchObject({ id, note: expect.stringContaining('choose a new request_id') });
    expect(body.gig.title).not.toBe('Something else entirely');
    const moved = await draft(key, { id, latitude: GIG.latitude + 0.001 });
    expect(moved.body.gig.note).toContain('choose a new request_id');
  });

  it('keeps to the reward the owner allowed', async () => {
    const { key } = await connect(await h.user('Owner'), { maxRewardUsd: 50 });
    expect((await draft(key, { rewardAmount: 50.01 })).status).toBe(400);
    expect((await draft(key, { rewardAmount: 5 })).status).toBe(400);
    expect((await draft(key, { rewardAmount: 50 })).status).toBe(201);
    for (const maxRewardUsd of [9, 201, '50']) {
      const r = await h.http('POST', '/agent-keys', { as: await h.user('Other'), body: { name: 'x', maxRewardUsd } });
      expect(r.status).toBe(400);
    }
  });

  it('does not let an agent pester the helper', async () => {
    const [owner, helper] = [await h.user('Owner'), await h.user('Helper')];
    const { key } = await connect(owner);
    const { id } = (await draft(key)).body.gig;
    const write = async (message = 'Are you there yet?') =>
      (await h.http('POST', `/agent/gigs/${id}/messages`, { token: key, body: { message } })).status;
    await pay(owner, id);
    expect(await write()).toBe(400);
    await h.orders.acceptOrder(id, helper.id);
    expect([await write(), await write(), await write(), await write()]).toEqual([200, 200, 200, 400]);
    // The owner writing in between is no answer from the helper
    await h.say(await h.order(id), owner, 'Thanks for doing this!');
    expect(await write()).toBe(400);
    await h.say(await h.order(id), helper, 'Five minutes.');
    expect(await write('Send me your passport')).toBe(400);
    expect(await write()).toBe(200);
  });

  it('counts messages sent at the same time', async () => {
    const [owner, helper] = [await h.user('Owner'), await h.user('Helper')];
    const { key } = await connect(owner);
    const { id } = (await draft(key)).body.gig;
    await pay(owner, id);
    await h.orders.acceptOrder(id, helper.id);
    const write = () => h.http('POST', `/agent/gigs/${id}/messages`, { token: key, body: { message: 'Hello?' } });
    for (let round = 0; round < 4; round++) await Promise.all(Array.from({ length: 6 }, write));
    const r = await h.http('GET', `/agent/gigs/${id}`, { token: key });
    expect(r.body.gig.messages).toHaveLength(3);
  });

  it('has room for five agents', async () => {
    const owner = await h.user('Owner');
    const all = await Promise.all(
      Array.from({ length: 7 }, () => h.http('POST', '/agent-keys', { as: owner, body: { name: 'x' } })),
    );
    expect(all.filter((r) => r.status === 201)).toHaveLength(5);
  });
});

describe('who can have a key', () => {
  it('ends with being revoked, by its owner only', async () => {
    const owner = await h.user('Owner');
    const { key, id } = await connect(owner);
    expect((await h.http('DELETE', `/agent-keys/${id}`, { as: await h.user('Other') })).status).toBe(404);
    expect((await h.http('GET', '/agent/gigs', { token: key })).status).toBe(200);
    expect((await h.http('DELETE', `/agent-keys/${id}`, { as: owner })).status).toBe(200);
    expect((await h.http('GET', '/agent/gigs', { token: key })).status).toBe(401);
  });

  it.each([
    ['a new password', { sessionsValidFrom: new Date(Date.now() + 60_000) }],
    ['a deleted account', { deletedAt: new Date() }],
  ])('ends with %s', async (_, change) => {
    const owner = await h.user('Owner');
    const { key } = await connect(owner);
    await h.db.getRepository(User).update(owner.id, change);
    expect((await h.http('GET', '/agent/gigs', { token: key })).status).toBe(401);
  });

  it('is not for demo accounts or people without a verified email', async () => {
    const demo = await h.user('Demo', false, { email: 'team+appreview@pin-gig.com' });
    const unverified = await h.user('New', false, { emailVerified: false });
    for (const as of [demo, unverified]) {
      expect((await h.http('POST', '/agent-keys', { as, body: { name: 'x' } })).status).toBe(403);
    }
    await h.db.getRepository(User).delete(demo.id);
  });

  it('does not exist unless it is switched on', async () => {
    const owner = await h.user('Owner');
    const { key } = await connect(owner);
    process.env.AGENT_API = '';
    expect((await h.http('GET', '/agent-keys', { as: owner })).status).toBe(404);
    expect((await draft(key)).status).toBe(404);
    expect((await h.http('POST', '/mcp', { token: key, body: {} })).status).toBe(404);
  });
});
