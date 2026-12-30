/**
 * Load test against a LOCAL server and a database filled by seed.sql.
 * It refuses any other host: production has real users and real payments.
 *
 *   JWT_SECRET=... node tests/load/load-test.js [scenario ...]
 *
 * See tests/README.md for the setup. SECONDS and SOCKETS change the size.
 *
 * Without names it runs every scenario except chatpush. Special moments:
 *   reconnect  SOCKETS phones come back within one second, as after a deploy
 *   longchat   open a chat with 20,000 messages while others use the app
 *   chatpush   200 busy chats with a push service that takes 300 ms: do the
 *              pushes keep up? The server must run with
 *              EXPO_BASE_URL=http://127.0.0.1:3999, or it calls the real Expo.
 */
const http = require('http');
const { createHash, createHmac } = require('crypto');
const { gunzipSync } = require('zlib');
const io = require('socket.io-client');

const BASE_URL = process.env.BASE_URL || 'http://localhost:3000';
const SECONDS = Number(process.env.SECONDS || 8);
const SOCKETS = Number(process.env.SOCKETS || 1000);
const url = new URL(BASE_URL);
if (!['localhost', '127.0.0.1'].includes(url.hostname)) {
  console.error(`Refusing to load test ${url.hostname}: local servers only.`);
  process.exit(1);
}
if (!process.env.JWT_SECRET) {
  console.error('Set JWT_SECRET to the value the server uses.');
  process.exit(1);
}

// Same ids as pg_temp.uid() in seed.sql
const uuid = (seed) =>
  createHash('md5')
    .update(seed)
    .digest('hex')
    .replace(/(.{8})(.{4}).(.{3}).(.{3})(.{12})/, '$1-$2-4$3-8$4-$5');
