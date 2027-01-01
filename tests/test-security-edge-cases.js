/**
 * Security, privacy, concurrency and input edge cases.
 *
 * Works against both payment modes. The Stripe-only checks run when the
 * server uses PAYMENTS_MODE=stripe STRIPE_FAKE=true; the rest always run.
 * Needs MAIL_DRIVER=log and TEST_AUTO_VERIFY_DOMAIN=test.com (like CI).
 */
const axios = require('axios');
const { createHash } = require('crypto');
const { execSync } = require('child_process');
const io = require('socket.io-client');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const DB = process.env.DB_NAME || 'bounty_db';
const ts = Date.now();
const LAT = 41.2033;
const LNG = -77.1945;
let failures = 0;
let seq = 0;

const check = (cond, msg, detail) => {
  console.log(`${cond ? '✅' : '❌'} ${msg}${!cond && detail !== undefined ? ` — got: ${JSON.stringify(detail).slice(0, 300)}` : ''}`);
  if (!cond) failures++;
};
const call = async (method, url, who, data, params) => {
  const r = await axios({
    method,
    url: `${BASE_URL}${url}`,
    data,
    params,
    headers: who ? { Authorization: `Bearer ${who.token}` } : {},
    validateStatus: () => true,
  });
  return { status: r.status, data: r.data };
};
const ok = (r) => r.status >= 200 && r.status < 300;

async function register(name, domain = 'test.com', extra = {}) {
  const email = `${name.toLowerCase()}_${ts}_${seq++}@${domain}`;
  const r = await call('post', '/auth/register', null, { email, password: 'Password123', name, ...extra });
  if (!ok(r)) throw new Error(`register failed: ${JSON.stringify(r.data)}`);
  return { id: r.data.user.id, token: r.data.token, email, code: r.data.devVerificationCode };
}
const webhook = (type, object) => call('post', '/payments/webhook', null, { type, data: { object } });

let stripe = false;
async function postOrder(who, reward = 10, extra = {}) {
  const r = await call('post', '/orders', who, {
    title: `Edge ${ts}`, rewardAmount: reward, latitude: LAT, longitude: LNG, ...extra,
  });
  if (!ok(r)) throw new Error(`post order failed: ${JSON.stringify(r.data)}`);
  return r.data.order;
}
/** Who pays and cancels three times within a day has to wait: these scripts do it all in one minute. */
const nextDay = () =>
  execSync(`docker exec bounty-postgres psql -U bounty_user -d ${DB} -c "UPDATE orders SET \\"paidCancelAt\\" = \\"paidCancelAt\\" - interval '1 day'"`);
async function pay(who, orderId) {
  const s = await call('post', `/payments/orders/${orderId}/payment-sheet`, who);
  const id = s.data.paymentIntentClientSecret.replace(/_secret_fake$/, '');
  const event = { id, latest_charge: `ch_${id}`, metadata: { orderId } };
  await webhook('payment_intent.succeeded', event);
  return event;
}
async function liveOrder(who, reward) {
  const o = await postOrder(who, reward);
  if (stripe) await pay(who, o.id);
  return o;
}
async function enablePayouts(who) {
  if (!stripe) return;
  const r = await call('post', '/payments/connect/onboard', who);
  const acct = r.data.url.split('/').pop();
  await webhook('account.updated', { id: acct, payouts_enabled: true });
}
const getOrder = async (who, id) => (await call('get', `/orders/${id}`, who)).data.order;

function connect(ns, who) {
  return new Promise((resolve, reject) => {
    const s = io(`${BASE_URL}${ns}`, { auth: { token: who.token }, transports: ['websocket'], forceNew: true, reconnection: false });
    s.on('connect', () => setTimeout(() => resolve(s), 100));
    s.on('connect_error', reject);
  });
}
const emit = (s, ev, data) => new Promise((resolve) => {
  const t = setTimeout(() => resolve({ timeout: true }), 1500);
  s.emit(ev, data, (r) => { clearTimeout(t); resolve(r); });
});
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const SECRET_FIELDS = [
  'password', 'email', 'phone', 'balance', 'lastLatitude', 'lastLongitude', 'expoPushToken',
  'stripeCustomerId', 'stripeAccountId', 'emailVerificationCodeHash',
];
const leaked = (obj) => {
  const found = new Set();
  const walk = (v) => {
    if (!v || typeof v !== 'object') return;
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_FIELDS.includes(k)) found.add(k);
      walk(x);
    }
  };
  walk(obj);
  return [...found];
};

