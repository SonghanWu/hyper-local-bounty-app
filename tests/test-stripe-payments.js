/**
 * Stripe (real-money) order flow, against the in-memory fake gateway.
 *
 * Start the server with:
 *   PAYMENTS_MODE=stripe STRIPE_FAKE=true TEST_AUTO_VERIFY_DOMAIN=test.com
 * In fake mode the webhook endpoint accepts unsigned JSON events, so the test
 * plays Stripe's part by posting payment_intent.succeeded / account.updated.
 */
const axios = require('axios');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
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

async function register(name) {
  const r = await axios.post(`${BASE_URL}/auth/register`, {
    email: `${name.toLowerCase()}_${ts}@test.com`,
    password: 'Password123',
    name,
  });
  return { id: r.data.user.id, auth: { headers: { Authorization: `Bearer ${r.data.token}` } } };
}

const webhook = (event) => axios.post(`${BASE_URL}/payments/webhook`, event);

async function paySheet(order, who) {
  const r = await axios.post(`${BASE_URL}/payments/orders/${order}/payment-sheet`, {}, who.auth);
  return r.data;
}

async function payOrder(orderId, requester) {
  const sheet = await paySheet(orderId, requester);
  const piId = sheet.paymentIntentClientSecret.replace(/_secret_fake$/, '');
  await webhook({
    type: 'payment_intent.succeeded',
    data: { object: { id: piId, latest_charge: `ch_fake_${piId}`, metadata: { orderId } } },
  });
  return piId;
}

async function nearbyIds(who) {
  const r = await axios.get(`${BASE_URL}/orders/nearby`, {
    ...who.auth,
    params: { latitude: LAT, longitude: LNG, radius: 2000 },
  });
  return (r.data.orders || r.data).map((o) => o.id);
}

