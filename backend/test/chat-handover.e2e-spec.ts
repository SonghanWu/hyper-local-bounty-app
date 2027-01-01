import { randomUUID } from 'crypto';
import { AgentsService } from '../src/agents/agents.service';
import { ChatMessage } from '../src/chat/chat-message.entity';
import { ChatService } from '../src/chat/chat.service';
import { ChatGateway } from '../src/chat/chat.gateway';
import { SafetyService } from '../src/safety/safety.service';
import { Harness } from './harness';

/** A message and a change in the gig at the same moment, and what is read afterwards. */
let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(() => h.stop());

const people = async () => [await h.user('Ann'), await h.user('Ben'), await h.user('Cat')];
const kept = (orderId: string) => h.db.getRepository(ChatMessage).findBy({ orderId });

/** Runs `change` after the server looked at the gig and before it saves. */
function meanwhile(change: () => Promise<unknown>) {
  const safety = h.get(SafetyService);
  const real = safety.isBlockedEitherWay.bind(safety);
  const spy = jest.spyOn(safety, 'isBlockedEitherWay').mockImplementationOnce(async (a, b) => {
    spy.mockRestore();
    await change();
    return real(a, b);
  });
}

describe('The gig changes while a message is being saved', () => {
  it.each([true, false])('never hands the new helper what was written to the old one (app says whom: %s)', async (says) => {
    const [ann, ben, cat] = await people();
    const { id } = await h.acceptedOrder(ann, ben);
    meanwhile(async () => {
      await h.orders.cancelOrder(id, ben.id);
      await h.orders.acceptOrder(id, cat.id);
    });
    await expect(h.get(ChatService).saveMessage(id, ann.id, 'For Ben', randomUUID(), says ? ben.id : undefined))
      .rejects.toThrow('no longer in this gig');
    expect(await kept(id)).toEqual([]);
  });

  it('refuses the words of a helper who dropped out meanwhile', async () => {
    const [ann, ben] = await people();
    const { id } = await h.acceptedOrder(ann, ben);
    meanwhile(() => h.orders.cancelOrder(id, ben.id));
    await expect(h.get(ChatService).saveMessage(id, ben.id, 'On my way', randomUUID(), ann.id)).rejects.toThrow('involved in');
    expect(await kept(id)).toEqual([]);
  });

  it('refuses a message to a gig cancelled meanwhile', async () => {
    const [ann, ben] = await people();
    const { id } = await h.acceptedOrder(ann, ben);
    meanwhile(() => h.set(id, { status: 'cancelled' as any }));
    await expect(h.get(ChatService).saveMessage(id, ann.id, 'Hello', randomUUID(), ben.id)).rejects.toThrow('cancelled');
    expect(await kept(id)).toEqual([]);
  });
});

it('keeps an id sent in capitals as it lists it', async () => {
  const [ann, ben] = await people();
  const { id: orderId } = await h.acceptedOrder(ann, ben);
  const id = randomUUID();
  const client = { data: { userId: ann.id } } as any;
  const send = (data: object) =>
    h.get(ChatGateway).handleSendMessage(client, { id: id.toUpperCase(), orderId, message: 'Hi', to: ben.id, ...data }) as Promise<any>;
  expect((await send({})).data).toMatchObject({ id, orderId });
  expect((await send({})).data.id).toBe(id);
  expect((await kept(orderId)).map((m) => m.id)).toEqual([id]);
});

it('tells an agent which words came from an earlier helper', async () => {
  const [ann, ben, cat] = await people();
  const agents = h.get(AgentsService);
  const { agent } = await agents.createKey(ann, { name: 'Robo' });
  const order = await h.acceptedOrder(ann, ben);
  await h.set(order.id, { agentKeyId: agent.id });
  const chat = h.get(ChatService);
  await chat.saveMessage(order.id, ben.id, 'I have the key');
  const from = async () => (await agents.getGig(agent, order.id)).messages.map((m) => m.from);
  expect(await from()).toEqual(['helper']);
  await h.orders.cancelOrder(order.id, ben.id);
  expect(await from()).toEqual(['earlier helper']);
  await h.orders.acceptOrder(order.id, cat.id);
  await chat.saveMessage(order.id, cat.id, 'Where is the key?');
  expect(await from()).toEqual(['earlier helper', 'helper']);

  // Nor does the new one know what the other was told
  await h.set(order.id, { acceptedAt: new Date(Date.now() + 60_000) });
  await chat.saveMessage(order.id, ann.id, 'The code is 1234');
  const told = async () => (await agents.getGig(agent, order.id)).messages.filter((m) => m.from === 'owner').map((m: any) => m.to);
  expect(await told()).toEqual(['earlier helper']);
  await h.set(order.id, { acceptedAt: new Date(Date.now() - 60_000) });
  expect(await told()).toEqual([undefined]);
});

it("an agent's answer to one helper does not reach the next, until it has read the gig again", async () => {
  const [ann, ben, cat] = await people();
  const agents = h.get(AgentsService);
  const { agent } = await agents.createKey(ann, { name: 'Robo' });
  const order = await h.acceptedOrder(ann, ben);
  await h.set(order.id, { agentKeyId: agent.id });
  // Never read: there is nobody it could mix up
  await agents.sendMessage(agent, order.id, 'Hello');
  await h.get(ChatService).saveMessage(order.id, ben.id, 'What is the door code?');
  await agents.getGig(agent, order.id);
  await agents.sendMessage(agent, order.id, 'I will ask');

  await h.orders.cancelOrder(order.id, ben.id);
  await h.orders.acceptOrder(order.id, cat.id);
  await expect(agents.sendMessage(agent, order.id, 'It is 4711')).rejects.toThrow('Someone else is the helper now');
  // The list names nobody either, so it is not enough
  await agents.listGigs(agent);
  await expect(agents.sendMessage(agent, order.id, 'It is 4711')).rejects.toMatchObject({ status: 409 });
  expect((await kept(order.id)).map((m) => m.message).join()).not.toContain('4711');

  await agents.getGig(agent, order.id);
  const { messages } = await agents.sendMessage(agent, order.id, 'Hi, thanks for taking over');
  expect(messages.at(-1)!.text).toContain('thanks for taking over');
});