async function privacy() {
  console.log('\n— Privacy and access control');
  const [a, b, c] = [await register('Ann'), await register('Ben'), await register('Cat')];
  await enablePayouts(b);
  const o = await liveOrder(a, 10);

  let r = await call('get', `/orders/${o.id}`, c);
  check(leaked(r.data).length === 0, 'GET /orders/:id does not expose private user fields', leaked(r.data));
  check(r.data.order?.requester?.name === 'Ann', 'GET /orders/:id still returns the requester name the app shows', r.data);
  r = await call('post', `/orders/${o.id}/accept`, b);
  check(ok(r) && leaked(r.data).length === 0, 'Accept response does not expose private user fields', ok(r) ? leaked(r.data) : r.data);
  r = await call('get', '/orders/my-orders', b);
  check(ok(r) && leaked(r.data).length === 0, 'GET /orders/my-orders does not expose private user fields', leaked(r.data));
  check(r.data.orders?.[0]?.helper?.id === b.id, 'my-orders still returns helper and requester ids', r.data.orders?.[0]?.helper);
  r = await call('post', `/orders/${o.id}/complete`, a);
  check(ok(r) && leaked(r.data).length === 0, 'Complete response does not expose private user fields', ok(r) ? leaked(r.data) : r.data);
  for (const who of [a, b]) {
    r = await call('get', '/wallet/transactions', who);
    check(ok(r) && leaked(r.data).length === 0, 'GET /wallet/transactions does not expose private user fields', leaked(r.data));
  }
  r = await call('patch', '/users/me', a, { name: 'Ann B' });
  const secrets = ['password', 'emailVerificationCodeHash', 'emailVerificationAttempts'].filter((k) => k in (r.data.user || {}));
  check(ok(r) && secrets.length === 0, 'PATCH /users/me does not return verification secrets', secrets);

  // Strangers cannot act on someone else's order
  const o2 = await liveOrder(a, 10);
  check((await call('put', `/orders/${o2.id}`, c, { title: 'mine' })).status >= 400, "A stranger can't edit an order");
  check((await call('post', `/orders/${o2.id}/cancel`, c)).status >= 400, "A stranger can't cancel an order");
  check((await call('get', `/chat/${o2.id}/messages`, c)).status === 403, "A stranger can't read a chat");
  await call('post', `/orders/${o2.id}/accept`, b);
  check((await call('post', `/orders/${o2.id}/complete`, b)).status >= 400, "The helper can't complete the order to pay themselves");
  check((await call('post', `/orders/${o2.id}/complete`, c)).status >= 400, "A stranger can't complete an order");
  check((await call('get', `/orders/${o2.id}`, null)).status === 401, 'Orders need a login');

  // Once accepted, an order is only for the two people involved
  r = await call('get', `/orders/${o2.id}`, c);
  check(r.status === 404, 'A stranger cannot open an accepted order', r.status);

  if (stripe) {
    const unpaid = await postOrder(a, 10);
    check((await call('get', `/orders/${unpaid.id}`, c)).status === 404, 'An unpaid order is hidden from others by id too');
    check(ok(await call('get', `/orders/${unpaid.id}`, a)), 'The requester can still open their unpaid order');
  }
}

async function emailVerification() {
  console.log('\n— Email verification');
  const u = await register('Eve', 'example.com');
  let r = await call('post', '/orders', u, { title: 'x', rewardAmount: 10, latitude: LAT, longitude: LNG });
  check(r.status === 403 && r.data.error === 'EMAIL_NOT_VERIFIED', 'Unverified users cannot post');

  // The hash of a 6-digit code can be brute-forced offline, so it must never leave the server
  r = await call('patch', '/users/me', u, { name: 'Eve' });
  const hash = r.data.user?.emailVerificationCodeHash;
  let cracked = null;
  for (let i = 0; hash && i < 1e6; i++) {
    const c = String(i).padStart(6, '0');
    if (createHash('sha256').update(`${u.id}:${c}`).digest('hex') === hash) { cracked = c; break; }
  }
  check(!cracked, 'Email verification cannot be bypassed through PATCH /users/me', cracked && 'code recovered from the response');

  // Parallel guesses must not get past the 5-attempt limit
  const v = await register('Vic', 'example.com');
  const guesses = [];
  for (let i = 0; guesses.length < 40; i++) {
    const g = String(i).padStart(6, '0');
    if (g !== v.code) guesses.push(g);
  }
  const rs = await Promise.all(guesses.map((code) => call('post', '/auth/verify-email', v, { code })));
  const tried = rs.filter((x) => x.data.message === 'Incorrect code').length;
  check(tried <= 5, 'Parallel guesses cannot exceed 5 attempts', `${tried} guesses were checked`);
  r = await call('post', '/auth/verify-email', v, { code: v.code });
  check(r.status === 400, 'The code is dead after 5 wrong attempts', r.data);
}

async function loginThrottle() {
  console.log('\n— Password guessing');
  const u = await register('Lou');
  const login = (password) => call('post', '/auth/login', null, { identifier: u.email, password });
  const rs = [];
  for (let i = 0; i < 11; i++) rs.push((await login('Wrong1234')).status);
  check(rs.slice(0, 10).every((s) => s === 401) && rs[10] === 429, 'The 11th wrong password in a row is refused', rs);
  const other = await register('Lea');
  check(ok(await call('post', '/auth/login', null, { identifier: other.email, password: 'Password123' })), 'Other accounts can still log in');
}

