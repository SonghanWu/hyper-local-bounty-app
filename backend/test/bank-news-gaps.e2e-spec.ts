import { Harness } from './harness';

/** A chargeback on a held reward that was already partly refunded in Stripe. */
describe('A chargeback after a partial refund', () => {
  let h: Harness;

  beforeAll(async () => (h = await Harness.start()));
  afterAll(() => h.stop());

  const lostAfterRefund = async (refunded: number, disputed: number) => {
    const requester = await h.user('Rita', false);
    const order = await h.paidOrder(requester, 20);
    const { paymentIntentId } = order;
    await h.webhook('charge.refunded', { payment_intent: paymentIntentId, refunded: false, amount_refunded: refunded });
    const dispute = { id: `dp_${order.id}`, payment_intent: paymentIntentId, amount: disputed };
    await h.webhook('charge.dispute.created', { ...dispute, status: 'needs_response' });
    await h.webhook('charge.dispute.closed', { ...dispute, status: 'lost' });
    return { requester, mail: h.teamMails('chargeback lost').filter((m) => m.text.includes(order.id))[0].text };
  };

  it('does not ask the team to refund money the requester already has', async () => {
    const { requester, mail } = await lostAfterRefund(500, 1500);
    expect(mail).toContain('Nothing of the reward is left to refund');
    expect(mail).not.toContain('still holds');
    expect(h.mails.concat().some((m) => m.to === requester.email && /settle the rest/.test(m.text))).toBe(false);
  });

  it('names only what PinGig still holds', async () => {
    const { mail } = await lostAfterRefund(500, 1000);
    expect(mail).toContain('still holds the other $5.00');
  });
});
