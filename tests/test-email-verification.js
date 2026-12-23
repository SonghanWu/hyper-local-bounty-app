/**
 * Email verification tests
 *
 * Uses an @example.org address so the CI auto-verify shortcut for @test.com
 * does not apply. The server must run with MAIL_DRIVER=log (the default
 * outside production), which returns the code in the response for testing.
 */
const axios = require('axios');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const ts = Date.now();
let failures = 0;
const check = (cond, msg) => {
  console.log(`${cond ? '✅' : '❌'} ${msg}`);
  if (!cond) failures++;
};
const status = async (p) => {
  try {
    return (await p).status;
  } catch (e) {
    return e.response?.status ?? -1;
  }
};

async function run() {
  console.log('🧪 Email verification tests\n');

  check(
    (await status(axios.post(`${BASE_URL}/auth/register`, { phone: `+1${ts.toString().slice(-10)}`, password: 'Password123', name: 'No Email' }))) === 400,
    'Registering without an email is rejected',
  );

  const email = `Verify_${ts}@Example.org`;
  const reg = await axios.post(`${BASE_URL}/auth/register`, { email, password: 'Password123', name: 'Vera Verify' });
  const auth = { headers: { Authorization: `Bearer ${reg.data.token}` } };
  check(reg.data.user.email === email.toLowerCase(), 'Email is stored lower-cased');
  check(reg.data.user.emailVerified === false, 'New user starts unverified');
  check(/^\d{6}$/.test(reg.data.devVerificationCode || ''), 'A 6-digit code is issued on sign-up');

  const order = { title: 'Need a hand', rewardAmount: 5, latitude: 40.8075, longitude: -73.9626 };
  const blocked = await axios.post(`${BASE_URL}/orders`, order, auth).catch((e) => e.response);
  check(blocked.status === 403 && blocked.data.error === 'EMAIL_NOT_VERIFIED', 'Unverified user cannot post an order');

  check(
    (await status(axios.post(`${BASE_URL}/auth/resend-verification`, {}, auth))) === 429,
    'Resending within a minute is rate-limited',
  );

  const wrong = reg.data.devVerificationCode === '000000' ? '111111' : '000000';
  check((await status(axios.post(`${BASE_URL}/auth/verify-email`, { code: wrong }, auth))) === 400, 'Wrong code is rejected');
  check(
    (await status(axios.post(`${BASE_URL}/auth/verify-email`, { code: reg.data.devVerificationCode }, auth))) === 200,
    'Correct code verifies the email',
  );
  const me = await axios.get(`${BASE_URL}/auth/me`, auth);
  check(me.data.emailVerified === true, '/auth/me reports emailVerified');
  check((await status(axios.post(`${BASE_URL}/orders`, order, auth))) === 201, 'Verified user can post an order');

  const login = await axios.post(`${BASE_URL}/auth/login`, { identifier: email.toUpperCase(), password: 'Password123' });
  check(login.data.user.emailVerified === true, 'Login is case-insensitive and returns emailVerified');

  // Attempt limit
  const reg2 = await axios.post(`${BASE_URL}/auth/register`, { email: `verify2_${ts}@example.org`, password: 'Password123', name: 'Vic Verify' });
  const auth2 = { headers: { Authorization: `Bearer ${reg2.data.token}` } };
  const bad = reg2.data.devVerificationCode === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) await status(axios.post(`${BASE_URL}/auth/verify-email`, { code: bad }, auth2));
  const locked = await axios.post(`${BASE_URL}/auth/verify-email`, { code: reg2.data.devVerificationCode }, auth2).catch((e) => e.response);
  check(locked.status === 400 && /Too many/.test(locked.data.message), 'After 5 wrong attempts even the right code is refused');

  console.log(failures === 0 ? '\n🎉 All email verification tests passed' : `\n💥 ${failures} check(s) failed`);
  process.exit(failures === 0 ? 0 : 1);
}

run().catch((e) => {
  console.error('Test crashed:', e.response?.data || e.message);
  process.exit(1);
});
