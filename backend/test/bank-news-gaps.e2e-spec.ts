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

  describe('once the helper was paid', () => {
    const disputed = async (refunded: number, amount: number, { fails = false } = {}) => {
      const [requester, helper] = [await h.user('Rita'), await h.user('Hal')];
      const order = await h.completedOrder(requester, helper, 20);
      const payment_intent = (await h.order(order.id)).paymentIntentId;
      await h.webhook('charge.refunded', { payment_intent, refunded: false, amount_refunded: refunded });
      if (fails) await h.webhook('refund.failed', { id: `re_${order.id}`, payment_intent, amount: refunded, status: 'failed' });
      const dispute = { id: `dp_${order.id}`, payment_intent, amount };
      await h.webhook('charge.dispute.created', { ...dispute, status: 'needs_response' });
      const balance = () => h.stripe.getAvailableBalanceCents(helper.stripeAccountId);
      const close = (status: string) => h.webhook('charge.dispute.closed', { ...dispute, status });
      const mail = (about: string) => h.teamMails(about).find((m) => m.text.includes(order.id)).text;
      return { balance, close, mail };
    };

    it('a chargeback over all that is left takes their share back, like one over the whole', async () => {
      const { balance, close, mail } = await disputed(100, 1900);
      expect(await balance()).toBe(0);
      await close('lost');
      expect(await balance()).toBe(0);
      expect(mail('chargeback lost')).toContain("The helper's share had been taken back");
    });

    it('a refund that did not arrive does not count as returned', async () => {
      const { balance, mail } = await disputed(100, 1900, { fails: true });
      expect(await balance()).toBe(1700);
      expect(mail('chargeback opened')).toContain('The helper keeps their payment');
    });

    it('and gives it back if the bank decides for us', async () => {
      const { balance, close } = await disputed(100, 1900);
      await close('won');
      expect(await balance()).toBe(1700);
    });

    it('over less than that, they keep it', async () => {
      const { balance, mail } = await disputed(100, 1000);
      expect(await balance()).toBe(1700);
      expect(mail('chargeback opened')).toContain('The helper keeps their payment');
    });
  });
});
