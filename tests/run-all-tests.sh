#!/bin/bash

echo "🧪 Running all tests..."
echo "=================================="
echo ""

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

FAILED=0

# Test 0: Health endpoints (liveness stays shallow, readiness touches deps)
echo -e "${YELLOW}Test 0: Health endpoints${NC}"
node tests/test-health-endpoints.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 0 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 0 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

sleep 2

# Test 1: Logout disables push notifications
echo -e "${YELLOW}Test 1: Logout disables push notifications${NC}"
node tests/test-logout-push-notifications.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 1 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 1 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

sleep 2

# Test 3: Location persistence
echo -e "${YELLOW}Test 3: Location persistence${NC}"
node tests/test-location-persistence.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 3 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 3 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

sleep 2

# Test 4: Phase 3 Orders
echo -e "${YELLOW}Test 4: Phase 3 - Order CRUD and lifecycle${NC}"
node tests/test-phase3-orders.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 4 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 4 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

sleep 2

# Test 5: Wallet System
echo -e "${YELLOW}Test 5: Phase 4 - Virtual Wallet System${NC}"
node tests/test-wallet-system.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 5 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 5 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

sleep 2

# Test 6: User Profile
echo -e "${YELLOW}Test 6: User Profile Update${NC}"
node tests/test-user-profile.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 6 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 6 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

sleep 2

# Test 7: Phase 5 Chat
echo -e "${YELLOW}Test 7: Phase 5 - Real-time Chat System${NC}"
node tests/test-phase5-chat.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 7 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 7 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

sleep 2

# Test 8: Payment escrow
echo -e "${YELLOW}Test 8: Payment escrow (hold, refund, no double pay)${NC}"
node tests/test-payment-escrow.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 8 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 8 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

# Test 9: Trust & safety
echo -e "${YELLOW}Test 9: Trust & safety (content filter, reports, blocks, account deletion)${NC}"
node tests/test-trust-safety.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 9 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 9 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

# Test 10: Email verification
echo -e "${YELLOW}Test 10: Email verification (6-digit codes)${NC}"
node tests/test-email-verification.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 10 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 10 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

# Test 11: Stripe payments (runs only when the server uses PAYMENTS_MODE=stripe STRIPE_FAKE=true)
echo -e "${YELLOW}Test 11: Stripe payments (fake gateway)${NC}"
node tests/test-stripe-payments.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 11 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 11 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

# Test 12: Security and edge cases
echo -e "${YELLOW}Test 12: Security, privacy, concurrency and edge cases${NC}"
node tests/test-security-edge-cases.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 12 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 12 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

# Test 13: Website
echo -e "${YELLOW}Test 13: Website (links, and promises that match the app)${NC}"
node tests/test-website.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 13 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 13 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

# Test 14: Website (every claim true of the code, every visitor served)
echo -e "${YELLOW}Test 14: Website (every claim true of the code, every visitor served)${NC}"
node tests/test-website-truth.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 14 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 14 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

# Test 15: What is shipped (production image, start and stop, logs, deploy steps)
echo -e "${YELLOW}Test 15: What is shipped (production image, start and stop, logs, deploy steps)${NC}"
node tests/test-production-shape.js
if [ $? -eq 0 ]; then
  echo -e "${GREEN}✅ Test 15 PASSED${NC}\n"
else
  echo -e "${RED}❌ Test 15 FAILED${NC}\n"
  FAILED=$((FAILED + 1))
fi

# Summary
echo "=================================="
if [ $FAILED -eq 0 ]; then
  echo -e "${GREEN}✅ All tests passed!${NC}"
  exit 0
else
  echo -e "${RED}❌ $FAILED test(s) failed${NC}"
  exit 1
fi
