/**
 * App Review demo accounts: free demo orders that only demo accounts see.
 *
 * Start the server with:
 *   PAYMENTS_MODE=stripe STRIPE_FAKE=true TEST_AUTO_VERIFY_DOMAIN=test.com \
 *   REVIEW_DEMO_EMAILS=demo_a_<anything>@test.com,...   (see DEMO_PREFIX below)
 * The test registers its own demo accounts, so REVIEW_DEMO_EMAILS must list
 * them; it prints the value to use and skips when the server doesn't match.
 */
const axios = require('axios');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const DEMO_A = process.env.DEMO_A || 'demo_a@test.com';
const DEMO_B = process.env.DEMO_B || 'demo_b@test.com';
const ts = Date.now();
let failures = 0;
const check = (cond, msg) => {
  console.log(`${cond ? '✅' : '❌'} ${msg}`);
  if (!cond) failures++;
};
const res = async (p) => {
  try {
    return await p;
  } catch (e) {
    return e.response ?? { status: -1, data: {} };
  }
};
const LAT = 40.8075;
const LNG = -73.9626;

async function login(email, name) {
  const body = { email, password: 'Password123', name };
  let r = await res(axios.post(`${BASE_URL}/auth/register`, body));
  if (r.status >= 400) r = await axios.post(`${BASE_URL}/auth/login`, body);
  return { id: r.data.user.id, auth: { headers: { Authorization: `Bearer ${r.data.token}` } } };
}

async function nearbyIds(who) {
  const r = await axios.get(`${BASE_URL}/orders/nearby`, {
    ...who.auth,
    params: { latitude: LAT, longitude: LNG, radius: 2000 },
  });
  return (r.data.orders || r.data).map((o) => o.id);
}

const post = (who, title, rewardAmount = 15) =>
  axios.post(`${BASE_URL}/orders`, { title, rewardAmount, latitude: LAT, longitude: LNG }, who.auth);

async function run() {
  console.log('🧪 App Review demo account tests\n');
  const config = (await axios.get(`${BASE_URL}/payments/config`)).data;
  if (!config.enabled) {
    console.log('⏭️  Server is not in Stripe mode; nothing to test.');
    return;
  }
  console.log(`(server must run with REVIEW_DEMO_EMAILS=${DEMO_A},${DEMO_B})\n`);

  const demoA = await login(DEMO_A, 'Demo Requester');
  const demoB = await login(DEMO_B, 'Demo Helper');
  const real = await login(`real_${ts}@test.com`, 'Real User');
  const real2 = await login(`real2_${ts}@test.com`, 'Real Helper');

  const demoOrder = (await post(demoA, `Demo task ${ts}`)).data.order;
  if (!demoOrder?.isDemo) {
    console.log('⏭️  Demo accounts are not configured on this server; skipping.');
    return;
  }
  check(demoOrder.paymentStatus === 'NOT_REQUIRED', 'A demo account posts without paying');

  const realOrder = (await post(real, `Real task ${ts}`)).data.order;
  check(realOrder.paymentStatus === 'REQUIRES_PAYMENT' && !realOrder.isDemo, 'A real account still has to pay');

  const tooBig = await res(post(demoA, 'Too big', 500));
  check(tooBig.status === 400, 'Demo orders keep the normal reward limits');

  check((await nearbyIds(demoB)).includes(demoOrder.id), 'Another demo account sees the demo order');
  check(!(await nearbyIds(real2)).includes(demoOrder.id), 'Real users never see demo orders');
  const peek = await res(axios.get(`${BASE_URL}/orders/${demoOrder.id}`, real2.auth));
  check(peek.status === 404, 'Real users cannot open a demo order by id');

  const steal = await res(axios.post(`${BASE_URL}/orders/${demoOrder.id}/accept`, {}, real2.auth));
  check(steal.status === 400, 'Real users cannot accept a demo order');

  // A real paid order, made visible through the fake webhook
  const sheet = (await axios.post(`${BASE_URL}/payments/orders/${realOrder.id}/payment-sheet`, {}, real.auth)).data;
  const piId = sheet.paymentIntentClientSecret.replace(/_secret_fake$/, '');
  await axios.post(`${BASE_URL}/payments/webhook`, {
    type: 'payment_intent.succeeded',
    data: { object: { id: piId, latest_charge: `ch_fake_${piId}`, metadata: { orderId: realOrder.id } } },
  });
  check(!(await nearbyIds(demoB)).includes(realOrder.id), 'Demo accounts never see real orders');
  const takeReal = await res(axios.post(`${BASE_URL}/orders/${realOrder.id}/accept`, {}, demoB.auth));
  check(takeReal.status === 400, 'Demo accounts cannot accept real orders');

  const acc = await res(axios.post(`${BASE_URL}/orders/${demoOrder.id}/accept`, {}, demoB.auth));
  check(acc.status < 300, 'A demo helper accepts without setting up payouts');

  const done = await res(axios.post(`${BASE_URL}/orders/${demoOrder.id}/complete`, {}, demoA.auth));
  check(done.status < 300, 'The demo requester completes the order');
  const after = (await axios.get(`${BASE_URL}/orders/${demoOrder.id}`, demoA.auth)).data.order;
  check(after.status === 'COMPLETED' && after.paymentStatus === 'PAID_OUT' && !after.stripeTransferId && !after.paymentIntentId,
    'Completing a demo order moves no money (shown as paid out in the demo wallets only)');

  const o2 = (await post(demoA, `Demo cancel ${ts}`)).data.order;
  const cancel = await res(axios.post(`${BASE_URL}/orders/${o2.id}/cancel`, {}, demoA.auth));
  check(cancel.status < 300, 'A demo order can be cancelled');
  const reward = await res(axios.put(`${BASE_URL}/orders/${o2.id}`, { rewardAmount: 30 }, demoA.auth));
  check(reward.status === 400, 'A cancelled demo order cannot be reopened with a new reward');

  console.log(failures ? `\n❌ ${failures} demo test(s) failed` : '\n🎉 All demo account tests passed');
  process.exit(failures ? 1 : 0);
}

run().catch((e) => {
  console.error('💥', e.response?.status, e.response?.data || e.message);
  process.exit(1);
});