async function inputs() {
  console.log('\n— Bad input returns 4xx, not 500');
  const a = await register('Ina');
  const post = (body) => call('post', '/orders', a, { title: 't', rewardAmount: 10, latitude: LAT, longitude: LNG, ...body });
  const cases = {
    'GET /orders/not-a-uuid': () => call('get', '/orders/not-a-uuid', a),
    'POST /orders/not-a-uuid/accept': () => call('post', '/orders/not-a-uuid/accept', a),
    'POST /orders/not-a-uuid/complete': () => call('post', '/orders/not-a-uuid/complete', a),
    'POST /orders/not-a-uuid/cancel': () => call('post', '/orders/not-a-uuid/cancel', a),
    'PUT /orders/not-a-uuid': () => call('put', '/orders/not-a-uuid', a, { title: 'x' }),
    'GET /chat/not-a-uuid/messages': () => call('get', '/chat/not-a-uuid/messages', a),
    'Huge reward': () => post({ rewardAmount: 1e12 }),
    'Fraction of a cent': () => post({ rewardAmount: 10.005 }),
    'Blank title': () => post({ title: '   ' }),
    'Very long title': () => post({ title: 'a'.repeat(5000) }),
    'Very long description': () => post({ description: 'a'.repeat(200000 / 4) }),
    'Name as an object in PATCH /users/me': () => call('patch', '/users/me', a, { name: { a: 1 } }),
    'Weak new password': () => call('patch', '/users/me', a, { currentPassword: 'Password123', newPassword: 'a' }),
    'Wrong current password': () => call('patch', '/users/me', a, { currentPassword: 'nope', newPassword: 'Password1234' }),
    'Offensive name': () => call('patch', '/users/me', a, { name: 'porn' }),
  };
  const nul = await post({ title: 'a\u0000b' });
  check(nul.data.order?.title === 'ab', 'A NUL byte in the title is dropped, not a 500', nul.status);
  for (const [name, fn] of Object.entries(cases)) {
    const r = await fn();
    check(r.status >= 400 && r.status < 500, `${name} → 4xx`, { status: r.status, message: r.data?.message });
  }
  const bad = await call('post', '/auth/register', null, { email: 'x', password: 'short', name: 'N' });
  check(bad.status === 400 && typeof bad.data.message === 'string', 'Validation errors are one string the app can show', bad.data.message);
  const blank = await Promise.all([1, 2].map((n) => call('post', '/auth/register', null, { email: `nophone${n}_${ts}@test.com`, password: 'Password123', name: 'No Phone', phone: '' })));
  check(blank.every(ok), 'Two people can sign up with an empty phone', blank.map((r) => r.data.message));
  const email = `dup_${ts}@test.com`;
  const rs = await Promise.all([1, 2, 3].map(() => call('post', '/auth/register', null, { email, password: 'Password123', name: 'Dup' })));
  check(rs.filter(ok).length === 1 && rs.every((r) => r.status < 500), 'Same email registered 3x at once → one account, no 500', rs.map((r) => r.status));
}

async function concurrency() {
  console.log('\n— Concurrency');
  const a = await register('Amy');
  const helpers = await Promise.all(['H1', 'H2', 'H3', 'H4', 'H5'].map((n) => register(n)));
  await Promise.all(helpers.map(enablePayouts));
  let o = await liveOrder(a, 10);
  let rs = await Promise.all(helpers.map((h) => call('post', `/orders/${o.id}/accept`, h)));
  check(rs.filter(ok).length === 1, '5 helpers accept at once → exactly one wins', rs.map((r) => r.status));
  rs = await Promise.all([1, 2, 3, 4, 5].map(() => call('post', `/orders/${o.id}/complete`, a)));
  check(rs.filter(ok).length === 1, '5 completes at once → exactly one pays out', rs.map((r) => r.status));

  o = await liveOrder(a, 10);
  const h = helpers[0];
  await call('post', `/orders/${o.id}/accept`, h);
  await call('post', `/orders/${o.id}/cancel`, a);
  rs = await Promise.all([
    call('post', `/orders/${o.id}/complete`, a),
    call('post', `/orders/${o.id}/cancel-request/approve`, h),
    call('post', `/orders/${o.id}/cancel-request/approve`, h),
  ]);
  const after = await getOrder(a, o.id);
  check(rs.filter(ok).length === 1, 'Complete and agreed cancel at once → only one takes effect', rs.map((r) => r.status));
  if (stripe) check(!(after.stripeTransferId && after.stripeRefundId), 'An order is never both paid out and refunded');

  if (stripe) {
    // Two payment sheets at once must share one Stripe customer
    const n = await register('Newbie');
    const p = await postOrder(n, 10);
    rs = await Promise.all([1, 2, 3].map(() => call('post', `/payments/orders/${p.id}/payment-sheet`, n)));
    check(rs.every(ok) && new Set(rs.map((r) => r.data.customerId)).size === 1, 'Parallel payment sheets share one Stripe customer', rs.map((r) => r.data.customerId));
    rs = await Promise.all([1, 2, 3].map(() => call('post', '/payments/connect/onboard', n)));
    check(rs.every(ok) && new Set(rs.map((r) => r.data.url)).size === 1, 'Parallel onboarding creates one Stripe account', rs.map((r) => r.data.url));
  }

  // Post an order while deleting the account
  const d = await register('Del');
  const [del, posted] = await Promise.all([
    call('delete', '/users/me', d),
    call('post', '/orders', d, { title: `Orphan ${ts}`, rewardAmount: 10, latitude: LAT, longitude: LNG }),
  ]);
  check(!(ok(del) && ok(posted)), 'Deleting an account while posting cannot leave an orphan order', [del.status, posted.status]);
}

