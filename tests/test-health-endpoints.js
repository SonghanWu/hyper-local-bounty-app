/**
 * Health endpoint tests.
 *
 * Background: a shallow /health that touched no dependency hid a two-week
 * production outage. The RDS master secret rotates every 7 days and ECS only
 * injects secrets at container start, so a long-running task kept a stale
 * password: every database-backed endpoint returned 500 while /health — and
 * therefore the ALB health check — stayed green the whole time.
 *
 * /health/deep exists so that failure mode is visible. These tests assert the
 * contract monitoring depends on:
 *   - /health stays shallow (200, and it must NOT report dependency state)
 *   - /health/deep reports per-dependency status and 200 when all are reachable
 *
 * Usage: node test-health-endpoints.js [apiUrl]
 */

const axios = require('axios');

const API_URL = process.argv[2] || process.env.API_URL || 'http://localhost:3000';

let failed = 0;

function check(name, condition, detail) {
  if (condition) {
    console.log(`  ✅ ${name}`);
  } else {
    console.log(`  ❌ ${name}${detail ? ` — ${detail}` : ''}`);
    failed++;
  }
}

(async () => {
  console.log(`Target: ${API_URL}\n`);

  console.log('GET /health (liveness, must stay shallow)');
  const shallow = await axios.get(`${API_URL}/health`, {
    validateStatus: () => true,
  });
  check('returns 200', shallow.status === 200, `got ${shallow.status}`);
  check('reports status ok', shallow.data?.status === 'ok');
  check(
    'does not claim to check dependencies',
    shallow.data?.checks === undefined,
    'liveness must not imply dependency health',
  );

  console.log('\nGET /health/deep (readiness, must touch dependencies)');
  const deep = await axios.get(`${API_URL}/health/deep`, {
    validateStatus: () => true,
  });
  console.log(`  response: ${JSON.stringify(deep.data)}`);
  check('returns 200 when dependencies are reachable', deep.status === 200, `got ${deep.status}`);
  check('reports database status', deep.data?.checks?.database?.status === 'ok');
  check('reports redis status', deep.data?.checks?.redis?.status === 'ok');

  console.log('');
  if (failed > 0) {
    console.log(`${failed} check(s) failed`);
    process.exit(1);
  }
  console.log('All health endpoint checks passed');
})().catch((err) => {
  console.error('Test failed:', err.response?.data || err.message);
  process.exit(1);
});
