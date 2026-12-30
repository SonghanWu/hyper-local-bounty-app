import { StripeGateway } from './stripe-gateway';

/** What the real gateway makes of the lists Stripe returns. */
const gatewayWith = (stripe: object) => {
  const gateway = new StripeGateway('sk_unit_test', 'whsec_unit_test');
  (gateway as any).stripe = stripe;
  return gateway;
};
const listing = (data: object[]) => ({ list: async () => ({ data }) });

describe('StripeGateway reading lists', () => {
  it('does not take the first transfer for the one that makes up for a reversal', async () => {
    const first = { id: 'tr_first', metadata: { orderId: 'o1' } };
    const again = { id: 'tr_again', metadata: { orderId: 'o1', afterReversalId: 'trr_1' } };

    expect(await gatewayWith({ transfers: listing([first]) }).findTransfer('o1', 'trr_1')).toBeNull();
    expect(await gatewayWith({ transfers: listing([first, again]) }).findTransfer('o1', 'trr_1')).toBe('tr_again');
    expect(await gatewayWith({ transfers: listing([first]) }).findTransfer('o1')).toBe('tr_first');
  });

  it('counts only a payout of the month that is asked about', async () => {
    const gateway = gatewayWith({ payouts: listing([{ metadata: { key: 'monthly-acct_1-2026-11-0-3000' } }]) });

    expect(await gateway.hasPayout('acct_1', 'monthly-acct_1-2026-11')).toBe(true);
    expect(await gateway.hasPayout('acct_1', 'monthly-acct_1-2026-12')).toBe(false);
  });
});
