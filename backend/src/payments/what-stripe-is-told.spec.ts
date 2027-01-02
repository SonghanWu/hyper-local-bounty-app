import { StripeGateway } from './stripe-gateway';

/**
 * Every request the server makes, word for word. A field that is lost here
 * moves the wrong money, moves it twice, or leaves a payment nobody can find.
 */
function recorder(answers: Record<string, unknown> = {}) {
  const told: unknown[][] = [];
  const area = (name: string) =>
    new Proxy({}, {
      get: (_, method: string) => async (...args: unknown[]) => {
        told.push([`${name}.${method}`, ...args]);
        return answers[`${name}.${method}`] ?? { id: 'new', data: [], secret: 's', url: 'u', client_secret: 'c' };
      },
    });
  const gateway = new StripeGateway('sk_unit_test', 'whsec_unit_test');
  (gateway as any).stripe = new Proxy({}, { get: (_, name: string) => area(name) });
  return { gateway, told };
}

const byAccount = { stripeAccount: 'acct_1' };

describe('What Stripe is told', () => {
  const calls: Array<[string, (gateway: StripeGateway) => Promise<unknown>, unknown[][]]> = [
    ['a new customer', (g) => g.createCustomer('ann@example.com', 'Ann', 'u1'),
      [['customers.create', { email: 'ann@example.com', name: 'Ann', metadata: { userId: 'u1' } }]]],
    ['a key for the payment sheet', (g) => g.createEphemeralKey('cus_1'),
      [['ephemeralKeys.create', { customer: 'cus_1' }, { apiVersion: expect.any(String) }]]],
    ['a payment', (g) => g.createPaymentIntent({ amountCents: 2000, customerId: 'cus_1', orderId: 'o1', requesterId: 'u1' }),
      [['paymentIntents.create', {
        amount: 2000, currency: 'usd', customer: 'cus_1', automatic_payment_methods: { enabled: true },
        transfer_group: 'order_o1', metadata: { orderId: 'o1', requesterId: 'u1' }, description: 'PinGig task o1',
      }, { idempotencyKey: 'pi-o1' }]]],
    ['a payment called off', (g) => g.cancelPaymentIntent('pi_1'), [['paymentIntents.cancel', 'pi_1']]],
    ['a refund', (g) => g.refundPaymentIntent('pi_1', 'o1'),
      [['refunds.create', { payment_intent: 'pi_1', metadata: { orderId: 'o1' } }, { idempotencyKey: 'refund-o1' }]]],
    ['what was refunded', (g) => g.getRefundedCents('pi_1'), [['refunds.list', { payment_intent: 'pi_1', limit: 100 }]]],
    ['whether there is a refund', (g) => g.findRefund('pi_1'), [['refunds.list', { payment_intent: 'pi_1', limit: 100 }]]],
    ['the share of a helper', (g) => g.createTransfer({ amountCents: 1700, destinationAccountId: 'acct_1', sourceChargeId: 'ch_1', orderId: 'o1' }),
      [['transfers.create', {
        amount: 1700, currency: 'usd', destination: 'acct_1', transfer_group: 'order_o1', source_transaction: 'ch_1', metadata: { orderId: 'o1' },
      }, { idempotencyKey: 'payout-o1-acct_1' }]]],
    ['the same share, paid again after the bank gave it back',
      (g) => g.createTransfer({ amountCents: 1700, destinationAccountId: 'acct_1', sourceChargeId: null, orderId: 'o1', afterReversalId: 'trr_1' }),
      [['transfers.create', {
        amount: 1700, currency: 'usd', destination: 'acct_1', transfer_group: 'order_o1', metadata: { orderId: 'o1', afterReversalId: 'trr_1' },
      }, { idempotencyKey: 'payout-o1-acct_1-trr_1' }]]],
    ['whether the helper was paid', (g) => g.findTransfer('o1'), [['transfers.list', { transfer_group: 'order_o1', limit: 100 }]]],
    ['a share taken back', (g) => g.reverseTransfer('tr_1', 'o1'),
      [['transfers.createReversal', 'tr_1', { metadata: { orderId: 'o1', reason: 'chargeback' } }, { idempotencyKey: 'reversal-tr_1' }]]],
    ['whether it was taken back', (g) => g.findReversal('tr_1'), [['transfers.listReversals', 'tr_1', { limit: 100 }]]],
    ['no payouts by itself', (g) => g.setManualPayouts('acct_1'),
      [['accounts.update', 'acct_1', { settings: { payouts: { schedule: { interval: 'manual' } } } }]]],
    ['the monthly payout', (g) => g.createPayout('acct_1', 4533, 'monthly-acct_1-2026-12'),
      [['payouts.create', { amount: 4533, currency: 'usd', metadata: { reason: 'monthly', key: 'monthly-acct_1-2026-12' } },
        { ...byAccount, idempotencyKey: 'monthly-acct_1-2026-12' }]]],
    ['whether the month was paid out', (g) => g.hasPayout('acct_1', 'monthly'), [['payouts.list', { limit: 20 }, byAccount]]],
    ['how much was paid out', (g) => g.findPayoutCents('acct_1', 'monthly'), [['payouts.list', { limit: 20 }, byAccount]]],
    ["a helper's account", (g) => g.createExpressAccount('ben@example.com', 'u2'),
      [['accounts.create', {
        type: 'express', country: 'US', email: 'ben@example.com', business_type: 'individual',
        capabilities: { transfers: { requested: true } },
        business_profile: { url: 'https://pin-gig.com', mcc: '7299', product_description: expect.stringContaining('PinGig') },
        settings: { payouts: { schedule: { interval: 'manual' } } },
        metadata: { userId: 'u2' },
      }]]],
    ['the page to fill in', (g) => g.createAccountLink('acct_1', 'https://a/again', 'https://a/back'),
      [['accountLinks.create', { account: 'acct_1', refresh_url: 'https://a/again', return_url: 'https://a/back', type: 'account_onboarding' }]]],
    ["the helper's own page at Stripe", (g) => g.createDashboardLink('acct_1'), [['accounts.createLoginLink', 'acct_1']]],
  ];

  it.each(calls)('%s', async (_, act, expected) => {
    const { gateway, told } = recorder();
    await act(gateway);
    expect(told).toStrictEqual(expected);
  });

  it('the balance of that account, in dollars only', async () => {
    const { gateway, told } = recorder({
      'balance.retrieve': { available: [{ currency: 'usd', amount: 300 }, { currency: 'eur', amount: 900 }, { currency: 'usd', amount: 50 }] },
    });
    expect(await gateway.getAvailableBalanceCents('acct_1')).toBe(350);
    expect(told).toStrictEqual([['balance.retrieve', {}, byAccount]]);
  });

  it('somebody without an email address is no problem', async () => {
    const { gateway, told } = recorder();
    await gateway.createCustomer(null, 'Ann', 'u1');
    await gateway.createExpressAccount(null, 'u2');
    expect(told.map(([, sent]: any) => sent.email)).toEqual([undefined, undefined]);
  });
});