async function webhooks() {
  if (!stripe) return;
  console.log('\n— Stripe webhooks');
  const a = await register('Wendy');
  const h = await register('Hal');
  await enablePayouts(h);
  const o = await postOrder(a, 20);
  const ev = await pay(a, o.id);
  await Promise.all([1, 2, 3, 4].map(() => webhook('payment_intent.succeeded', ev)));
  check((await getOrder(a, o.id)).paymentStatus === 'PAID', 'Duplicate webhooks keep the order PAID');
  await call('post', `/orders/${o.id}/accept`, h);
  await call('post', `/orders/${o.id}/complete`, a);
  await webhook('payment_intent.succeeded', ev);
  check((await getOrder(a, o.id)).paymentStatus === 'PAID_OUT', 'A webhook replayed after payout changes nothing');

  const o2 = await postOrder(a, 20);
  let r = await webhook('payment_intent.succeeded', { ...ev, metadata: { orderId: o2.id } });
  check(r.status === 200 && (await getOrder(a, o2.id)).paymentStatus === 'REQUIRES_PAYMENT', "A payment for another order can't mark this one paid");
  r = await webhook('payment_intent.succeeded', { id: 'pi_other', metadata: {} });
  check(r.status === 200, 'A payment without an order id is ignored', r);
  r = await webhook('payment_intent.succeeded', { id: 'pi_other', metadata: { orderId: 'not-a-uuid' } });
  check(r.status === 200, 'A payment with a malformed order id is ignored', r.status);
  r = await webhook('some.unknown.event', {});
  check(r.status === 200, 'Unknown events are acknowledged');
}

async function blocking() {
  console.log('\n— Blocking and reports');
  const [a, b] = [await register('Bly'), await register('Bob')];
  await enablePayouts(b);
  const o = await liveOrder(a, 10);
  await call('post', `/users/${b.id}/block`, a);
  const near = await call('get', '/orders/nearby', b, undefined, { latitude: LAT, longitude: LNG, radius: 1000 });
  check(!near.data.orders.some((x) => x.id === o.id), 'Blocked user does not see the order nearby');
  check((await call('get', `/orders/${o.id}`, b)).status === 404, 'Blocked user cannot open the order by id');
  check((await call('post', `/orders/${o.id}/accept`, b)).status >= 400, 'Blocked user cannot accept');
  const r = await call('post', '/reports', a, { orderId: '00000000-0000-4000-8000-000000000000', reason: 'SPAM' });
  check(r.status < 500, 'Reporting something that does not exist is not a 500', r.status);
}

async function cancelConsent() {
  console.log('\n— Cancelling needs the helper once accepted');
  const [a, h, c] = [await register('Cam'), await register('Hana'), await register('Cyd')];
  await enablePayouts(h);
  const cancel = (who, o) => call('post', `/orders/${o.id}/cancel`, who);
  const answer = (who, o, x) => call('post', `/orders/${o.id}/cancel-request/${x}`, who);
  const accepted = async () => {
    nextDay();
    const o = await liveOrder(a, 10);
    await call('post', `/orders/${o.id}/accept`, h);
    return o;
  };
  const refunded = (o) => o.status === 'CANCELLED' && (!stripe || o.paymentStatus === 'REFUNDED');

  let o = await liveOrder(a, 10);
  let r = await cancel(a, o);
  check(refunded(r.data.order), 'Before anyone accepts, cancelling refunds right away');

  o = await accepted();
  check((await answer(h, o, 'approve')).status === 400, 'Nothing to answer without a request');
  r = await cancel(a, o);
  check(r.data.order?.status === 'ACCEPTED' && !!r.data.order.cancelRequestedAt, 'After acceptance, cancelling only asks the helper', r.data);
  check((await cancel(a, o)).status === 400, 'Asking twice is refused');
  check((await answer(a, o, 'approve')).status === 400, "The requester can't approve their own request");
  check((await answer(c, o, 'approve')).status === 400, "A stranger can't approve it");
  check((await answer(h, o, 'maybe')).status === 400, 'Unknown answers are refused');
  r = await answer(h, o, 'approve');
  check(refunded(r.data.order), 'The helper agrees → cancelled and refunded', r.data);

  o = await accepted();
  await cancel(a, o);
  check(refunded((await cancel(h, o)).data.order), 'The helper backing out during a request counts as agreeing');

  o = await accepted();
  await cancel(a, o);
  r = await answer(h, o, 'decline');
  check(r.data.order?.status === 'ACCEPTED' && !!r.data.order.cancelDeclinedAt, 'The helper declines → order stays open');
  check((await cancel(a, o)).status === 400, "The requester can't cancel after a decline");
  check((await answer(h, o, 'decline')).status === 400, 'Declining twice is refused');
  check(ok(await call('post', `/orders/${o.id}/complete`, a)), 'A declined order can still be completed and paid');

  o = await accepted();
  await cancel(a, o);
  await answer(h, o, 'decline');
  check(refunded((await cancel(h, o)).data.order), 'After declining, the helper can still back out → refunded');

  o = await accepted();
  await cancel(a, o);
  // Unanswered for 48 hours: backdate the request, then ask again
  const backdate = (id) =>
    execSync(`docker exec bounty-postgres psql -U bounty_user -d ${DB} -c "UPDATE orders SET \\"cancelRequestedAt\\" = now() - interval '49 hours' WHERE id='${id}'"`);
  backdate(o.id);
  check((await answer(h, o, 'decline')).status === 400, 'It is too late to decline after 48 hours');
  await cancel(a, o); // refused if the sweep got there first
  check(refunded(await getOrder(a, o.id)), 'No answer for 48 hours → cancelled and refunded');
  if (process.env.CANCEL_SWEEP_SECONDS) {
    // Server started with a short sweep: it must happen without anyone asking
    const o2 = await accepted();
    await cancel(a, o2);
    backdate(o2.id);
    await wait(Number(process.env.CANCEL_SWEEP_SECONDS) * 1000 + 1500);
    check(refunded(await getOrder(a, o2.id)), 'The sweep refunds unanswered requests by itself');
  }
}

