/**
 * The people in a demo of the agent API: an owner who approves whatever their
 * AI agent drafts, and a helper who does the work. The agent is up to you.
 *
 *   node tests/demo-agent-people.js "Open until 10pm. Four people in line."
 *
 * Needs a local server with AGENT_API=on and Stripe's stand-in (docs/agents.md).
 * It prints how to connect an agent, then waits for it.
 */
const axios = require('axios');
const { io } = require('socket.io-client');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
if (!['localhost', '127.0.0.1'].includes(new URL(BASE_URL).hostname)) {
  throw new Error('Only for a local server: it would post and pay for real gigs.');
}
const ANSWER = process.argv[2] ?? 'I am here. It is open until 10pm, and four people are in line.';
const PAUSE_MS = Number(process.env.PAUSE_SECONDS ?? 3) * 1000;
const pause = () => new Promise((r) => setTimeout(r, PAUSE_MS));
const say = (who, what) => console.log(`${new Date().toTimeString().slice(0, 8)}  ${who.padEnd(7)} ${what}`);

async function register(name) {
  const { data } = await axios.post(`${BASE_URL}/auth/register`, {
    email: `${name.toLowerCase()}_${Date.now()}@test.com`,
    password: 'Password123',
    name,
  });
  return {
    id: data.user.id,
    token: data.token,
    api: axios.create({ baseURL: BASE_URL, headers: { Authorization: `Bearer ${data.token}` } }),
  };
}

const webhook = (type, object) => axios.post(`${BASE_URL}/payments/webhook`, { type, data: { object } });

function writeInChat({ token }, orderId, message) {
  const socket = io(`${BASE_URL}/chat`, { auth: { token }, transports: ['websocket'] });
  return new Promise((resolve, reject) => {
    socket.on('connect_error', reject);
    socket.on('connect', () =>
      socket.emit('send_message', { orderId, message }, (answer) => {
        socket.disconnect();
        if (answer.error) reject(new Error(answer.error));
        else resolve();
      }),
    );
  });
}

async function run() {
  const [owner, helper] = [await register('Olivia'), await register('Hugo')];
  const { url } = (await helper.api.post('/payments/connect/onboard')).data;
  await webhook('account.updated', { id: url.split('/').pop(), payouts_enabled: true });
  const { data } = await owner.api.post('/agent-keys', { name: 'Demo agent', maxRewardUsd: 20 });
  console.log('Connect an agent, for example Claude Code:\n');
  console.log(`  claude mcp add --transport http pingig ${BASE_URL}/mcp --header "Authorization: Bearer ${data.key}"\n`);

  let order;
  while (!order) {
    await pause();
    const mine = (await owner.api.get('/orders/my-orders')).data.orders;
    order = mine.find((o) => o.postedByAgent && o.paymentStatus === 'REQUIRES_PAYMENT' && o.status === 'PENDING');
  }
  say('Agent', `drafted "${order.title}" for $${order.rewardAmount}`);
  say('Agent', order.description);
  await pause();
  const sheet = (await owner.api.post(`/payments/orders/${order.id}/payment-sheet`)).data;
  await webhook('payment_intent.succeeded', {
    id: sheet.paymentIntentClientSecret.replace(/_secret_fake$/, ''),
    latest_charge: `ch_fake_${order.id}`,
    metadata: { orderId: order.id },
  });
  say('Owner', 'read it and paid, so people nearby can see it');
  await pause();
  await helper.api.post(`/orders/${order.id}/accept`);
  say('Helper', 'accepted');
  await pause();
  await writeInChat(helper, order.id, ANSWER);
  say('Helper', ANSWER);
  await helper.api.post(`/orders/${order.id}/mark-done`);
  say('Helper', 'marked it as done');
  await pause();
  await owner.api.post(`/orders/${order.id}/complete`);
  say('Owner', 'confirmed, and the helper was paid');
}

run().catch((error) => {
  console.error(error.response?.data ?? error.message);
  process.exit(1);
});
