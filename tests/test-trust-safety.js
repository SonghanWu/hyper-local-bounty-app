/**
 * Trust & safety tests (App Store guidelines 1.2 and 5.1.1(v))
 *
 * 1. Objectionable order titles / descriptions are rejected; normal ones pass
 * 2. Objectionable chat messages are rejected
 * 3. Reporting a user / order works and validates input
 * 4. Blocking hides the blocker's and blocked user's orders from each other,
 *    prevents accepting, and prevents chatting; unblocking restores it
 * 5. Account deletion is refused with open orders, then wipes personal data,
 *    revokes the token and frees the email for re-registration
 */

const axios = require('axios');
const { io } = require('socket.io-client');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const ts = Date.now();
let failures = 0;

function check(cond, msg) {
  if (cond) {
    console.log(`✅ ${msg}`);
  } else {
    console.log(`❌ ${msg}`);
    failures++;
  }
}

async function makeUser(name, offset) {
  const user = {
    email: `${name}_safety_${ts + offset}@test.com`,
    password: 'Password123',
    name: `${name} Safety`,
    phone: `+1${(ts + offset).toString().slice(-10)}`,
  };
  await axios.post(`${BASE_URL}/auth/register`, user);
  const res = await axios.post(`${BASE_URL}/auth/login`, {
    identifier: user.email,
    password: user.password,
  });
  return { token: res.data.token, id: res.data.user.id, email: user.email, password: user.password };
}

const auth = (u) => ({ headers: { Authorization: `Bearer ${u.token}` } });
const LAT = 40.8075;
const LNG = -73.9626;
const post = (u, title, extra = {}) =>
  axios.post(
    `${BASE_URL}/orders`,
    { title, rewardAmount: 5, latitude: LAT, longitude: LNG, ...extra },
    auth(u),
  );
const nearbyIds = async (u) =>
  (
    await axios.get(`${BASE_URL}/orders/nearby`, {
      ...auth(u),
      params: { latitude: LAT, longitude: LNG, radius: 2000 },
    })
  ).data.orders.map((o) => o.id);
const status = async (p) => {
  try {
    const r = await p;
    return r.status;
  } catch (e) {
    return e.response?.status ?? -1;
  }
};

function sendChat(u, orderId, message) {
  return new Promise((resolve) => {
    const socket = io(`${BASE_URL}/chat`, { auth: { token: u.token }, transports: ['websocket'] });
    socket.on('connect', () => {
      socket.emit('join_chat', { orderId }, () => {
        socket.emit('send_message', { orderId, message }, (ack) => {
          socket.disconnect();
          resolve(ack);
        });
      });
    });
    socket.on('connect_error', () => resolve({ error: 'connect_error' }));
    setTimeout(() => {
      socket.disconnect();
      resolve({ error: 'timeout' });
    }, 5000);
  });
}

async function run() {
  console.log('🧪 Trust & safety tests\n');
  const alice = await makeUser('alice', 0);
  const bob = await makeUser('bob', 1);

  // 1. Order content filter
  check((await status(post(alice, 'Selling cocaine cheap'))) === 400, 'Order title with drug term is rejected');
  check(
    (await status(post(alice, 'Help me move', { description: '需要人帮忙代考' }))) === 400,
    'Chinese description with blocked term is rejected',
  );
  check(
    (await status(post(alice, 'Find my stolen bike and kill time with me'))) === 201,
    'Normal request with "stolen"/"kill time" is allowed',
  );
  check((await status(post(alice, 'Explain the scientific method'))) === 201, '"method" is not matched as "meth"');

  // 2. Chat filter
  const chatOrder = (await post(alice, 'Grab my package')).data.order;
  await axios.post(`${BASE_URL}/orders/${chatOrder.id}/accept`, {}, auth(bob));
  const okAck = await sendChat(bob, chatOrder.id, 'On my way!');
  check(okAck?.success === true, 'Normal chat message is delivered');
  const badAck = await sendChat(bob, chatOrder.id, 'want some fentanyl?');
  check(!!badAck?.error && !badAck.success, 'Chat message with blocked term is rejected');

  // 3. Reports
  check(
    (await status(
      axios.post(`${BASE_URL}/reports`, { reportedUserId: bob.id, orderId: chatOrder.id, reason: 'HARASSMENT', details: 'rude' }, auth(alice)),
    )) === 201,
    'Reporting a user + order succeeds',
  );
  check(
    (await status(axios.post(`${BASE_URL}/reports`, { reason: 'SPAM' }, auth(alice)))) === 400,
    'Report without a target is rejected',
  );
  check(
    (await status(axios.post(`${BASE_URL}/reports`, { reportedUserId: bob.id, reason: 'NOT_A_REASON' }, auth(alice)))) === 400,
    'Report with an unknown reason is rejected',
  );

  // 4. Blocking
  const visible = (await post(alice, 'Water my plants')).data.order;
  check((await nearbyIds(bob)).includes(visible.id), 'Before blocking, Bob sees Alice\'s order');
  check((await status(axios.post(`${BASE_URL}/users/${bob.id}/block`, {}, auth(alice)))) === 200, 'Alice blocks Bob');
  check((await status(axios.post(`${BASE_URL}/users/${bob.id}/block`, {}, auth(alice)))) === 200, 'Blocking twice is idempotent');
  check(!(await nearbyIds(bob)).includes(visible.id), 'After Alice blocks Bob, Bob no longer sees her orders');
  check(
    (await status(axios.post(`${BASE_URL}/orders/${visible.id}/accept`, {}, auth(bob)))) === 400,
    'Bob cannot accept Alice\'s order while blocked',
  );
  const blockedAck = await sendChat(bob, chatOrder.id, 'hello?');
  check(!!blockedAck?.error, 'Bob cannot message Alice while blocked');
  const blocks = (await axios.get(`${BASE_URL}/users/me/blocks`, auth(alice))).data.blocks;
  check(blocks.length === 1 && blocks[0].id === bob.id, 'Alice\'s block list shows Bob');
  check((await status(axios.post(`${BASE_URL}/users/${alice.id}/block`, {}, auth(alice)))) === 400, 'Cannot block yourself');
  await axios.delete(`${BASE_URL}/users/${bob.id}/block`, auth(alice));
  check((await nearbyIds(bob)).includes(visible.id), 'After unblocking, Bob sees her orders again');

  // 5. Account deletion
  check(
    (await status(axios.delete(`${BASE_URL}/users/me`, auth(bob)))) === 400,
    'Bob cannot delete his account while he has an accepted order',
  );
  await axios.post(`${BASE_URL}/orders/${chatOrder.id}/cancel`, {}, auth(bob)); // helper withdraws
  check((await status(axios.delete(`${BASE_URL}/users/me`, auth(bob)))) === 200, 'After withdrawing, Bob deletes his account');
  check((await status(axios.get(`${BASE_URL}/users/me`, auth(bob)))) === 401, 'Bob\'s old token no longer works');
  check(
    (await status(axios.post(`${BASE_URL}/auth/login`, { identifier: bob.email, password: bob.password }))) === 401,
    'Bob can no longer log in',
  );
  check(
    (await status(axios.post(`${BASE_URL}/auth/register`, { email: bob.email, password: 'Password123', name: 'Bob Again', phone: `+1${(ts + 9).toString().slice(-10)}` }))) === 201,
    'Bob\'s email can be used to register again',
  );

  console.log(failures === 0 ? '\n🎉 All trust & safety tests passed' : `\n💥 ${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((e) => {
  console.error('Test crashed:', e.response?.data || e.message);
  process.exit(1);
});