async function run() {
  console.log('🧪 Stripe payment tests (fake gateway)\n');

  const config = (await axios.get(`${BASE_URL}/payments/config`)).data;
  if (!config.enabled) {
    console.log('⏭️  Server is not running with PAYMENTS_MODE=stripe STRIPE_FAKE=true; nothing to test.');
    return;
  }
  check(
    config.minRewardUsd === 10 && config.maxRewardUsd === 200 && config.minPayoutUsd === 25 && config.platformFeePercentage === 15,
    'Config exposes $10 minimum, $200 maximum, $25 payout threshold and 15% fee',
  );

  const alice = await register('Alice');
  const bob = await register('Bob');

  const tooSmall = await res(axios.post(`${BASE_URL}/orders`, { title: 'Tiny', rewardAmount: 5, latitude: LAT, longitude: LNG }, alice.auth));
  check(tooSmall.status === 400, 'Rewards under $10 are rejected');
  const tooBig = await res(axios.post(`${BASE_URL}/orders`, { title: 'Huge', rewardAmount: 250, latitude: LAT, longitude: LNG }, alice.auth));
  check(tooBig.status === 400, 'Rewards over $200 are rejected');

  const created = await axios.post(`${BASE_URL}/orders`, { title: `Carry boxes ${ts}`, rewardAmount: 20, latitude: LAT, longitude: LNG }, alice.auth);
  const orderId = created.data.order.id;
  check(created.data.order.paymentStatus === 'REQUIRES_PAYMENT', 'New order waits for payment');
  check(!(await nearbyIds(bob)).includes(orderId), 'Unpaid order is hidden from helpers');

  const early = await res(axios.post(`${BASE_URL}/orders/${orderId}/accept`, {}, bob.auth));
  check(early.status === 400, 'Unpaid order cannot be accepted');

  const sheet = await paySheet(orderId, alice);
  check(/_secret_/.test(sheet.paymentIntentClientSecret) && !!sheet.customerId && !!sheet.customerEphemeralKeySecret, 'PaymentSheet params are returned');
  const sheet2 = await paySheet(orderId, alice);
  check(sheet2.paymentIntentClientSecret === sheet.paymentIntentClientSecret, 'Payment sheet reuses the same PaymentIntent');
  const notMine = await res(axios.post(`${BASE_URL}/payments/orders/${orderId}/payment-sheet`, {}, bob.auth));
  check(notMine.status === 404, "Someone else can't get the payment sheet");

  await payOrder(orderId, alice);
  let order = (await axios.get(`${BASE_URL}/orders/${orderId}`, alice.auth)).data.order;
  check(order.paymentStatus === 'PAID', 'payment_intent.succeeded marks the order PAID');
  check((await nearbyIds(bob)).includes(orderId), 'Paid order shows up nearby');

  const changeReward = await res(axios.put(`${BASE_URL}/orders/${orderId}`, { rewardAmount: 30 }, alice.auth));
  check(changeReward.status === 400, "A paid order's reward can't be changed");
  const rename = await res(axios.put(`${BASE_URL}/orders/${orderId}`, { title: `Carry 3 boxes ${ts}` }, alice.auth));
  check(rename.status === 200, 'A paid order can still be renamed');

  const noPayouts = await res(axios.post(`${BASE_URL}/orders/${orderId}/accept`, {}, bob.auth));
  check(noPayouts.status === 403 && noPayouts.data.error === 'PAYOUTS_NOT_SET_UP', 'Helper needs payouts set up to accept');

  const onboard = await axios.post(`${BASE_URL}/payments/connect/onboard`, {}, bob.auth);
  const acct = onboard.data.url.split('/').pop();
  check(/^acct_fake_/.test(acct), 'Onboarding returns a Stripe link');
  let status = (await axios.get(`${BASE_URL}/payments/connect/status`, bob.auth)).data;
  check(status.connected === true && status.payoutsEnabled === false, 'Status shows connected but not ready');
  await webhook({ type: 'account.updated', data: { object: { id: acct, payouts_enabled: true } } });

  const accepted = await res(axios.post(`${BASE_URL}/orders/${orderId}/accept`, {}, bob.auth));
  check(accepted.status === 201 || accepted.status === 200, 'Helper with payouts can accept');

  const done = await res(axios.post(`${BASE_URL}/orders/${orderId}/complete`, {}, alice.auth));
  check(done.status === 201 || done.status === 200, 'Requester completes the order');
  order = (await axios.get(`${BASE_URL}/orders/${orderId}`, alice.auth)).data.order;
  check(order.status === 'COMPLETED' && order.paymentStatus === 'PAID_OUT', 'Completed order is PAID_OUT');
  check(/^tr_fake_/.test(order.stripeTransferId || ''), 'A transfer to the helper was created');

  // Cancel before paying: nothing to refund
  const o2 = (await axios.post(`${BASE_URL}/orders`, { title: `Walk dog ${ts}`, rewardAmount: 10, latitude: LAT, longitude: LNG }, alice.auth)).data.order;
  await paySheet(o2.id, alice);
  await axios.post(`${BASE_URL}/orders/${o2.id}/cancel`, {}, alice.auth);
  order = (await axios.get(`${BASE_URL}/orders/${o2.id}`, alice.auth)).data.order;
  check(order.status === 'CANCELLED' && order.paymentStatus === 'CANCELLED', 'Cancelling an unpaid order voids the payment');

  // A payment that lands after cancelling gets refunded automatically
  const piLate = sheetId(await paySheet(o2.id, alice).catch(() => null));
  check(piLate === null, 'No new payment sheet for a cancelled order');
  await webhook({ type: 'payment_intent.succeeded', data: { object: { id: order.paymentIntentId, latest_charge: 'ch_late', metadata: { orderId: o2.id } } } });
  order = (await axios.get(`${BASE_URL}/orders/${o2.id}`, alice.auth)).data.order;
  check(order.paymentStatus === 'REFUNDED' && !!order.stripeRefundId, 'A late payment on a cancelled order is refunded');

  const reopen = await res(axios.put(`${BASE_URL}/orders/${o2.id}`, { title: 'Reopen' }, alice.auth));
  check(reopen.status === 400, 'A cancelled paid order cannot be reopened');

  // Cancel after paying (and after a helper accepted): full refund
  const o3 = (await axios.post(`${BASE_URL}/orders`, { title: `Groceries ${ts}`, rewardAmount: 15, latitude: LAT, longitude: LNG }, alice.auth)).data.order;
  await payOrder(o3.id, alice);
  await axios.post(`${BASE_URL}/orders/${o3.id}/accept`, {}, bob.auth);
  await axios.post(`${BASE_URL}/orders/${o3.id}/cancel`, {}, alice.auth);
  await axios.post(`${BASE_URL}/orders/${o3.id}/cancel-request/approve`, {}, bob.auth);
  order = (await axios.get(`${BASE_URL}/orders/${o3.id}`, alice.auth)).data.order;
  check(order.status === 'CANCELLED' && order.paymentStatus === 'REFUNDED' && !!order.stripeRefundId, 'Cancelling an accepted order with consent refunds it');

  // Replaying the webhook does nothing harmful
  await webhook({ type: 'payment_intent.succeeded', data: { object: { id: order.paymentIntentId, metadata: { orderId: o3.id } } } });
  order = (await axios.get(`${BASE_URL}/orders/${o3.id}`, alice.auth)).data.order;
  check(order.paymentStatus === 'REFUNDED', 'Replayed webhook leaves a refunded order alone');

  console.log(failures === 0 ? '\n🎉 All Stripe payment tests passed' : `\n❌ ${failures} check(s) failed`);
}

function sheetId(sheet) {
  return sheet?.paymentIntentClientSecret ?? null;
}

run()
  .then(() => process.exit(failures === 0 ? 0 : 1))
  .catch((e) => {
    console.error('Test crashed:', e.response?.data || e.message);
    process.exit(1);
  });
