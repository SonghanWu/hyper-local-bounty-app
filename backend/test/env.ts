/**
 * Settings for the end-to-end tests. They get their own database (created by
 * global-setup.ts) and the in-memory Stripe and dispute judge, so nothing here
 * can reach real services. Assigned rather than defaulted, so a developer's own
 * environment can't point the tests somewhere else.
 */
/** Several runs at once on one machine: give each its own E2E_LANE, and its own Redis with REDIS_PORT. */
const lane = (process.env.E2E_LANE ?? '').replace(/\W/g, '').toLowerCase();
export const E2E_DATABASE = `bounty_e2e_test${lane && `_${lane}`}`;

Object.assign(process.env, {
  NODE_ENV: 'test',
  DB_DATABASE: E2E_DATABASE,
  JWT_SECRET: 'e2e-secret',
  MAIL_DRIVER: 'log',
  PAYMENTS_MODE: 'stripe',
  STRIPE_FAKE: 'true',
  AI_DISPUTES: 'fake',
  AI_DISPUTE_DELAY_HOURS: '24',
  AI_DISPUTE_MIN_CONFIDENCE: '0.8',
  PLATFORM_FEE_PERCENTAGE: '15',
  MIN_PAYOUT_USD: '25',
  // Nobody listens there. A test that looks at pushes brings its own push service.
  EXPO_BASE_URL: 'http://127.0.0.1:9',
  AGENT_API: 'on',
  SUPPORT_EMAIL: 'team@example.com',
  // The tests run the deadline sweeps themselves.
  CANCEL_SWEEP_SECONDS: '86400',
});
