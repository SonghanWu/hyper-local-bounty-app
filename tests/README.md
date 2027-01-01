# Automated Tests

## Overview

Comprehensive automated tests for all phases of the hyper-local bounty app.

## Which tests are where

| What | Where | Run |
|---|---|---|
| Backend units: Stripe requests, webhook signatures, fees, content filter | `backend/src/**/*.spec.ts` | `cd backend && npm test` |
| Money flows on a real database: payouts, chargebacks, disputes, notifications | `backend/test/*.e2e-spec.ts` | `cd backend && npm run test:e2e` |
| Every field at its limits, every state of a gig × every person × every action, logins, flooding, sockets | `backend/test/{input-validation,order-states,security,sockets}.e2e-spec.ts` | same |
| Random weeks of gigs with the books checked after every step; demo, blocked and deleted accounts on every way two people can meet | `backend/test/{money-journeys,isolation}.e2e-spec.ts` | same |
| AI agents that write gigs: what a key can and can't do, limits, the MCP tools ([docs](../docs/agents.md)) | `backend/test/agents.e2e-spec.ts` | same |
| App: payments, every screen × every way a request can fail, sessions, store permissions | `mobile/__tests__` | `cd mobile && npm test` |
| Click-through: two people tapping through whole gigs in the real app, against a real backend | `mobile/flows` ([how it works](../mobile/flows/README.md)) | `cd mobile && npm run test:flows` |
| Website: links, promises against the source, fit on a phone (the last needs Playwright, else skipped) | `tests/test-website.js` | `node tests/test-website.js` |
| Website: every claim against the code, small phones, large text, keyboard, contrast | `tests/test-website-truth.js` | `node tests/test-website-truth.js` |
| Website: words cut off at the bottom, crowded tap targets, errors and other hosts (needs Playwright, not in CI) | `tests/test-website-look.js` | `node tests/test-website-look.js` |
| What is shipped: the production image with its settings, start and stop, personal data in logs, deploy steps | `tests/test-production-shape.js` | `node tests/test-production-shape.js` |
| HTTP and socket tests against a running server | `tests/*.js` (this folder) | see below |

CI runs all of them but `test-website-look.js` on every pull request, the last group in both payment modes.
`npm run test:e2e` needs PostgreSQL and Redis on localhost and recreates its own
`bounty_e2e_test` database each time. To run
several at once, give each its own `E2E_LANE=<name>` and its own Redis with `REDIS_PORT`. Stripe, Bedrock, email and push are always
stand-ins, so none of these tests can move real money.

## What needs a real phone

Frame rate, battery and heat, real calls and SMS, switching between Wi-Fi and mobile data,
push delivery, the camera notch and hinge of a foldable, and installing over an old store build.
The simulated versions of these (dropped connections, a killed app, old saved data) are in
`mobile/flows`.

## Load test

`tests/load` fills a separate local database with a year of data and measures how the server
copes. It refuses any host but localhost. Not part of CI, because shared runners are too uneven
to compare numbers.

```bash
createdb bounty_load                     # then run the migrations with DB_DATABASE=bounty_load
psql -d bounty_load -f tests/load/seed.sql
# server: DB_DATABASE=bounty_load NODE_ENV=test RATE_LIMITS=off JWT_SECRET=load PAYMENTS_MODE=stripe STRIPE_FAKE=true
#         EXPO_BASE_URL=http://127.0.0.1:3999
JWT_SECRET=load node tests/load/load-test.js              # everything but chatpush
JWT_SECRET=load SOCKETS=3000 node tests/load/load-test.js location chat
JWT_SECRET=load SOCKETS=300 node tests/load/load-test.js reconnect
JWT_SECRET=load SECONDS=30 node tests/load/load-test.js longchat chatpush
```

`reconnect` is everyone coming back at once after a deploy, `longchat` opens a chat with 20,000
messages while others use the app, and `chatpush` checks that pushes keep up with 200 busy chats
when the push service takes 300 ms. `chatpush` needs the `EXPO_BASE_URL` above; without it the
server calls the real Expo.

## Prerequisites

- Backend server running on `http://localhost:3000`
- PostgreSQL container (`bounty-postgres`) running
- Redis container (`bounty-redis`) running

**No manual user setup required** - all tests create unique test users automatically.

## Running Tests

### Run All Tests
```bash
# From project root
bash tests/run-all-tests.sh
```

This needs a server in the default virtual-credit mode.

### Stripe mode
`run-all-tests.sh` covers virtual credits. For the Stripe flow, start the server with
`PAYMENTS_MODE=stripe STRIPE_FAKE=true AI_DISPUTES=fake CANCEL_SWEEP_SECONDS=3 MAIL_DRIVER=log TEST_AUTO_VERIFY_DOMAIN=test.com`, then:
```bash
export AI_DISPUTES=fake CANCEL_SWEEP_SECONDS=3
node tests/test-stripe-payments.js
node tests/test-security-edge-cases.js
```

### Run Individual Tests

You can run any test individually:

```bash
node tests/test-logout-push-notifications.js
node tests/test-location-persistence.js
node tests/test-phase3-orders.js
node tests/test-wallet-system.js
node tests/test-user-profile.js
```

## Test Suites

### Phase 2: Location Tracking

