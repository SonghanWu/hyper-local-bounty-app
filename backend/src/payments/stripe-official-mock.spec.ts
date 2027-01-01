import Stripe from 'stripe';
import { StripeGateway } from './stripe-gateway';

/**
 * The real gateway against Stripe's official mock, which refuses parameters and
 * paths that are not in Stripe's OpenAPI definition. It is a separate program,
 * so this is skipped without it. To run:
 *   get stripe-mock from https://github.com/stripe/stripe-mock/releases
 *   ./stripe-mock -http-addr 127.0.0.1:12111 -https-addr 127.0.0.1:12112
 *   STRIPE_MOCK_URL=http://127.0.0.1:12111 npx jest stripe-official-mock
 */
const url = process.env.STRIPE_MOCK_URL;
const suite = url ? describe : describe.skip;

suite('StripeGateway against stripe-mock', () => {
  let gateway: StripeGateway;
  let stripe: Stripe;
  const text = expect.stringMatching(/./);

  beforeAll(() => {
    const { hostname, port } = new URL(url);
    stripe = new Stripe('sk_test_123', { host: hostname, port: Number(port), protocol: 'http', maxNetworkRetries: 0 });
    gateway = new StripeGateway('sk_test_123', 'whsec_123');
    (gateway as any).stripe = stripe;
  });

  it('does refuse an unknown parameter', async () => {
    await expect(stripe.customers.create({ no_such_param: 1 } as any)).rejects.toThrow(/validation/i);
  });

  it('customers and ephemeral keys', async () => {
    const customer = await gateway.createCustomer('a@example.com', 'A', 'u1');
    expect(customer).toEqual(text);
    await expect(gateway.createCustomer(null, 'A', 'u1')).resolves.toEqual(text);
    // Only accepted or not: the mock's fixture lacks the secret that Stripe sends on creation
    await expect(gateway.createEphemeralKey(customer)).resolves.toBeUndefined();
  });

  it('payment intents', async () => {
    const args = { amountCents: 2000, customerId: 'cus_1', orderId: 'o1', requesterId: 'u1' };
    await expect(gateway.createPaymentIntent(args)).resolves.toEqual({ id: text, clientSecret: text });
    await expect(gateway.createPaymentIntent({ ...args, insteadOf: 'pi_0' })).resolves.toBeDefined();
    const pi = await gateway.getPaymentIntent('pi_1');
    expect(pi).toMatchObject({ id: text, clientSecret: text, status: text });
    expect(pi.chargeId === null || typeof pi.chargeId === 'string').toBe(true);
    await gateway.cancelPaymentIntent('pi_1');
    await gateway.getLatestChargeId('pi_1');
  });

  it('refunds', async () => {
    await expect(gateway.refundPaymentIntent('pi_1', 'o1')).resolves.toEqual(text);
    expect(typeof (await gateway.isRefunded('pi_1'))).toBe('boolean');
    await gateway.findRefund('pi_1');
  });

  it('transfers and reversals', async () => {
    const args = { amountCents: 1700, destinationAccountId: 'acct_1', sourceChargeId: 'ch_1', orderId: 'o1' };
    await expect(gateway.createTransfer(args)).resolves.toEqual(text);
    await expect(gateway.createTransfer({ ...args, sourceChargeId: null, afterReversalId: 'trr_1' })).resolves.toEqual(text);
    await gateway.findTransfer('o1');
    await gateway.findTransfer('o1', 'trr_1');
    await expect(gateway.reverseTransfer('tr_1', 'o1')).resolves.toEqual(text);
    await gateway.findReversal('tr_1');
  });

  it('balances and payouts of a connected account', async () => {
    await gateway.setManualPayouts('acct_1');
    expect(Number.isInteger(await gateway.getAvailableBalanceCents('acct_1'))).toBe(true);
    await expect(gateway.createPayout('acct_1', 2500, 'monthly-acct_1-2027-01')).resolves.toEqual(text);
    expect(typeof (await gateway.hasPayout('acct_1', 'monthly-'))).toBe('boolean');
    await gateway.findPayoutCents('acct_1', 'monthly-');
  });

  it('connected accounts and their links', async () => {
    await expect(gateway.createExpressAccount('a@example.com', 'u1')).resolves.toEqual(text);
    await expect(gateway.createExpressAccount(null, 'u1')).resolves.toEqual(text);
    await expect(gateway.createAccountLink('acct_1', 'https://example.com/r', 'https://example.com/d')).resolves.toEqual(text);
    await expect(gateway.createDashboardLink('acct_1')).resolves.toEqual(text);
    await expect(gateway.getAccountStatus('acct_1')).resolves.toEqual({
      payoutsEnabled: expect.any(Boolean),
      detailsSubmitted: expect.any(Boolean),
      requirementsDue: expect.any(Boolean),
      transfersOff: expect.any(Boolean),
      // None of both, or one of them: the example account changes with Stripe's version
      review: (await gateway.getAccountStatus('acct_1')).review,
    });
  });
});