async function autoPayout() {
  console.log('\n— Finished work is paid unless disputed');
  const [a, h, c] = [await register('Ada'), await register('Hugo'), await register('Cleo')];
  await enablePayouts(h);
  const act = (who, o, x) => call('post', `/orders/${o.id}/${x}`, who);
  const accepted = async () => {
    const o = await liveOrder(a, 10);
    await act(h, o, 'accept');
    return o;
  };
  const done = async () => {
    const o = await accepted();
    await act(h, o, 'mark-done');
    return o;
  };
  const paid = (o) => o.status === 'COMPLETED' && (!stripe || o.paymentStatus === 'PAID_OUT');

  let o = await liveOrder(a, 10);
  check((await act(h, o, 'mark-done')).status === 400, "Can't mark an order done before accepting it");
  await act(h, o, 'accept');
  check((await act(a, o, 'mark-done')).status === 400, "The requester can't mark it done for the helper");
  check((await act(c, o, 'mark-done')).status === 400, "A stranger can't mark it done");
  check((await act(a, o, 'dispute')).status === 400, 'Nothing to dispute before the work is done');
  let r = await act(h, o, 'mark-done');
  check(r.data.order?.status === 'ACCEPTED' && !!r.data.order.doneAt, 'Marking done does not pay yet', r.data);
  check((await act(h, o, 'mark-done')).status === 400, 'Marking done twice is refused');
  check((await act(a, o, 'cancel')).status === 400, "The requester can't cancel finished work");
  check(paid((await act(a, o, 'complete')).data.order), 'The requester confirms → paid right away');

  o = await done();
  check((await act(h, o, 'dispute')).status === 400, "The helper can't dispute");
  r = await act(a, o, 'dispute');
  check(r.data.order?.status === 'ACCEPTED' && !!r.data.order.disputedAt, 'The requester reports a problem → on hold');
  check((await act(a, o, 'dispute')).status === 400, 'Disputing twice is refused');
  const disputed = o;
  const both = await done();
  await act(a, both, 'dispute');
  r = await act(h, both, 'cancel');
  check(r.data.order?.status === 'CANCELLED', 'The helper backing out of a dispute refunds the requester');

  o = await accepted();
  await act(a, o, 'cancel');
  check((await act(h, o, 'mark-done')).status === 400, 'A pending cancellation must be answered first');
  await act(h, o, 'cancel-request/decline');
  check((await act(h, o, 'mark-done')).status === 400, 'A declined cancellation is settled by hand, never paid automatically');

  o = await done();
  await act(h, o, 'cancel');
  await act(h, o, 'accept');
  check(!(await getOrder(a, o.id)).doneAt, 'Withdrawing and accepting again restarts the clock');

  const age = (id, hours) =>
    execSync(`docker exec bounty-postgres psql -U bounty_user -d ${DB} -c "UPDATE orders SET \\"doneAt\\" = now() - interval '${hours} hours' WHERE id='${id}'"`);
  o = await done();
  age(o.id, 73);
  check((await act(a, o, 'dispute')).status === 400, 'Too late to report a problem after 72 hours');

  // The deadline itself needs a server started with a short sweep
  if (!process.env.CANCEL_SWEEP_SECONDS) return;
  const [late, early] = [await done(), await done()];
  age(late.id, 73);
  age(early.id, 71);
  age(disputed.id, 100);
  await wait(Number(process.env.CANCEL_SWEEP_SECONDS) * 1000 + 1500);
  check(paid(await getOrder(a, late.id)), 'No answer for 72 hours → the helper is paid by itself');
  check((await getOrder(a, early.id)).status === 'ACCEPTED', 'Not before 72 hours');
  check((await getOrder(a, disputed.id)).status === 'ACCEPTED', 'A disputed order is never paid automatically');
}

