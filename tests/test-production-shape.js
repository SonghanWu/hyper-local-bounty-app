/**
 * What is really shipped: the image of backend/Dockerfile (compiled code and production
 * dependencies only) with the environment of ecs/task-definition.json, and the deploy steps
 * of .github/workflows/deploy.yml.
 *
 *   node tests/test-production-shape.js
 *
 * Needs `cd backend && npm ci`, PostgreSQL and Redis on localhost, openssl, bash and jq. No server
 * has to run: it builds and starts its own, on its own database (ship_test, dropped afterwards).
 * Stripe, SES, Bedrock and push are stand-ins and every connection off this machine is refused.
 * Production talks TLS to PostgreSQL and Redis, so both are reached through a TLS front here.
 */
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const tls = require('tls');
const { randomUUID } = require('crypto');

const ROOT = path.join(__dirname, '..');
const BACKEND = path.join(ROOT, 'backend');
const DATABASE = 'ship_test';
const PG = {
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 5432),
  user: process.env.DB_USERNAME || 'bounty_user',
  password: process.env.DB_PASSWORD || 'bounty_password',
};
const REDIS = { host: process.env.REDIS_HOST || 'localhost', port: Number(process.env.REDIS_PORT || 6379) };
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pingig-shape-'));
const IMAGE = path.join(scratch, 'image');
const MAILS = path.join(scratch, 'mails.jsonl');

const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok, what, detail) => {
  console.log(`${ok ? '✅' : '❌'} ${what}`);
  if (!ok) {
    failures++;
    if (detail) console.log(`   ${String(detail).slice(0, 600)}`);
  }
};
const until = async (what, seconds, probe) => {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const found = await probe().catch(() => false);
    if (found) return found;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await sleep(200);
  }
};

// ── The image ────────────────────────────────────────────────────────────

function buildImage() {
  const context = path.join(scratch, 'context');
  // What .dockerignore keeps out
  fs.cpSync(BACKEND, context, {
    recursive: true,
    filter: (from) => !['node_modules', 'dist', '.env'].includes(path.relative(BACKEND, from)) && !from.endsWith('.log'),
  });
  fs.symlinkSync(path.join(BACKEND, 'node_modules'), path.join(context, 'node_modules'));
  execFileSync(path.join(BACKEND, 'node_modules/.bin/nest'), ['build'], { cwd: context, stdio: 'pipe' });
  fs.mkdirSync(IMAGE);
  for (const file of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(BACKEND, file), path.join(IMAGE, file));
  execFileSync('npm', ['ci', '--omit=dev', '--legacy-peer-deps', '--no-audit', '--no-fund'], { cwd: IMAGE, stdio: 'pipe' });
  fs.cpSync(path.join(context, 'dist'), path.join(IMAGE, 'dist'), { recursive: true });
}

/** Every package the shipped code asks for, spec files aside (nothing loads those). */
function missingFromImage() {
  const missing = new Set();
  const from = require('module').createRequire(path.join(IMAGE, 'dist/main.js'));
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (file.endsWith('.js') && !file.endsWith('.spec.js')) {
        for (const [, name] of fs.readFileSync(file, 'utf8').matchAll(/require\("([^".][^"]*)"\)/g)) {
          try {
            from.resolve(name);
          } catch {
            missing.add(name);
          }
        }
      }
    }
  };
  walk(path.join(IMAGE, 'dist'));
  return [...missing];
}

// ── PostgreSQL and Redis with TLS in front, and the means to take them away ──

function certificate() {
  const key = path.join(scratch, 'key.pem');
  const cert = path.join(scratch, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'pipe' });
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert), file: cert };
}