const b64 = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
function token(n) {
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: uuid(`user${n}`), iat: now, exp: now + 3600 })}`;
  return `${body}.${createHmac('sha256', process.env.JWT_SECRET).update(body).digest('base64url')}`;
}
const pick = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const place = () => ({ latitude: 40.6 + Math.random() * 0.25, longitude: -74.1 + Math.random() * 0.3 });

const agent = new http.Agent({ keepAlive: true, maxSockets: Infinity });
function call(method, path, user, body) {
  return new Promise((resolve) => {
    const data = body && JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json' };
    if (data) headers['Content-Length'] = Buffer.byteLength(data);
    if (user) headers.Authorization = `Bearer ${token(user)}`;
    const req = http.request({ host: url.hostname, port: url.port, method, path, agent, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('error', () => resolve({ status: 0, body: Buffer.alloc(0) }));
    req.end(data);
  });
}

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? NaN;
let failed = false;
function report(name, times, seconds, errors, extra = '') {
  times.sort((a, b) => a - b);
  const ms = (q) => `${quantile(times, q).toFixed(0)} ms`.padStart(8);
  if (errors) failed = true;
  console.log(
    `${name.padEnd(34)}${(times.length / seconds).toFixed(0).padStart(6)}/s  p50${ms(0.5)}  p95${ms(0.95)}  p99${ms(0.99)}  errors ${errors} ${extra}`,
  );
}

/** `workers` clients that each send the next request as soon as the last one answers. */
async function closedLoop(name, workers, makeRequest) {
  const times = [];
  const statuses = {};
  let bytes = 0;
  const start = Date.now();
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (Date.now() - start < SECONDS * 1000) {
        const [method, path, user, body] = makeRequest();
        const t = performance.now();
        const r = await call(method, path, user, body);
        times.push(performance.now() - t);
        bytes += r.body.length;
        statuses[r.status] = (statuses[r.status] ?? 0) + 1;
      }
    }),
  );
  const errors = Object.entries(statuses).reduce((n, [s, c]) => n + (s >= 200 && s < 300 ? 0 : c), 0);
  const bad = errors ? JSON.stringify(statuses) : '';
  report(name, times, (Date.now() - start) / 1000, errors, `${(bytes / times.length / 1024).toFixed(1)} KB ${bad}`);
}

const nearby = (radius) => () => {
  const p = place();
  return ['GET', `/orders/nearby?latitude=${p.latitude}&longitude=${p.longitude}&radius=${radius}`, pick(1, 50000)];
};

function connect(namespace, user) {
  return new Promise((resolve, reject) => {
    const s = io(`${BASE_URL}${namespace}`, {
      auth: { token: token(user) },
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
    });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}
const emit = (s, event, data) => s.timeout(10000).emitWithAck(event, data).catch(() => ({ error: 'timeout' }));

/** Opens sockets 50 at a time, as phones would, not in one instant. */
async function connectAll(namespace, users) {
  const sockets = [];
  for (let i = 0; i < users.length; i += 50) {
    sockets.push(...(await Promise.all(users.slice(i, i + 50).map((u) => connect(namespace, u)))));
  }
  return sockets;
}

/** A push service on this machine that takes a while to answer, like the real one. */
function fakeExpo(delayMs) {
  const seen = { pushes: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const messages = [].concat(JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw));
      setTimeout(() => {
        seen.pushes += messages.length;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ data: messages.map(() => ({ status: 'ok', id: 'load' })) }));
      }, delayMs);
    });
  });
  return new Promise((resolve) => server.listen(3999, '127.0.0.1', () => resolve(seen)));
}

const scenarios = {
  reconnect: async () => {
    const times = [];
    let errors = 0;
    const sockets = [];
    const start = performance.now();
    await Promise.all(
      Array.from({ length: SOCKETS }, async (_, i) => {
        await new Promise((r) => setTimeout(r, Math.random() * 1000));
        const user = 1 + i;
        const [s, chat] = await Promise.all([connect('', user), connect('/chat', user)]);
        sockets.push(s, chat);
        const p = place();
        const results = await Promise.all([
          emit(s, 'update_location', p),
          call('GET', '/auth/me', user),
          call('GET', `/orders/nearby?latitude=${p.latitude}&longitude=${p.longitude}&radius=2000`, user),
          call('GET', '/orders/my-orders', user),
        ]);
        if (!results[0].success || results.slice(1).some((r) => r.status !== 200)) errors++;
        times.push(performance.now() - start);
      }),
    );
    report(`back after deploy, ${SOCKETS} people`, times, (performance.now() - start) / 1000, errors, '(time until ready)');
    sockets.forEach((s) => s.disconnect());
  },
  longchat: async () => {
    // Order 6999 of seed.sql has 20,000 old messages
    const path = `/chat/${uuid('order6999')}/messages`;
    await closedLoop('open a 20,000-message chat, 1', 1, () => ['GET', path, 7000]);
    await Promise.all([
      closedLoop('open a 20,000-message chat, 20', 20, () => ['GET', path, 7000]),
      closedLoop('  meanwhile GET /users/me', 5, () => ['GET', '/users/me', pick(1, 50000)]),
    ]);
  },
  chatpush: async () => {
    const expo = await fakeExpo(300);
    const orders = Array.from({ length: 200 }, (_, i) => 5001 + i);
    const phone = (n) => ({ expoPushToken: `ExponentPushToken[load${n}]` });
    const helper = (n) => 25001 + (n % 25000);
    await Promise.all(orders.map((n) => call('POST', '/users/push-token', helper(n), phone(n))));
    const sockets = await connectAll('/chat', orders.map((n) => 1 + (n % 25000)));
    let sent = 0;
    let errors = 0;
    const start = Date.now();
    await Promise.all(
      orders.map(async (n, i) => {
        while (Date.now() - start < SECONDS * 1000) {
          const r = await emit(sockets[i], 'send_message', { orderId: uuid(`order${n}`), message: 'On my way' });
          if (r.success) sent++;
          else errors++;
          await new Promise((r) => setTimeout(r, 5000));
        }
      }),
    );
    await new Promise((r) => setTimeout(r, 2000));
    const late = sent - expo.pushes;
    // 2 seconds is plenty for one push, so anything still missing is waiting in a queue
    if (errors || late > sent * 0.05) failed = true;
    console.log(`chat pushes: ${sent} messages, ${expo.pushes} pushed 2 s later, ${late} still waiting, errors ${errors}`);
    await Promise.all(orders.map((n) => call('POST', '/auth/forget-phone', helper(n), phone(n))));
    sockets.forEach((s) => s.disconnect());
  },
  profile: () => closedLoop('GET /users/me, 50 clients', 50, () => ['GET', '/users/me', pick(1, 50000)]),
  nearby: async () => {
    await closedLoop('nearby 2 km, 50 clients', 50, nearby(2000));
    await closedLoop('nearby 10 km, 50 clients', 50, nearby(10000));
    await closedLoop('nearby 50 km, 10 clients', 10, nearby(50000));
  },
  myorders: async () => {
    await closedLoop('my-orders, 50 clients', 50, () => ['GET', '/orders/my-orders', pick(1, 50000)]);
  },
  post: () =>
    closedLoop('post a task, 50 clients', 50, () => [
      'POST',
      '/orders',
      pick(1, 25000),
      { title: 'Load test task', rewardAmount: 20, ...place() },
    ]),
  chatHistory: () =>
    closedLoop('chat history, 50 clients', 50, () => {
      const n = pick(5001, 7000);
      return ['GET', `/chat/${uuid(`order${n}`)}/messages`, 1 + (n % 25000)];
    }),
  signup: () => {
    let n = 0;
    const run = Date.now();
    return closedLoop('sign up, 20 clients', 20, () => [
      'POST',
      '/auth/register',
      null,
      { email: `signup_${run}_${n++}@test.com`, password: 'Password123', name: 'New' },
    ]);
  },
  race: async () => {
    // 40 helpers go for the same task, for 50 tasks at once
    const times = [];
    let wrong = 0;
    let accepted = 0;
    const start = Date.now();
    const first = pick(1, 4900);
    await Promise.all(
      Array.from({ length: 50 }, async (_, i) => {
        const id = uuid(`order${first + i}`);
        const results = await Promise.all(
          Array.from({ length: 40 }, async () => {
            const t = performance.now();
            const r = await call('POST', `/orders/${id}/accept`, pick(25001, 50000));
            times.push(performance.now() - t);
            return r.status;
          }),
        );
        const wins = results.filter((s) => s < 300 && s > 0).length;
        accepted += wins;
        // 0 wins is fine if an earlier run already took this task
        // Losing the race is a 400; anything else means the test itself didn't work
        if (wins > 1 || results.some((s) => s !== 400 && !(s > 0 && s < 300))) wrong++;
      }),
    );
    report('accept race, 50 tasks x 40', times, (Date.now() - start) / 1000, wrong, `${accepted} accepted`);
  },
  location: async () => {
    const users = Array.from({ length: SOCKETS }, (_, i) => 1 + i);
    const t0 = Date.now();
    const sockets = await connectAll('', users);
    console.log(`${SOCKETS} phones online after ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    const times = [];
    let errors = 0;
    const start = Date.now();
    // Each phone reports its position every 5 s, spread out
    await Promise.all(
      sockets.map(async (s) => {
        await new Promise((r) => setTimeout(r, Math.random() * 5000));
        while (Date.now() - start < SECONDS * 1000) {
          const t = performance.now();
          const r = await emit(s, 'update_location', place());
          times.push(performance.now() - t);
          if (!r.success) errors++;
          await new Promise((r) => setTimeout(r, 5000));
        }
      }),
    );
    report(`location, ${SOCKETS} phones`, times, (Date.now() - start) / 1000, errors);
    sockets.forEach((s) => s.disconnect());
  },
  chat: async () => {
    // 200 conversations, both people online, everyone sends once a second
    const orders = Array.from({ length: 200 }, (_, i) => 5001 + i);
    const requesters = await connectAll('/chat', orders.map((n) => 1 + (n % 25000)));
    const helpers = await connectAll('/chat', orders.map((n) => 25001 + (n % 25000)));
    const sent = new Map();
    const delivery = [];
    let errors = 0;
    await Promise.all(
      orders.flatMap((n, i) =>
        [requesters[i], helpers[i]].map(async (s) => {
          s.on('new_message', (m) => {
            const t = sent.get(m.message);
            if (t && t.from !== s) {
              delivery.push(performance.now() - t.at);
              sent.delete(m.message);
            }
          });
          if (!(await emit(s, 'join_chat', { orderId: uuid(`order${n}`) })).success) errors++;
        }),
      ),
    );
    const start = Date.now();
    let seq = 0;
    await Promise.all(
      orders.flatMap((n, i) =>
        [requesters[i], helpers[i]].map(async (s) => {
          await new Promise((r) => setTimeout(r, Math.random() * 1000));
          while (Date.now() - start < SECONDS * 1000) {
            const message = `message ${seq++}`;
            sent.set(message, { from: s, at: performance.now() });
            if (!(await emit(s, 'send_message', { orderId: uuid(`order${n}`), message })).success) errors++;
            await new Promise((r) => setTimeout(r, 1000));
          }
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 1000));
    report('chat delivery, 200 conversations', delivery, (Date.now() - start) / 1000, errors + sent.size, sent.size ? `(${sent.size} lost)` : '');
    [...requesters, ...helpers].forEach((s) => s.disconnect());
  },
};

(async () => {
  const names = process.argv.slice(2);
  for (const name of names.length ? names : Object.keys(scenarios).filter((n) => n !== 'chatpush')) {
    if (!scenarios[name]) throw new Error(`Unknown scenario ${name}. Choose from ${Object.keys(scenarios).join(', ')}`);
    await scenarios[name]();
  }
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