async function aiDisputes() {
  // Needs a server started with AI_DISPUTES=fake, AI_DISPUTE_DELAY_HOURS=24 and a short sweep
  if (process.env.AI_DISPUTES !== 'fake' || !process.env.CANCEL_SWEEP_SECONDS) return;
  console.log('\n— Disputes are settled automatically after 24 hours');
  const [a, h] = [await register('Ada'), await register('Hugo')];
  await enablePayouts(h);
  const act = (who, o, x) => call('post', `/orders/${o.id}/${x}`, who);
  const say = async (who, o, message) => {
    const s = await connect('/chat', who);
    await emit(s, 'join_chat', { orderId: o.id });
    await emit(s, 'send_message', { orderId: o.id, message });
    s.disconnect();
  };
  const backdate = (id, column, hours) =>
    execSync(`docker exec bounty-postgres psql -U bounty_user -d ${DB} -c "UPDATE orders SET \\"${column}\\" = now() - interval '${hours} hours' WHERE id='${id}'"`);
  const disputedOrder = async () => {
    const o = await liveOrder(a, 10);
    await act(h, o, 'accept');
    await act(h, o, 'mark-done');
    await act(a, o, 'dispute');
    return o;
  };

  const payout = await disputedOrder();
  await say(h, payout, 'Done, photo sent. [fake:payout]');
  const refund = await disputedOrder();
  await say(a, refund, 'Nobody came. [fake:refund]');
  const unclear = await disputedOrder();
  await say(a, unclear, 'Not sure what happened');
  const fresh = await disputedOrder();
  await say(h, fresh, '[fake:payout]');
  const declined = await liveOrder(a, 10);
  await act(h, declined, 'accept');
  await act(a, declined, 'cancel');
  await act(h, declined, 'cancel-request/decline');
  await say(a, declined, 'Helper never replied to my messages. [fake:refund]');

  for (const o of [payout, refund, unclear]) backdate(o.id, 'disputedAt', 25);
  backdate(fresh.id, 'disputedAt', 2);
  backdate(declined.id, 'cancelDeclinedAt', 25);
  await wait(Number(process.env.CANCEL_SWEEP_SECONDS) * 1000 + 2500);

  const paid = (o) => o.status === 'COMPLETED' && (!stripe || o.paymentStatus === 'PAID_OUT');
  check(paid(await getOrder(a, payout.id)), 'A clear case for the helper is paid out');
  check((await getOrder(a, refund.id)).status === 'CANCELLED', 'A clear case for the requester is refunded');
  check((await getOrder(a, unclear.id)).status === 'ACCEPTED', 'An unclear case waits for a person');
  check((await getOrder(a, fresh.id)).status === 'ACCEPTED', 'Nothing happens before 24 hours');
  check((await getOrder(a, declined.id)).status === 'CANCELLED', 'A declined cancellation is settled too');
}

async function passwordReset() {
  console.log('\n— Forgotten password');
  const a = await register('Ada', 'example.com');
  // Requests are limited per client address, so each run uses its own
  const ip = `10.${ts % 250}.${(ts >> 8) & 255}.${(ts >> 16) & 255}`;
  const forgot = (email) =>
    axios.post(`${BASE_URL}/auth/forgot-password`, { email }, { headers: { 'X-Forwarded-For': ip }, validateStatus: () => true });
  const reset = (email, code, newPassword = 'NewPassword456') =>
    call('post', '/auth/reset-password', null, { email, code, newPassword });
  const login = (password) => call('post', '/auth/login', null, { identifier: a.email, password });

  const unknown = await forgot(`nobody_${ts}@example.com`);
  const r = await forgot(` ${a.email.toUpperCase()} `);
  const { devResetCode: code, ...answer } = r.data;
  check(/^\d{8}$/.test(code), 'A reset code is sent, whatever the capitals in the address', r.data);
  check(unknown.status === r.status && JSON.stringify(unknown.data) === JSON.stringify(answer), "The answer doesn't reveal whether an account exists", unknown.data);
  check(!(await forgot(a.email)).data.devResetCode, 'A second request within a minute sends nothing');
  check((await reset(a.email, code, 'weak')).status === 400, 'Weak passwords are refused');
  check((await reset(a.email, { $ne: 1 })).status === 400, 'A code that is not text is refused');
  const wrong = code === '00000000' ? '11111111' : '00000000';
  const unknownReset = await reset(`nobody_${ts}@example.com`, wrong);
  const wrongReset = await reset(a.email, wrong);
  check(wrongReset.status === 400 && wrongReset.data.message === unknownReset.data.message, 'A wrong code gives the same error as an unknown address');
  await new Promise((res) => setTimeout(res, 1100)); // tokens are dated in whole seconds
  const twice = await Promise.all([reset(a.email, code), reset(a.email, code)]);
  check(twice.filter(ok).length === 1, 'The right code works exactly once', twice.map((x) => x.status));
  check((await login('Password123')).status === 401, 'The old password stops working');
  const fresh = await login('NewPassword456');
  check(ok(fresh) && fresh.data.user.emailVerified, 'The new password works and the email counts as verified');
  check((await call('get', '/users/me', a)).status === 401, 'Logins from before the reset are signed out');
  const me = await call('get', '/users/me', { token: fresh.data.token });
  check(ok(me) && !Object.keys(me.data.user).some((k) => /passwordReset|sessionsValid/.test(k)), 'The new login works and shows no reset secrets', me.data);

  const b = await register('Bea', 'example.com');
  const right = (await forgot(b.email)).data.devResetCode;
  await Promise.all(Array.from({ length: 12 }, (_, i) => reset(b.email, String(10000000 + i))));
  check((await reset(b.email, right)).status === 400, 'Five wrong guesses, even in parallel, void the code');
  // 4 requests so far, so 6 of these fit in the limit of 10
  const flood = await Promise.all(Array.from({ length: 20 }, (_, i) => forgot(`flood${i}_${ts}@example.com`)));
  check(flood.filter(ok).length === 6, 'One address cannot request codes endlessly, even all at once', flood.map((x) => x.status));
}