#### Test 1: Logout Push Notification Control
**File:** `test-logout-push-notifications.js`

**What it tests:**
- `pushNotificationsEnabled` is `true` after login
- Logout event sets `pushNotificationsEnabled` to `false`
- User won't receive push notifications after logout

**Why it matters:** Privacy + UX - logged out users shouldn't receive push notifications.

#### Test 3: Location Persistence
**File:** `test-location-persistence.js`

**What it tests:**
- Location written to PostgreSQL
- It persists after disconnect
- Supports push notifications based on last known location

**Why it matters:** People hear of gigs near where they last opened the app.

---

### Phase 3: Order Lifecycle

#### Test 4: Order CRUD and Lifecycle
**File:** `test-phase3-orders.js`

**What it tests:**
1. **Create Order**: Requester posts an order with location and reward
2. **Nearby Order Discovery**: Helper finds orders within radius
3. **Accept Order**: Helper accepts pending order (concurrency-safe)
4. **Race Condition Prevention**: Second helper cannot accept same order
5. **Complete Order**: Requester marks order as completed
6. **Order History**: Users can view their order history

**Why it matters:** Core business logic - order lifecycle must be robust with proper concurrency control.

**Key features tested:**
- Order status transitions (PENDING → ACCEPTED → COMPLETED)
- Geographic queries (ST_Distance with PostGIS)
- Pessimistic locking to prevent double-acceptance
- Authorization (only requester can complete, only non-requesters can accept)

---

### Phase 4: Virtual Wallet System

#### Test 5: Virtual Wallet System
**File:** `test-wallet-system.js`

**What it tests:**
1. **Initial Balance**: New users start with $100
2. **Manual Transfer**: Transfer $10 from Alice to Bob
   - Alice: $100 → $90 (sent $10)
   - Bob: $100 → $109 (received $9 after 10% platform fee)
3. **Transaction History**: Both users have transaction records
4. **Order Completion Payment**: Payment automatically triggered on order completion
   - Alice posts $5 order → Bob accepts → Alice completes
   - Alice: $90 → $85 (paid $5)
   - Bob: $109 → $113.5 (received $4.5 after fee)
5. **Insufficient Balance Check**: Cannot post order if balance < reward amount
6. **Platform Fee Tracking**: Platform fee transactions recorded (filtered in frontend)

**Why it matters:** Financial transactions must be atomic, accurate, and prevent race conditions.

**Key features tested:**
- Pessimistic locking (`SELECT FOR UPDATE`) for atomic transfers
- Platform fee calculation (10% deducted)
- Transaction types (TRANSFER, PLATFORM_FEE)
- Balance validation before order posting
- Decimal precision handling

#### Test 6: User Profile Update
**File:** `test-user-profile.js`

**What it tests:**
1. **Get Profile**: Retrieve current user profile
2. **Update Name**: Change username successfully
3. **Update Password**: Change password with correct current password
4. **Wrong Password Rejection**: Update fails with incorrect current password
5. **Timestamp Tracking**: `updated_at` changes after update

**Why it matters:** User data management with proper authentication and timestamp tracking.

**Key features tested:**
- Password verification (bcrypt)
- `updated_at` automatic timestamp update
- Email read-only protection (frontend enforced)

---

## Test Results

All tests output clear pass/fail status:

```
✅ TEST PASSED
```

```
❌ FAIL: [Failure reason]
```

## Troubleshooting

### "Request failed with status code 409"
This usually means duplicate email or phone.
- **Solution**: Tests now generate unique emails and phones using timestamps
- If still failing, check backend logs for the actual conflict field

### "WebSocket connection error"
- Verify backend server is running: `curl http://localhost:3000/health`
- Check WebSocket gateway is loaded in backend

### "docker exec" error
Verify Docker containers are running:
```bash
docker ps | grep bounty
```
Should see `bounty-postgres` and `bounty-redis`.

### "Insufficient balance" in wallet tests
This is expected in Test 5 step 5 - it tests that orders are rejected when balance is too low.

### Tests pass but data persists
Tests create new users with unique timestamps, so repeated runs won't conflict. Old test data in database is harmless.

## Adding New Tests

To add a new test:

1. **Create test file** in `tests/` directory:
```javascript
const axios = require('axios');

const BASE_URL = 'http://localhost:3000';

async function runTests() {
  console.log('🧪 Starting [Feature] Tests...\n');

  try {
    // Test implementation

    console.log('🎉 All [Feature] Tests Completed!\n');
  } catch (error) {
    console.error('❌ Test failed:', error.response?.data || error.message);
    throw error;
  }
}

runTests()
  .then(() => {
    console.log('\n✅ All tests passed!');
    process.exit(0);
  })
  .catch((error) => {
    console.error('\n❌ Tests failed:', error.message);
    process.exit(1);
  });
```

2. **Add to `run-all-tests.sh`**:
```bash
sleep 2

echo -e "${YELLOW}Test N: [Description]${NC}"
node tests/test-[feature-name].js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test N PASSED${NC}\n"
else
  echo -e "${RED}❌ Test N FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi
```

## Notes

- Tests use **real database and Redis** (not mocked)
- Tests **auto-generate unique users** with timestamps
- **Safe to run multiple times** without cleanup
- **Run before committing** to ensure no regressions
- Tests are **independent** - can run individually or all together
