/**
 * Payment escrow tests
 *
 * 1. Posting an order holds the reward immediately
 * 2. Cannot post more rewards than the balance (no over-commit)
 * 3. Concurrent "complete" requests pay the helper exactly once
 * 4. Requester cancel refunds the held reward
 * 5. Reactivating a cancelled order holds the reward again
 * 6. Raising / lowering the reward adjusts the hold
 * 7. Helper withdrawing keeps the reward held
 * 8. Fees are rounded to whole cents
 */

const axios = require('axios');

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
    email: `${name}_escrow_${ts + offset}@test.com`,
    password: 'Password123',
    name: `${name} Escrow`,
    phone: `+1${(ts + offset).toString().slice(-10)}`,
  };
  await axios.post(`${BASE_URL}/auth/register`, user);
  const res = await axios.post(`${BASE_URL}/auth/login`, {
    identifier: user.email,
    password: user.password,
  });
  return { token: res.data.token, id: res.data.user.id };
}

const auth = (u) => ({ headers: { Authorization: `Bearer ${u.token}` } });
const balance = async (u) => (await axios.get(`${BASE_URL}/wallet/balance`, auth(u))).data.balance;
const post = async (u, reward) =>
  (await axios.post(
    `${BASE_URL}/orders`,
    { title: `Escrow ${reward}`, rewardAmount: reward, latitude: 40.8075, longitude: -73.9626 },
    auth(u),
  )).data.order;
const accept = (u, id) => axios.post(`${BASE_URL}/orders/${id}/accept`, {}, auth(u));
const complete = (u, id) => axios.post(`${BASE_URL}/orders/${id}/complete`, {}, auth(u));
const cancel = (u, id) => axios.post(`${BASE_URL}/orders/${id}/cancel`, {}, auth(u));
const update = (u, id, body) => axios.put(`${BASE_URL}/orders/${id}`, body, auth(u));

async function run() {
  console.log('🧪 Payment escrow tests\n');
  const alice = await makeUser('alice', 0);
  const bob = await makeUser('bob', 1);

  // 1. Hold on post
  const o1 = await post(alice, 30);
  check((await balance(alice)) === 70, 'Posting a $30 order holds $30 (Alice $100 -> $70)');

  // 2. No over-commit
  await post(alice, 40); // Alice now $30
  try {
    await post(alice, 40);
    check(false, 'Third order over the balance is rejected');
  } catch (e) {
    check(
      e.response?.status === 400 && /Insufficient balance/.test(e.response?.data?.message),
      'Third order over the balance is rejected',
    );
  }
  check((await balance(alice)) === 30, 'Rejected order did not touch the balance');

  // 3. Double complete pays once
  await accept(bob, o1.id);
  const results = await Promise.allSettled([complete(alice, o1.id), complete(alice, o1.id)]);
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  check(ok === 1, `Two concurrent completes: exactly one succeeds (got ${ok})`);
  check((await balance(bob)) === 127, 'Bob is paid once: $100 + $27 (10% fee)');
  check((await balance(alice)) === 30, 'Alice is not charged again on completion');

  // 4. Cancel refunds
  const o3 = await post(alice, 10); // Alice $20
  await cancel(alice, o3.id);
  check((await balance(alice)) === 30, 'Cancelling refunds the held $10');

  // 5. Reactivate holds again
  await update(alice, o3.id, { title: 'Back again' });
  check((await balance(alice)) === 20, 'Reactivating a cancelled order holds $10 again');

  // 6. Raise / lower reward
  await update(alice, o3.id, { rewardAmount: 15 });
  check((await balance(alice)) === 15, 'Raising reward to $15 holds $5 more');
  await update(alice, o3.id, { rewardAmount: 5 });
  check((await balance(alice)) === 25, 'Lowering reward to $5 refunds $10');
  try {
    await update(alice, o3.id, { rewardAmount: 1000 });
    check(false, 'Raising reward above balance is rejected');
  } catch (e) {
    check(e.response?.status === 400, 'Raising reward above balance is rejected');
  }
  check((await balance(alice)) === 25, 'Failed raise did not change the balance');

  // 7. Helper withdraw keeps escrow; later completion still pays
  await accept(bob, o3.id);
  await cancel(bob, o3.id);
  check((await balance(alice)) === 25, 'Helper withdrawing keeps the reward held');
  await accept(bob, o3.id);
  await complete(alice, o3.id);
  check((await balance(bob)) === 131.5, 'Completed after re-accept: Bob +$4.50');

  // 8. Cent rounding: 0.05 * 10% = 0.005 -> fee 0.01 (round half up), net 0.04
  const o4 = await post(alice, 0.05);
  await accept(bob, o4.id);
  await complete(alice, o4.id);
  check((await balance(bob)) === 131.54, 'Fee on $0.05 rounds to whole cents (net $0.04)');

  console.log(failures === 0 ? '\n✅ All escrow tests passed!' : `\n❌ ${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((e) => {
  console.error('❌ Test crashed:', e.response?.data || e.message);
  process.exit(1);
});
