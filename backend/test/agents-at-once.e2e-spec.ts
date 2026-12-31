import { randomUUID } from 'crypto';
import { AgentsService } from '../src/agents/agents.service';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/** What an agent is told when its own call crosses something else. */
let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

async function drafted() {
  const owner: User = await h.user('Owner');
  const key: string = (await h.http('POST', '/agent-keys', { as: owner, body: { name: 'Claude' } })).body.key;
  const r = await h.http('POST', '/agent/gigs', {
    token: key,
    body: {
      title: 'Is the bakery open?',
      description: 'Go to 2920 Broadway, look at the door and write me the opening hours on the sign.',
      rewardAmount: 15,
      latitude: 40.8075,
      longitude: -73.9626,
    },
  });
  expect(r.status).toBe(201);
  return { owner, key, id: r.body.gig.id as string };
}

it('the owner cancels a draft while the agent withdraws it: both are told it is cancelled', async () => {
  const { owner, key, id } = await drafted();
  const agents = h.get(AgentsService) as any;
  const real = agents.findOwn.bind(agents);
  // The owner's cancel lands right after the agent's call has read the gig
  const spy = jest.spyOn(agents, 'findOwn').mockImplementationOnce(async (...args: unknown[]) => {
    const before = await real(...args);
    expect((await h.http('POST', `/orders/${id}/cancel`, { as: owner })).status).toBeLessThan(300);
    return before;
  });
  const r = await h.http('DELETE', `/agent/gigs/${id}`, { token: key });
  spy.mockRestore();
  expect({ status: r.status, state: r.body.gig?.state, message: r.body.message }).toMatchObject({ status: 200, state: 'cancelled' });
});

it('a message sent again with a request_id in capitals is known as sent', async () => {
  const { owner, key, id } = await drafted();
  expect((await h.http('POST', `/payments/orders/${id}/payment-sheet`, { as: owner })).status).toBe(200);
  const pi = (await h.order(id)).paymentIntentId;
  await h.webhook('payment_intent.succeeded', { id: pi, latest_charge: `ch_${id}`, metadata: { orderId: id } });
  await h.orders.acceptOrder(id, (await h.user('Helper')).id);
  // As Apple's platforms write them
  const requestId = randomUUID().toUpperCase();
  const write = (requestId?: string | null) =>
    h.http('POST', `/agent/gigs/${id}/messages`, { token: key, body: { message: 'Are you there?', id: requestId } });
  await write();
  // As good as none
  expect((await write(null)).status).toBe(200);
  expect((await write(requestId)).status).toBe(200);
  const again = await write(requestId);
  expect({ status: again.status, message: again.body.message }).toMatchObject({ status: 200 });
});