async function front(target, pair, { postgres = false } = {}) {
  const open = new Set();
  const state = { down: false };
  const track = (socket) => {
    open.add(socket);
    socket.on('error', () => socket.destroy()).on('close', () => open.delete(socket));
  };
  const join = (client) => {
    const server = net.connect(target.port, target.host);
    track(server);
    client.pipe(server).pipe(client);
    client.on('close', () => server.destroy());
    server.on('close', () => client.destroy());
  };
  const encrypted = (socket) => {
    const client = new tls.TLSSocket(socket, { isServer: true, key: pair.key, cert: pair.cert });
    track(client);
    join(client);
  };
  const listener = net.createServer((socket) => {
    track(socket);
    if (state.down) return socket.destroy();
    if (!postgres) return encrypted(socket);
    // PostgreSQL asks for TLS first, in 8 bytes of its own
    socket.once('data', (hello) => {
      if (hello.length !== 8 || hello.readInt32BE(4) !== 80877103) return socket.destroy();
      socket.write('S');
      encrypted(socket);
    });
  });
  await new Promise((r) => listener.listen(0, '127.0.0.1', r));
  return {
    port: listener.address().port,
    cut() {
      state.down = true;
      open.forEach((s) => s.destroy());
    },
    restore() {
      state.down = false;
    },
    close() {
      this.cut();
      listener.close();
    },
  };
}

// ── Stand-ins, loaded into each process of the image ─────────────────────

const STAND_INS = `
const net = require('net');
const fs = require('fs');
const from = require('module').createRequire(${JSON.stringify(path.join(IMAGE, 'dist/main.js'))});
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof first === 'object' ? first.host : args[1];
  if (typeof host === 'string' && !['localhost', '127.0.0.1', '::1'].includes(host)) {
    process.nextTick(() => this.destroy(new Error('No network in this test')));
    return this;
  }
  return connect.apply(this, args);
};
from('@aws-sdk/client-sesv2').SESv2Client.prototype.send = async ({ input }) => {
  const mail = { to: input.Destination.ToAddresses[0], text: input.Content.Simple.Body.Text.Data };
  fs.appendFileSync(${JSON.stringify(MAILS)}, JSON.stringify(mail) + '\\n');
  return {};
};
// A model that never answers: a review is then in flight for as long as we like
from('@aws-sdk/client-bedrock-runtime').BedrockRuntimeClient.prototype.send = () => new Promise(() => {});
// The real start-up checks of the Stripe settings run; only the gateway is replaced
const { PaymentsService } = from('./payments/payments.service');
const { FakeStripeGateway } = from('./payments/stripe-gateway');
const start = PaymentsService.prototype.onModuleInit;
PaymentsService.prototype.onModuleInit = function () {
  start.call(this);
  this.gateway = new FakeStripeGateway();
};
`;

const task = JSON.parse(read('ecs/task-definition.json'));
const container = task.containerDefinitions[0];

/** The task definition's variables and secrets, with made-up values that point here. */
function taskEnvironment(ports, ca) {
  const secrets = {
    DB_HOST: 'localhost',
    DB_USERNAME: PG.user,
    DB_PASSWORD: PG.password,
    DB_DATABASE: DATABASE,
    REDIS_HOST: 'localhost',
    JWT_SECRET: 'made-up-for-this-test',
    STRIPE_SECRET_KEY: 'sk_live_made_up',
    STRIPE_WEBHOOK_SECRET: 'whsec_made_up',
    STRIPE_CONNECT_WEBHOOK_SECRET: 'whsec_made_up_too',
  };
  return {
    PATH: process.env.PATH,
    ...Object.fromEntries(container.environment.map((e) => [e.name, e.value])),
    ...Object.fromEntries(container.secrets.map((s) => [s.name, secrets[s.name]])),
    STRIPE_PUBLISHABLE_KEY: 'pk_live_made_up',
    PORT: String(ports.app),
    DB_PORT: String(ports.db),
    REDIS_PORT: String(ports.redis),
    // ECS sets this one itself
    AWS_REGION: 'us-east-1',
    // Real certificates come from a known authority; ours must be named
    NODE_EXTRA_CA_CERTS: ca,
  };
}

