/**
 * WebSocket transport regression test.
 *
 * Context: the mobile client used to hardcode `transports: ['websocket']`. Behind the
 * production ALB any websocket upgrade hiccup left the client with no fallback, so it
 * entered a permanent "transport error" reconnect loop. The fix was to allow polling
 * as a fallback: `transports: ['websocket', 'polling']`.
 *
 * This test connects to the target API with the fixed transport list and verifies:
 *   1. the socket connects at all;
 *   2. which transport it settles on (should upgrade to websocket);
 *   3. that it stays connected for HOLD_MS with zero disconnects / reconnect attempts
 *      (i.e. no "transport error" loop);
 *   4. that a location update round-trips over the socket.
 *
 * Usage:
 *   node test-websocket-transports.js [apiUrl]
 * Defaults to the local server. Pointing it at production creates a real account
 * there, so delete that account afterwards (DELETE /users/me).
 */

const axios = require('axios');
const { io } = require('socket.io-client');

const API_URL = process.argv[2] || process.env.BASE_URL || 'http://localhost:3000';
const HOLD_MS = 40000; // longer than the gateway's 25s pingInterval, so we cover a ping cycle
const CONNECT_TIMEOUT_MS = 20000;

const timestamp = Date.now();
const testUser = {
  email: `ws_transport_${timestamp}@test.com`,
  password: 'Password123',
  name: 'WS Transport Test',
};

function log(...args) {
  console.log(...args);
}

async function getToken() {
  const res = await axios.post(`${API_URL}/auth/register`, testUser);
  const token = res.data.access_token || res.data.token || res.data.accessToken;
  if (!token) {
    throw new Error(`No token in register response: ${JSON.stringify(res.data)}`);
  }
  return token;
}

/**
 * Connect with the given transport list and observe the socket for HOLD_MS.
 * Resolves with a summary of what happened.
 */
function observeSocket(token, transports, label) {
  return new Promise((resolve) => {
    const stats = {
      label,
      transports,
      connected: false,
      finalTransport: null,
      upgrades: [],
      disconnects: [],
      connectErrors: [],
      reconnectAttempts: 0,
      locationAck: null,
    };

    const socket = io(API_URL, {
      auth: { token },
      transports,
      reconnection: true,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      reconnectionAttempts: 5,
    });

    // Set just before we close the socket ourselves, so the resulting
    // "io client disconnect" is not counted as an unexpected drop.
    let closing = false;

    const finish = () => {
      stats.finalTransport = socket.io?.engine?.transport?.name ?? null;
      closing = true;
      socket.close();
      resolve(stats);
    };

    const connectTimer = setTimeout(() => {
      if (!stats.connected) {
        log(`  [${label}] never connected within ${CONNECT_TIMEOUT_MS}ms`);
        finish();
      }
    }, CONNECT_TIMEOUT_MS);

    socket.on('connect', () => {
      stats.connected = true;
      clearTimeout(connectTimer);
      const t = socket.io.engine.transport.name;
      log(`  [${label}] connected on "${t}" (id ${socket.id})`);

      socket.io.engine.on('upgrade', (transport) => {
        stats.upgrades.push(transport.name);
        log(`  [${label}] upgraded to "${transport.name}"`);
      });

      // Exercise a real gateway event over the socket.
      socket.emit(
        'update_location',
        { latitude: 42.2776, longitude: -83.7382 },
        (ack) => {
          stats.locationAck = ack;
          log(`  [${label}] updateLocation ack: ${JSON.stringify(ack)}`);
        },
      );

      log(`  [${label}] holding connection for ${HOLD_MS / 1000}s...`);
      setTimeout(finish, HOLD_MS);
    });

    socket.on('connect_error', (err) => {
      stats.connectErrors.push(err.message);
      log(`  [${label}] connect_error: ${err.message}`);
    });

    socket.on('disconnect', (reason) => {
      if (closing) return; // our own teardown, not a dropped connection
      stats.disconnects.push(reason);
      log(`  [${label}] disconnect: ${reason}`);
    });

    socket.io.on('reconnect_attempt', (n) => {
      stats.reconnectAttempts = n;
      log(`  [${label}] reconnect_attempt ${n}`);
    });
  });
}

(async () => {
  log(`Target: ${API_URL}`);
  log(`Registering throwaway user ${testUser.email}...`);
  const token = await getToken();
  log('Got JWT.\n');

  log('--- A: websocket only (the OLD, broken client config) ---');
  const before = await observeSocket(token, ['websocket'], 'websocket-only');

  log('\n--- B: websocket + polling (the FIXED client config) ---');
  const after = await observeSocket(token, ['websocket', 'polling'], 'ws+polling');

  const verdict = (s) => {
    const stable =
      s.connected &&
      s.disconnects.length === 0 &&
      s.reconnectAttempts === 0 &&
      s.connectErrors.length === 0;
    return stable ? 'STABLE' : s.connected ? 'CONNECTED BUT UNSTABLE' : 'FAILED TO CONNECT';
  };

  log('\n================ SUMMARY ================');
  for (const s of [before, after]) {
    log(`${s.label.padEnd(16)} [${s.transports.join(', ')}]`);
    log(`  verdict           : ${verdict(s)}`);
    log(`  final transport   : ${s.finalTransport}`);
    log(`  upgrades          : ${s.upgrades.join(' -> ') || '(none)'}`);
    log(`  connect_errors    : ${s.connectErrors.length} ${JSON.stringify(s.connectErrors)}`);
    log(`  disconnects       : ${s.disconnects.length} ${JSON.stringify(s.disconnects)}`);
    log(`  reconnect_attempts: ${s.reconnectAttempts}`);
    log(`  location ack      : ${JSON.stringify(s.locationAck)}`);
  }
  log('=========================================');

  process.exit(after.connected && after.disconnects.length === 0 ? 0 : 1);
})().catch((err) => {
  console.error('Test failed:', err.response?.data || err.message);
  process.exit(1);
});
