import { Harness } from './harness';

/**
 * Things the real Stripe does that the fake used to leave out.
 */
describe('Like the real Stripe', () => {
  let h: Harness;

  beforeAll(async () => (h = await Harness.start()));
  afterAll(() => h.stop());

  const completed = async () => {
    const requester = await h.user('Rita', false);
    const helper = await h.user('Hank');
    const order = await h.acceptedOrder(requester, helper, 20);
    await h.orders.completeOrder(order.id, requester.id);
    return { requester, helper, order: await h.order(order.id) };
  };

  const dispute = (paymentIntentId: string, amount: number, status = 'needs_response') => ({
    id: `dp_${paymentIntentId}`,
    object: 'dispute',
    payment_intent: paymentIntentId,
    amount,
    status,
  });

  // https://docs.stripe.com/disputes/how-disputes-work: "A disputed amount might be lower or higher than the
  // amount of the original charge", for example "disputes only the amount for one item"
  describe('a dispute about $5 of a $20 gig', () => {
    it('leaves the helper their $17, won or lost, and the team knows how much it is about', async () => {
      for (const outcome of ['won', 'lost']) {
        const { helper, order } = await completed();
        await h.webhook('charge.dispute.created', dispute(order.paymentIntentId, 500));
        expect(h.teamMails('chargeback opened').at(-1).text).toContain('$5.00 of the $20.00');
        await h.webhook('charge.dispute.closed', dispute(order.paymentIntentId, 500, outcome));
        expect(h.stripe.balances.get(helper.stripeAccountId)).toBe(1700);
        expect(h.transfersFor(order)).toHaveLength(1);
        expect((await h.order(order.id)).chargebackAt).toBeNull();
      }
      expect(h.teamMails('chargeback lost').at(-1).text).toContain('bears the loss');
    });

    it('lost while the reward is held: the gig ends, and the team is told to refund the other $15', async () => {
      const requester = await h.user('Rita', false);
      const order = await h.paidOrder(requester, 20);
      await h.webhook('charge.dispute.created', dispute(order.paymentIntentId, 500));
      await h.webhook('charge.dispute.closed', dispute(order.paymentIntentId, 500, 'lost'));
      expect((await h.order(order.id)).status).toBe('CANCELLED');
      expect(h.teamMails('chargeback lost').at(-1).text).toMatch(/\$5\.00 of the \$20\.00.*other \$15\.00: refund it/);
    });

    it('is told as before when the whole reward, or an amount nobody said, is disputed', async () => {
      for (const amount of [2000, undefined]) {
        const { helper, order } = await completed();
        await h.webhook('charge.dispute.created', dispute(order.paymentIntentId, amount));
        expect(h.stripe.balances.get(helper.stripeAccountId)).toBe(0);
      }
    });
  });

  // https://docs.stripe.com/disputes/how-disputes-work: "In the API, these disputes can open as `lost`"
  it.each(['held', 'paid out'])('a dispute that opens as lost ends at once while the reward is %s', async (when) => {
    const requester = await h.user('Rita', false);
    const helper = await h.user('Hank');
    const { id } = await h.acceptedOrder(requester, helper, 20);
    if (when === 'paid out') await h.orders.completeOrder(id, requester.id);
    const { paymentIntentId } = await h.order(id);
    const lost = dispute(paymentIntentId, 2000, 'lost');
    await h.webhook('charge.dispute.created', lost);
    await h.webhook('charge.dispute.closed', lost);

    const order = await h.order(id);
    expect(order.chargebackAt).toBeNull();
    expect(order.bankReturnedAt).not.toBeNull();
    expect(order.status).toBe(when === 'held' ? 'CANCELLED' : 'COMPLETED');
    expect(h.teamMails('chargeback lost').filter((m) => m.text.includes(id))).toHaveLength(1);
  });

  // "the API: the Dispute object status starts with `warning_` for inquiries", and no money moves for them
  it('an inquiry freezes the reward, and the team reads that no money was taken yet', async () => {
    const order = await h.acceptedOrder(await h.user('Rita', false), await h.user('Hank'), 20);
    const { paymentIntentId } = await h.order(order.id);
    await h.webhook('charge.dispute.created', dispute(paymentIntentId, 2000, 'warning_needs_response'));
    expect((await h.order(order.id)).chargebackAt).not.toBeNull();
    expect(h.teamMails('chargeback opened').at(-1).text).toContain('only a question from the bank');
    await h.webhook('charge.dispute.closed', dispute(paymentIntentId, 2000, 'warning_closed'));
    expect(await h.order(order.id)).toMatchObject({ chargebackAt: null, status: 'ACCEPTED' });
  });

  // "In rare cases, the card issuer changes the outcome from `lost` to `won`"
  it('the team hears once when the bank changes a lost dispute to won', async () => {
    const { helper, order } = await completed();
    const { paymentIntentId } = order;
    await h.webhook('charge.dispute.created', dispute(paymentIntentId, 2000));
    await h.webhook('charge.dispute.closed', dispute(paymentIntentId, 2000, 'lost'));
    for (let i = 0; i < 2; i++) await h.webhook('charge.dispute.closed', dispute(paymentIntentId, 2000, 'won'));
    expect(h.teamMails('changed its mind').filter((m) => m.text.includes(order.id))).toHaveLength(1);
    expect(h.stripe.balances.get(helper.stripeAccountId)).toBe(0);
  });

  // https://docs.stripe.com/api/transfer_reversals: possible "only if the destination account has enough
  // balance to cover the reversal"
  it('says that nothing was taken back when the helper’s balance is already paid out', async () => {
    const { helper, order } = await completed();
    h.stripe.balances.set(helper.stripeAccountId, 0);
    await h.webhook('charge.dispute.created', dispute(order.paymentIntentId, 2000));

    expect((await h.order(order.id)).stripeTransferReversalId).toBeNull();
    expect(h.teamMails('chargeback opened').at(-1).text).toContain('already left Stripe');
  });

  // One canceled in the dashboard, or by a cancellation that was not saved, can't be confirmed again
  it('a gig whose PaymentIntent is canceled can still be paid, with a new one', async () => {
    const requester = await h.user('Rita', false);
    const { id } = await h.orders.createOrder(requester.id, {
      title: 'Carry boxes',
      rewardAmount: 20,
      latitude: 40.8,
      longitude: -73.9,
    });
    const sheet = async () => {
      const r = await h.http('POST', `/payments/orders/${id}/payment-sheet`, { as: requester });
      expect(r.status).toBe(200);
      return r.body.paymentIntentClientSecret;
    };
    const first = await sheet();
    const old = (await h.order(id)).paymentIntentId;
    h.stripe.paymentIntents.get(old).status = 'canceled';
    const [second, again] = await Promise.all([sheet(), sheet()]);
    expect(second).not.toBe(first);
    expect(again).toBe(second);
    const { paymentIntentId } = await h.order(id);
    await h.webhook('payment_intent.succeeded', { id: paymentIntentId, latest_charge: 'ch_new', metadata: { orderId: id } });
    expect((await h.order(id)).paymentStatus).toBe('PAID');
  });

  // "No such customer": deleted in the dashboard, or made with the test key before payments were live
  describe('a customer that Stripe no longer has', () => {
    const posted = async (requester: any) =>
      (await h.orders.createOrder(requester.id, { title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9 })).id;
    const sheet = (id: string, as: any) => h.http('POST', `/payments/orders/${id}/payment-sheet`, { as });
    const pay = async (id: string) => {
      const { paymentIntentId } = await h.order(id);
      await h.webhook('payment_intent.succeeded', { id: paymentIntentId, latest_charge: 'ch_new', metadata: { orderId: id } });
      expect((await h.order(id)).paymentStatus).toBe('PAID');
    };

    it('gets a new one, once, and can pay for a new gig', async () => {
      const requester = await h.user('Rita', false);
      const old = (await sheet(await posted(requester), requester)).body.customerId;
      h.stripe.goneCustomers.add(old);
      const id = await posted(requester);
      const taps = await Promise.all([sheet(id, requester), sheet(id, requester)]);
      expect(taps.map((r) => r.status)).toEqual([200, 200]);
      expect(taps[0].body.customerId).not.toBe(old);
      expect(taps[1].body.customerId).toBe(taps[0].body.customerId);
      expect(taps[1].body.paymentIntentClientSecret).toBe(taps[0].body.paymentIntentClientSecret);
      await pay(id);
    });

    it('can pay for a gig whose payment was begun before, and the old payment is canceled', async () => {
      const requester = await h.user('Rita', false);
      const id = await posted(requester);
      const before = (await sheet(id, requester)).body;
      const { paymentIntentId } = await h.order(id);
      h.stripe.goneCustomers.add(before.customerId);
      const after = await sheet(id, requester);
      expect(after.status).toBe(200);
      expect(after.body.paymentIntentClientSecret).not.toBe(before.paymentIntentClientSecret);
      expect(h.stripe.paymentIntents.get(paymentIntentId).status).toBe('canceled');
      await pay(id);
    });

    it('is not charged again when that older payment went through meanwhile', async () => {
      const requester = await h.user('Rita', false);
      const id = await posted(requester);
      const before = (await sheet(id, requester)).body;
      const { paymentIntentId } = await h.order(id);
      h.stripe.goneCustomers.add(before.customerId);
      h.stripe.paymentIntents.get(paymentIntentId).status = 'succeeded';
      expect((await sheet(id, requester)).status).toBe(400);
      expect((await h.order(id))).toMatchObject({ paymentStatus: 'PAID', paymentIntentId });
    });
  });
});