it('with Redis down an agent can still read and write', async () => {
  const [ann, ben] = await people();
  const agents = h.get(AgentsService);
  const { agent } = await agents.createKey(ann, { name: 'Robo' });
  const order = await h.acceptedOrder(ann, ben);
  await h.set(order.id, { agentKeyId: agent.id });
  const down = jest.spyOn((agents as any).redisService, 'getClient').mockImplementation(() => {
    throw new Error('Redis is down');
  });
  try {
    await agents.getGig(agent, order.id);
    expect((await agents.sendMessage(agent, order.id, 'Hello')).messages).toHaveLength(1);
  } finally {
    down.mockRestore();
  }
});

describe('Who reads what was written before', () => {
  const say = (id: string, from: { id: string }, text: string) =>
    h.get(ChatService).saveMessage(id, from.id, text, randomUUID());
  const read = async (id: string, as: { id: string }) =>
    (await h.get(ChatService).getMessages(id, as.id)).map((m) => m.message);

  it('a helper who dropped out and came back still has the door code', async () => {
    const [ann, ben, cat] = await people();
    const { id } = await h.acceptedOrder(ann, ben);
    const code = await say(id, ann, 'Flat 4B, the code is 1234');
    await say(id, ben, 'Thanks');
    await h.orders.cancelOrder(id, ben.id);
    await expect(read(id, ben)).rejects.toThrow('involved in');

    await h.orders.acceptOrder(id, ben.id);
    await say(id, ben, 'Me again');
    expect(await read(id, ben)).toEqual(['Flat 4B, the code is 1234', 'Thanks', 'Me again']);
    expect(await read(id, ann)).toEqual(await read(id, ben));
    // Sent again by Ann's phone, as the answer got lost
    expect(await h.get(ChatService).getReaders(code)).toEqual([ann.id, ben.id]);

    // Whoever comes next reads none of it
    await h.orders.cancelOrder(id, ben.id);
    await h.orders.acceptOrder(id, cat.id);
    expect(await read(id, cat)).toEqual([]);
    expect(await h.get(ChatService).getReaders(code)).toEqual([ann.id]);
    await say(id, ann, 'Hello Cat, the code is 99');

    // and somebody else was here in between: Ben does not get what was for Cat
    await h.orders.cancelOrder(id, cat.id);
    await h.orders.acceptOrder(id, ben.id);
    expect(await read(id, ben)).toEqual([]);
  });

  it('a helper who drops out while the chat is being read gets nothing meant for the next', async () => {
    const [ann, ben, cat] = await people();
    const { id } = await h.acceptedOrder(ann, cat);
    await h.orders.cancelOrder(id, cat.id);
    await h.orders.acceptOrder(id, ben.id);
    await say(id, ann, 'Hi Ben');
    const gigs = (h.get(ChatService) as any).ordersRepository;
    const find = gigs.findOne.bind(gigs);
    const looked = jest.spyOn(gigs, 'findOne').mockImplementationOnce(async (how) => {
      const order = await find(how);
      await h.orders.cancelOrder(id, ben.id);
      await h.orders.acceptOrder(id, cat.id);
      await say(id, ann, 'Cat, the code is 1234');
      return order;
    });
    try {
      expect(await read(id, ben)).toEqual([]);
    } finally {
      looked.mockRestore();
    }
    expect(await read(id, cat)).toEqual(['Cat, the code is 1234']);
  });

  it('a gig from before drop-outs were written down: nobody reads what may have been for someone else', async () => {
    const [ann, ben, cat] = await people();
    const { id } = await h.acceptedOrder(ann, ben);
    await say(id, ann, 'Flat 4B, the code is 1234');
    await h.orders.cancelOrder(id, ben.id);
    await h.set(id, { createdAt: new Date('2026-12-20T10:00:00Z'), pastHelperIds: [] });
    await h.orders.acceptOrder(id, cat.id);
    await h.orders.cancelOrder(id, cat.id);
    await h.orders.acceptOrder(id, cat.id);
    expect(await read(id, cat)).toEqual([]);
  });

  it('who settles a dispute reads it too, and the team when one reports the other', async () => {
    const [ann, ben] = await people();
    const { id } = await h.acceptedOrder(ann, ben);
    await say(id, ben, 'Give me 50 more or I leave');
    await h.orders.cancelOrder(id, ben.id);
    await h.orders.acceptOrder(id, ben.id);
    h.mails.length = 0;
    const report = { orderId: id, reportedUserId: ben.id, reason: 'HARASSMENT' };
    expect((await h.http('POST', '/reports', { as: ann, body: report })).status).toBe(201);
    const reported = () => h.mails.some((m) => m.text.includes('Give me 50 more or I leave'));
    for (let i = 0; i < 40 && !reported(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(reported()).toBe(true);

    await h.orders.markDone(id, ben.id);
    await h.orders.disputeOrder(id, ann.id);
    await h.set(id, { disputedAt: new Date(Date.now() - 25 * 3_600_000) });
    const judge = jest.spyOn(h.orders.disputeJudge, 'judge');
    await h.orders.settleDisputes();
    const mine = judge.mock.calls.map(([c]) => c.messages.map((m) => m.text)).find((texts) => texts.length);
    judge.mockRestore();
    expect(mine).toEqual(['Give me 50 more or I leave']);
  });
});