async function chargebacks() {
  if (!stripe) return;
  console.log('\n— Chargebacks and refunds made in Stripe');
  const [a, h] = [await register('Ada'), await register('Hugo')];
  await enablePayouts(h);
  const act = (who, o, x) => call('post', `/orders/${o.id}/${x}`, who);
  const make = async (accept = true) => {
    const o = await postOrder(a, 20);
    o.pi = (await pay(a, o.id)).id;
    if (accept) await act(h, o, 'accept');
    return o;
  };
  const bank = (o, type, extra = {}) => webhook(type, { id: `dp_${o.pi}`, payment_intent: o.pi, ...extra });

  let o = await make();
  await act(h, o, 'mark-done');
  await bank(o, 'charge.dispute.created');
  check((await act(a, o, 'complete')).status === 400, 'During a chargeback the helper is not paid');
  if (process.env.CANCEL_SWEEP_SECONDS) {
    execSync(`docker exec bounty-postgres psql -U bounty_user -d ${DB} -c "UPDATE orders SET \\"doneAt\\" = now() - interval '80 hours' WHERE id='${o.id}'"`);
    await wait(Number(process.env.CANCEL_SWEEP_SECONDS) * 1000 + 1500);
    check((await getOrder(a, o.id)).status === 'ACCEPTED', 'During a chargeback nothing is paid automatically');
  }
  await bank(o, 'charge.dispute.closed', { status: 'won' });
  await act(a, o, 'complete');
  check((await getOrder(a, o.id)).paymentStatus === 'PAID_OUT', 'After winning it the helper can be paid');

  o = await make();
  await bank(o, 'charge.dispute.created');
  await act(a, o, 'cancel');
  check((await act(h, o, 'cancel-request/approve')).status === 400, "No refund on top of a chargeback");
  await bank(o, 'charge.dispute.closed', { status: 'lost' });
  let now = await getOrder(a, o.id);
  check(now.status === 'CANCELLED' && now.paymentStatus === 'REFUNDED', 'A lost chargeback closes the order', now);
  check((await act(a, o, 'complete')).status === 400, 'and the helper is not paid from our own money');

  o = await make(false);
  await bank(o, 'charge.dispute.created');
  check((await act(h, o, 'accept')).status >= 400, "Nobody can accept an order whose payment is disputed");

  o = await make();
  await bank(o, 'charge.refunded', { refunded: false });
  check((await getOrder(a, o.id)).status === 'ACCEPTED', 'A partial refund in Stripe leaves the order open');
  await bank(o, 'charge.refunded', { refunded: true });
  now = await getOrder(a, o.id);
  check(now.status === 'CANCELLED' && now.paymentStatus === 'REFUNDED', 'A full refund in Stripe closes the order', now);
  await bank(o, 'charge.refunded', { refunded: true });
  check(ok(await bank({ pi: 'pi_unknown' }, 'charge.dispute.created')), 'Events for unknown payments are ignored');
}

async function moneyRaces() {
  console.log('\n— Everything at once: the money moves exactly one way');
  let a, h;
  const act = (who, o, x) => call('post', `/orders/${o.id}/${x}`, who);
  const outcomes = {};
  let bad = 0;
  for (let i = 0; i < 12; i++) {
    // Without Stripe a new account has $100, too little if nearly all of them get completed
    if (i % 6 === 0) a = await register('Ada');
    // Some gigs stay open, and nobody may have more than five to do
    if (i % 4 === 0) await enablePayouts((h = await register('Hugo')));
    nextDay();
    const o = await liveOrder(a, 10);
    await act(h, o, 'accept');
    if (i % 3 === 0) await act(h, o, 'mark-done');
    if (i % 3 === 1) await act(a, o, 'cancel');
    const actions = [
      [h, 'mark-done'], [a, 'dispute'], [a, 'cancel'], [a, 'complete'], [a, 'complete'],
      [h, 'cancel-request/approve'], [h, 'cancel-request/decline'], [h, 'cancel'],
    ].sort(() => Math.random() - 0.5);
    const rs = await Promise.all(actions.map(([who, x]) => act(who, o, x)));
    const crashed = rs.filter((r) => r.status >= 500).length;
    const row = execSync(
      `docker exec bounty-postgres psql -U bounty_user -d ${DB} -tAc "SELECT status, \\"paymentStatus\\", (\\"stripeTransferId\\" IS NOT NULL)::int, (\\"stripeRefundId\\" IS NOT NULL)::int, (SELECT count(*) FROM transactions t WHERE t.\\"orderId\\"=o.id AND t.type IN ('ESCROW_RELEASE','REFUND')) FROM orders o WHERE id='${o.id}'"`,
    ).toString().trim();
    const [status, payment, transferred, refunded, moves] = row.split('|');
    outcomes[status] = (outcomes[status] || 0) + 1;
    const expected = { COMPLETED: ['PAID_OUT', '1', '0'], CANCELLED: ['REFUNDED', '0', '1'] }[status] || ['PAID', '0', '0'];
    const right = stripe
      ? [payment, transferred, refunded].join() === expected.join()
      : Number(moves) === (status === 'COMPLETED' || status === 'CANCELLED' ? 1 : 0);
    if (crashed || !right) { bad++; console.log('   ', row, rs.map((r) => r.status).join()); }
  }
  check(bad === 0, `12 orders hit with 8 conflicting actions each (${JSON.stringify(outcomes)})`);
}