const processes = new Set();
function inImage(args, env) {
  const child = spawn(process.execPath, ['-r', path.join(scratch, 'stand-ins.js'), ...args], { cwd: IMAGE, env });
  processes.add(child);
  child.output = '';
  child.stdout.on('data', (d) => (child.output += d));
  child.stderr.on('data', (d) => (child.output += d));
  child.ended = new Promise((resolve) =>
    child.on('close', (code, signal) => {
      processes.delete(child);
      resolve(signal ?? code);
    }),
  );
  return child;
}
const finished = async (child, seconds = 60) => {
  const timer = setTimeout(() => child.kill('SIGKILL'), seconds * 1000);
  const code = await child.ended;
  clearTimeout(timer);
  return code;
};

// ── The deploy steps ─────────────────────────────────────────────────────

/** The `run:` script of a step of deploy.yml. */
function stepScript(name) {
  const lines = read('.github/workflows/deploy.yml').split('\n');
  let i = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  while (i >= 0 && i < lines.length && lines[i].trim() !== 'run: |') i++;
  if (i < 0 || i >= lines.length) throw new Error(`No step "${name}" with a script in deploy.yml`);
  const indent = lines[i].indexOf('run:') + 2;
  const body = [];
  for (const line of lines.slice(i + 1)) {
    if (line.trim() && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  return body.join('\n').replace(/\$\{\{[^}]*\}\}/g, 'arn:new');
}

/** Runs a step against an `aws` that answers as told. */
function runStep(name, { exit = '0', primary = 'arn:new' }) {
  const bin = fs.mkdtempSync(path.join(scratch, 'aws-'));
  fs.writeFileSync(path.join(bin, 'aws'), `#!/bin/bash
case "$*" in
  *networkConfiguration*) echo '{"awsvpcConfiguration":{}}' ;;
  *"ecs run-task"*) echo arn:task ;;
  *describe-tasks*) echo '{"exit":${exit},"stopCode":"x","reason":"y"}' ;;
  *describe-services*--query*) echo '${primary}' ;;
  *describe-services*) echo '{"services":[{"taskDefinition":"${primary}","deployments":[{"status":"PRIMARY","taskDefinition":"${primary}","rolloutState":"COMPLETED"}]}]}' ;;
esac
`, { mode: 0o755 });
  try {
    execFileSync('bash', ['-eo', 'pipefail', '-c', stepScript(name)], {
      env: { PATH: `${bin}:${process.env.PATH}`, ECS_CLUSTER: 'c', ECS_SERVICE: 's', CONTAINER_NAME: 'pingig-app' },
      stdio: 'pipe',
    });
    return 0;
  } catch (error) {
    return error.status;
  }
}

function deployChecks() {
  const migrate = 'Run database migrations on Aurora';
  check(runStep(migrate, { exit: '0' }) === 0 && runStep(migrate, { exit: '1' }) !== 0, 'A failed migration stops the deploy before the rollout');
  check(runStep(migrate, { exit: 'null' }) !== 0, 'A migration task that never starts, twice, stops the deploy');
  check(runStep('Deploy to ECS service', {}) === 0, 'A rollout of the new task definition is a successful deploy');
  check(
    runStep('Deploy to ECS service', { primary: 'arn:old' }) !== 0,
    'A rollout that ECS rolls back to the old task definition fails the deploy',
    '"aws ecs wait services-stable" also succeeds after a rollback, and nothing looks at what runs then',
  );
  const workflow = read('.github/workflows/deploy.yml');
  const deploy = workflow.slice(workflow.indexOf('\n  deploy:'));
  check(
    /^concurrency:/m.test(workflow) || /ls-remote|merge-base|git\/ref\/heads/.test(deploy),
    'An older commit whose tests finish late cannot be deployed over a newer one',
    'The only queue is on the deploy job, which is entered in the order the tests finish, not the order of the commits',
  );
}

// ── A gig through the production build ───────────────────────────────────

async function main() {
  console.log('🧪 The shipped image with the task definition\'s environment\n');
  deployChecks();

  buildImage();
  fs.writeFileSync(path.join(scratch, 'stand-ins.js'), STAND_INS);
  check(missingFromImage().length === 0, 'Everything the shipped code requires is in the image', missingFromImage());

  const code = fs.readdirSync(path.join(BACKEND, 'src'), { recursive: true })
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.spec.ts'))
    .map((f) => fs.readFileSync(path.join(BACKEND, 'src', f), 'utf8'))
    .join('\n');
  const unread = [...container.environment, ...container.secrets]
    .map((v) => v.name)
    .filter((n) => !new RegExp(`(env\\.|['"])${n}\\b`).test(code));
  check(unread.length === 0, 'Every variable and secret of the task definition is read by the server', unread);

  const { Client } = require(path.join(IMAGE, 'node_modules/pg'));
  const { io } = require(path.join(BACKEND, 'node_modules/socket.io-client'));
  const admin = new Client({ ...PG, database: 'postgres' });
  await admin.connect();
  const pair = certificate();
  let db;
  let redis;
  let data;
  const sockets = [];
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${DATABASE}`);
    db = await front(PG, pair, { postgres: true });
    redis = await front(REDIS, pair);
    const free = net.createServer();
    await new Promise((r) => free.listen(0, r));
    const app = free.address().port;
    await new Promise((r) => free.close(r));
    const env = taskEnvironment({ app, db: db.port, redis: redis.port }, pair.file);

    // The command the deploy gives the migration task
    const command = JSON.parse(`[${read('.github/workflows/deploy.yml').match(/"command":\[(.*?)\]/)[1]}]`);
    const migrate = async () => {
      const run = inImage(command.slice(1), env);
      return { code: await finished(run), output: run.output };
    };
    const first = await migrate();
    check(first.code === 0, 'The migration task builds an empty database in the image', first.output.slice(-600));
    const again = await migrate();
    check(again.code === 0 && /No migrations are pending/.test(again.output), 'Running it again changes nothing', again.output.slice(-600));
    data = new Client({ ...PG, database: DATABASE });
    await data.connect();

    const started = Date.now();
    // Extra to the task definition, so a dispute review starts at once
    const server = inImage(['dist/main.js'], { ...env, AI_DISPUTE_DELAY_HOURS: '0', CANCEL_SWEEP_SECONDS: '1' });
    const base = `http://localhost:${app}`;
    const ip = `198.51.100.${1 + Math.floor(Math.random() * 250)}-${Date.now()}`;
    const api = async (method, url, { token, body } = {}) => {
      const response = await fetch(base + url, {
        method,
        headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
      });
      return { status: response.status, headers: response.headers, body: await response.json().catch(() => ({})) };
    };
    await until('the server', 60, async () => (await api('GET', '/health')).status === 200).catch((e) => {
      throw new Error(`${e.message}\n${server.output.slice(-1500)}`);
    });
    check((Date.now() - started) / 1000 < container.healthCheck.startPeriod / 2, 'The server is up in half the health check\'s start period');
    const deep = await api('GET', '/health/deep');
    check(deep.status === 200, 'It reaches PostgreSQL and Redis over TLS', JSON.stringify(deep.body));

    const keepAlive = Number(deep.headers.get('keep-alive')?.match(/timeout=(\d+)/)?.[1] ?? 0);
    check(
      keepAlive > 60,
      'Idle connections stay open longer than the load balancer keeps them (60 s)',
      `The server closes them after ${keepAlive} s, so the load balancer sends requests into closed connections (502)`,
    );

    const tag = Date.now();
    const PASSWORD = 'Sup3rSecretPass';
    const secrets = [PASSWORD];
    const mails = () => (fs.existsSync(MAILS) ? fs.readFileSync(MAILS, 'utf8').trim().split('\n').map(JSON.parse) : []);
    const person = async (name) => {
      const email = `${name.toLowerCase()}.${tag}@example.org`;
      const made = await api('POST', '/auth/register', { body: { email, password: PASSWORD, name: `${name} Zyxwell` } });
      if (made.status !== 201) throw new Error(`Register: ${made.status} ${JSON.stringify(made.body)}`);
      const token = made.body.token;
      const code = await until('the code', 10, async () => mails().find((m) => m.to === email)?.text.match(/\b\d{6}\b/)?.[0]);
      await api('POST', '/auth/verify-email', { token, body: { code } });
      secrets.push(email, `${name} Zyxwell`, code, token);
      return { id: made.body.user.id, email, token };
    };
    const ann = await person('Annika');
    const ben = await person('Bendix');
    const LAT = 40.807512;
    const LNG = -73.962634;
    const pushToken = `ExponentPushToken[shape${tag}]`;
    secrets.push(String(LAT), String(LNG), pushToken);
    await api('PUT', '/users/push-token', { token: ben.token, body: { expoPushToken: pushToken } });

    const socket = async (namespace, who) => {
      const s = io(base + namespace, { auth: { token: who.token }, transports: ['websocket'] });
      sockets.push(s);
      await until('a socket', 10, async () => s.connected);
      return s;
    };
    const benAt = await socket('', ben);
    await benAt.timeout(5000).emitWithAck('update_location', { latitude: LAT, longitude: LNG });

    const webhook = (type, object) => api('POST', '/payments/webhook', { body: { type, data: { object } } });
    const onboard = await api('POST', '/payments/connect/onboard', { token: ben.token });
    await webhook('account.updated', { id: onboard.body.url.split('/').pop(), payouts_enabled: true });
    const paidGig = async (title) => {
      secrets.push(title);
      const made = await api('POST', '/orders', { token: ann.token, body: { title, rewardAmount: 20, latitude: LAT, longitude: LNG } });
      const id = made.body.order.id;
      const sheet = await api('POST', `/payments/orders/${id}/payment-sheet`, { token: ann.token });
      const pi = sheet.body.paymentIntentClientSecret.replace(/_secret_fake$/, '');
      await webhook('payment_intent.succeeded', { id: pi, latest_charge: `ch_fake_${pi}`, metadata: { orderId: id } });
      return id;
    };

    const gig = await paidGig(`Fetch the zither ${tag}`);
    const accepted = await api('POST', `/orders/${gig}/accept`, { token: ben.token });
    const chat = await socket('/chat', ann);
    await chat.timeout(5000).emitWithAck('join_chat', { orderId: gig });
    const words = `the door code is 4411 quokka${tag}`;
    secrets.push(words);
    const sent = await chat.timeout(5000).emitWithAck('send_message', { orderId: gig, message: words });
    await api('POST', `/orders/${gig}/mark-done`, { token: ben.token });
    const disputed = await api('POST', `/orders/${gig}/dispute`, { token: ann.token });
    check(accepted.status === 201 && sent.success && disputed.status === 201, 'A gig is posted, paid, accepted, talked about and disputed',
      JSON.stringify([accepted.status, sent, disputed.body]));
    await api('POST', '/auth/forgot-password', { body: { email: ann.email } });
    await api('POST', '/auth/login', { body: { identifier: ann.email, password: 'Wr0ngPassword' } });
    secrets.push('Wr0ngPassword');

    const claimed = async () =>
      (await data.query('SELECT "aiClaimedAt" FROM orders WHERE id = $1', [gig])).rows[0].aiClaimedAt;
    await until('the dispute review', 15, claimed);

    const told = () => secrets.filter((s) => server.output.includes(s));
    check(told().length === 0, 'A normal day logs no names, addresses, codes, tokens, positions or chat text', told());

    // As after a database failover, while connections still reach the old writer
    const before = server.output.length;
    const readOnly = async (on) => {
      await admin.query(`ALTER DATABASE ${DATABASE} SET default_transaction_read_only = ${on}`);
      await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity
        WHERE datname = '${DATABASE}' AND application_name <> 'keep' AND pid <> ${data.processID}`);
      await sleep(300);
    };
    await readOnly('on');
    const lost = `bring it to flat 7 wombat${tag}`;
    secrets.push(lost);
    const refused = [
      await chat.timeout(10_000).emitWithAck('send_message', { orderId: gig, message: lost }),
      await benAt.timeout(10_000).emitWithAck('update_location', { latitude: LAT, longitude: LNG }),
    ];
    const posted = `Feed the parrot at flat ${tag}`;
    secrets.push(posted);
    refused.push((await api('POST', '/orders', { token: ann.token, body: { title: posted, rewardAmount: 20, latitude: LAT, longitude: LNG } })).body);
    await sleep(300);
    await readOnly('off');
    const during = server.output.slice(before);
    const leaked = secrets.filter((s) => during.includes(s));
    check(
      refused.every((r) => r.error || r.statusCode === 500) && leaked.length === 0,
      'A database that refuses writes does not put what people wrote, or where they are, into the log',
      `In the log: ${leaked.join(' | ')}`,
    );

    for (const [name, away] of [['database', db], ['redis', redis]]) {
      away.cut();
      const [shallow, ready] = [await api('GET', '/health'), await api('GET', '/health/deep')];
      check(
        shallow.status === 200 && ready.status === 503 && ready.body.checks?.[name]?.status === 'error',
        `Without ${name}: alive, and /health/deep says 503 and why`,
        JSON.stringify([shallow.status, ready.status, ready.body]),
      );
      away.restore();
      const back = await until(`${name} back`, 30, async () => (await api('GET', '/health/deep')).status === 200).catch(() => false);
      check(back, `It recovers by itself when ${name} is back`);
    }

    // SIGTERM with sockets open, a review in flight and a request waiting for a locked gig
    const other = await paidGig(`Water the ferns ${tag}`);
    check(!!(await claimed()), 'The model has not answered: the review is still under way');
    const reasons = [];
    sockets.forEach((s) => s.on('disconnect', (reason) => reasons.push(reason)));
    const lock = new Client({ ...PG, database: DATABASE, application_name: 'keep' });
    await lock.connect();
    await lock.query('BEGIN');
    await lock.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [other]);
    const waiting = api('POST', `/orders/${other}/accept`, { token: ben.token }).catch((e) => ({ status: e.message }));
    await sleep(500);
    const stopping = Date.now();
    server.kill('SIGTERM');
    await sleep(1500);
    await lock.query('COMMIT');
    await lock.end();
    const answer = await waiting;
    const exit = await finished(server, 35);
    check(exit === 0 && Date.now() - stopping < 30_000, 'SIGTERM: it leaves cleanly before ECS kills it (30 s)', `exit ${exit}, ${server.output.slice(-600)}`);
    check(answer.status === 201, 'A request under way at SIGTERM is finished', JSON.stringify(answer));
    check((await claimed()) === null, 'A review under way at SIGTERM is left for the next server');
    check(reasons.length === 2 && !reasons.includes('io server disconnect'), 'Phones see a lost connection, so they connect again by themselves', reasons);

    // What the team mail tells the operator to run, as a one-off task
    const count = mails().length;
    const script = inImage(['dist/scripts/resolve-dispute.js', gig, 'refund'], env);
    const scriptExit = await finished(script);
    check(scriptExit === 0 && /CANCELLED, payment REFUNDED/.test(script.output), 'resolve-dispute runs in the image and settles the gig', script.output.slice(-600));
    check(mails().length === count + 2, 'Its mail to the two of them is sent before it exits', mails().length - count);
    const scriptLeaks = secrets.filter((s) => script.output.includes(s));
    check(scriptLeaks.length === 0, 'and logs nothing personal', scriptLeaks);
    const unknown = inImage(['dist/scripts/resolve-dispute.js', randomUUID(), 'refund'], env);
    check((await finished(unknown)) === 1, 'For a gig that does not exist it exits 1');
  } finally {
    sockets.forEach((s) => s.close());
    for (const child of processes) child.kill('SIGKILL');
    await data?.end().catch(() => undefined);
    db?.close();
    redis?.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`);
    await admin.end();
  }
}

main()
  .catch((error) => {
    failures++;
    console.error('❌ Stopped:', error.stack);
  })
  .finally(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
    console.log(failures ? `\n❌ ${failures} checks failed` : '\n✅ All checks passed');
    process.exit(failures ? 1 : 0);
  });
