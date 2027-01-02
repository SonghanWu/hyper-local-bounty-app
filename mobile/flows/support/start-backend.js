const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BACKEND = path.resolve(__dirname, '../../../backend');
const PORT = process.env.FLOW_PORT || '3999';
// One per port, so runs with different FLOW_PORTs can go side by side
const DATABASE = `bounty_flow_test_${PORT}`;

/**
 * Starts the built backend on its own fresh database, with the in-memory
 * Stripe and dispute judge. Assigned rather than defaulted, so a developer's
 * own settings can't point these tests at a real service.
 */
module.exports = async () => {
  const main = path.join(BACKEND, 'dist/main.js');
  if (!fs.existsSync(main)) throw new Error('Build the backend first: npm --prefix ../backend run build');
  const host = process.env.DB_HOST || 'localhost';
  if (!['localhost', '127.0.0.1', 'postgres'].includes(host)) {
    throw new Error(`Refusing to recreate a test database on ${host}`);
  }

  const url = `http://localhost:${PORT}`;
  if (await fetch(url).then(() => true, () => false)) {
    throw new Error(`Port ${PORT} is taken, maybe by an interrupted run. Stop it or set FLOW_PORT.`);
  }

  const env = {
    ...process.env,
    // As on the real server, wherever the phones are
    TZ: 'UTC',
    NODE_ENV: 'test',
    RATE_LIMITS: 'off',
    PORT,
    DB_HOST: host,
    DB_USERNAME: process.env.DB_USERNAME || 'bounty_user',
    DB_PASSWORD: process.env.DB_PASSWORD || 'bounty_password',
    DB_DATABASE: DATABASE,
    JWT_SECRET: 'flow-secret',
    MAIL_DRIVER: 'log',
    AGENT_API: 'on',
    PAYMENTS_MODE: 'stripe',
    STRIPE_FAKE: 'true',
    STRIPE_PUBLISHABLE_KEY: 'pk_test_fake',
    PLATFORM_FEE_PERCENTAGE: '15',
    TEST_AUTO_VERIFY_DOMAIN: 'test.com',
    AI_DISPUTES: 'fake',
    // The judge steps in after about four seconds instead of a day
    AI_DISPUTE_DELAY_HOURS: '0.001',
    CANCEL_SWEEP_SECONDS: '1',
    // A test writes a date here to bring the monthly payouts on (month-end.js)
    FLOW_MONTH_FILE: path.join(os.tmpdir(), `pingig-flow-month-${PORT}`),
    // The two real demo accounts, and spare ones so test files can't take each other's
    REVIEW_DEMO_EMAILS: ['appreview', 'appreview2', ...Array.from({ length: 20 }, (_, i) => `review_flow${i}`)]
      .map((name) => `team+${name}@pin-gig.com`)
      .join(','),
  };
  fs.rmSync(env.FLOW_MONTH_FILE, { force: true });
  Object.assign(process.env, env);

  const { Client } = require(path.join(BACKEND, 'node_modules/pg'));
  const client = new Client({
    host,
    port: Number(process.env.DB_PORT || 5432),
    user: env.DB_USERNAME,
    password: env.DB_PASSWORD,
    database: 'postgres',
  });
  await client.connect();
  await client.query(`DROP DATABASE IF EXISTS "${DATABASE}" WITH (FORCE)`);
  await client.query(`CREATE DATABASE "${DATABASE}"`);
  await client.end();

  // In its own process: Jest would rewrite the compiled backend it loads
  execFileSync(
    'node',
    ['node_modules/typeorm/cli.js', 'migration:run', '-d', 'dist/config/typeorm.config.js'],
    { cwd: BACKEND, env },
  );

  // The log is also the test inbox: MAIL_DRIVER=log prints every mail there
  const log = path.join(os.tmpdir(), `pingig-flow-backend-${PORT}.log`);
  const out = fs.openSync(log, 'w');
  const server = spawn('node', ['-r', path.join(__dirname, 'month-end.js'), '-r', path.join(__dirname, 'pushes.js'), '-r', path.join(__dirname, 'mail-trouble.js'), main], { cwd: BACKEND, env, stdio: ['ignore', out, out] });
  globalThis.__FLOW_BACKEND__ = server;
  process.on('exit', () => server.kill());
  process.env.FLOW_URL = url;
  process.env.FLOW_BACKEND_LOG = log;

  for (let i = 0; i < 60; i++) {
    if (server.exitCode !== null) break;
    const up = await fetch(`${url}/health/deep`).then((r) => r.ok, () => false);
    if (up && server.exitCode === null) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  server.kill();
  throw new Error(`The backend did not start:\n${fs.readFileSync(log, 'utf8').slice(-3000)}`);
};