async function chat() {
  console.log('\n— Chat and location sockets');
  const [a, b, c] = [await register('Cara'), await register('Cody'), await register('Cleo')];
  await enablePayouts(b);
  await enablePayouts(c);
  const o = await liveOrder(a, 10);
  await call('post', `/orders/${o.id}/accept`, b);
  const [sa, sb, sc] = await Promise.all([a, b, c].map((u) => connect('/chat', u)));
  await emit(sa, 'join_chat', { orderId: o.id });
  await emit(sb, 'join_chat', { orderId: o.id });
  check(!!(await emit(sc, 'join_chat', { orderId: o.id })).error, 'A stranger cannot join a chat');
  check(!!(await emit(sc, 'send_message', { orderId: o.id, message: 'hi' })).error, 'A stranger cannot send messages');

  let typing = 0;
  sa.on('user_typing', () => typing++);
  await emit(sc, 'typing', { orderId: o.id, isTyping: true });
  await wait(200);
  check(typing === 0, 'A stranger cannot send typing events into a chat');
  typing = 0;
  await emit(sb, 'typing', { orderId: o.id, isTyping: true });
  await wait(200);
  check(typing === 1, 'The other participant still sees typing events', typing);

  let r = await emit(sb, 'send_message', { orderId: o.id, message: { a: 1 } });
  check(!!r.error && !r.timeout, 'A non-text message gets an error', r);
  r = await emit(sb, 'join_chat', undefined);
  check(!r.timeout, 'An empty payload gets an answer', r);
  r = await emit(sb, 'send_message', { orderId: o.id, message: 'x'.repeat(100000) });
  check(!!r.error, 'A 100 KB message is rejected', r.error ? undefined : 'accepted');
  let seen = null;
  sa.on('new_message', (m) => (seen = m));
  r = await emit(sb, 'send_message', { orderId: o.id, message: 'hello' });
  await wait(200);
  check(r.success && seen?.message === 'hello', 'Messages are delivered');
  check(seen?.senderName === 'Cody', 'Live messages carry the sender name the app shows', seen?.senderName);

  // The first helper withdraws and someone else takes the order
  await call('post', `/orders/${o.id}/cancel`, b);
  await call('post', `/orders/${o.id}/accept`, c);
  let spied = 0;
  sb.on('new_message', () => spied++);
  await emit(sa, 'send_message', { orderId: o.id, message: 'my door code is 1234' });
  await wait(200);
  check(spied === 0, 'A helper who withdrew stops receiving messages');
  r = await call('get', `/chat/${o.id}/messages`, c);
  check(ok(r) && r.data.messages.length === 1, "The new helper sees only messages since they accepted, not the previous helper's", r.data.messages?.map((m) => m.message));
  r = await call('get', `/chat/${o.id}/messages`, a);
  check(r.data.messages?.length === 2, 'The requester still sees the whole conversation', r.data.messages?.length);

  // Deleted accounts lose socket access too
  const gone = await register('Gone');
  await call('delete', '/users/me', gone);
  check((await call('get', '/users/me', gone)).status === 401, 'A deleted account token stops working over HTTP');
  const sg = await connect('/', gone).catch(() => null);
  await wait(300);
  check(!sg || sg.disconnected, 'A deleted account token stops working over sockets');
  [sa, sb, sc, sg].forEach((s) => s && s.disconnect());
}

async function run() {
  console.log('🧪 Security and edge-case tests');
  stripe = (await call('get', '/payments/config')).data.enabled;
  console.log(`Payments mode: ${stripe ? 'stripe (fake gateway)' : 'virtual'}`);
  for (const t of [privacy, emailVerification, loginThrottle, inputs, concurrency, webhooks, blocking, cancelConsent, autoPayout, aiDisputes, passwordReset, chargebacks, moneyRaces, chat]) {
    try {
      await t();
    } catch (e) {
      check(false, `${t.name} crashed: ${e.message}`);
    }
  }
  console.log(failures === 0 ? '\n🎉 All security and edge-case tests passed' : `\n❌ ${failures} check(s) failed`);
}

run().then(() => process.exit(failures === 0 ? 0 : 1));
