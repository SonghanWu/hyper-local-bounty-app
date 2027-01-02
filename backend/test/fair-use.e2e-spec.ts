import { stripeError, Harness, HOUR } from './harness';
import { allTold } from '../src/common/before-leaving';
import { CancelAnswer } from '../src/orders/orders.service';
import { UsersService } from '../src/users/users.service';
import { Order, OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';

/** A gig that nobody takes, someone who takes them all, and someone who keeps paying and cancelling. */
let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);
const gig = { title: 'Carry boxes', rewardAmount: 20, latitude: 40.8, longitude: -73.9 };
const mailsTo = (user: { email: string }) => h.mails.filter((m) => m.to === user.email);

describe('nobody takes it', () => {
  it('after 30 days all of the money goes back, once, and they are told', async () => {
    const ann = await h.user('Ann');
    const order = await h.paidOrder(ann, 42.5);
    await h.set(order.id, { paidAt: ago(30 * DAY + HOUR) });
    // Two servers, and the next time
    await Promise.all([h.orders.refundUntakenGigs(), h.orders.refundUntakenGigs()]);
    await h.orders.refundUntakenGigs();
    await allTold(2000);
    expect(await h.order(order.id)).toMatchObject({
      status: OrderStatus.CANCELLED,
      paymentStatus: OrderPaymentStatus.REFUNDED,
    });
    expect(h.refundsFor(order)).toHaveLength(1);
    expect(mailsTo(ann)).toHaveLength(1);
    expect(mailsTo(ann)[0].text).toContain(
      'Nobody took "Carry boxes" within 30 days, so it was cancelled and the full $42.50 is on its way back to your card.',
    );
    expect(h.transfersFor(order)).toHaveLength(0);
  });

  it('not a minute earlier, and not for what someone took, a practice gig, an unpaid one or one the bank is looking at', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const long = { paidAt: ago(40 * DAY), createdAt: ago(40 * DAY) };
    const fresh = await h.paidOrder(ann);
    // Written long before it was paid
    await h.set(fresh.id, { createdAt: ago(40 * DAY), paidAt: ago(30 * DAY - 60_000) });
    const taken = await h.acceptedOrder(ann, ben);
    await h.set(taken.id, long);
    const practice = await h.paidOrder(ann);
    await h.set(practice.id, { ...long, isDemo: true, demoGroup: 'review', paymentStatus: OrderPaymentStatus.NOT_REQUIRED });
    const old = await h.paidOrder(ann);
    await h.set(old.id, { ...long, paymentStatus: OrderPaymentStatus.NOT_REQUIRED });
    const unpaid = await h.orders.createOrder(ann.id, gig);
    await h.set(unpaid.id, { createdAt: ago(40 * DAY) });
    const frozen = await h.paidOrder(ann);
    await h.set(frozen.id, { ...long, chargebackAt: new Date() });
    const before = await Promise.all([fresh, taken, practice, old, unpaid, frozen].map(({ id }) => h.order(id)));
    await h.orders.refundUntakenGigs();
    expect(await Promise.all(before.map(({ id }) => h.order(id)))).toEqual(before);
    await allTold(2000);
    expect(h.teamMails(frozen.id)).toEqual([]);
  });

  it('the requester, and nobody else, is told when: the refund comes then and not before', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const order = await h.acceptedOrder(ann, ben);
    await h.set(order.id, { paidAt: ago(20 * DAY), createdAt: ago(25 * DAY) });
    const until = async (as = ann) => (await h.http('GET', `/orders/${order.id}`, { as })).body.order.openUntil;
    expect(await until()).toBeNull();
    await h.orders.cancelOrder(order.id, ben.id);
    const again = new Date(await until()).getTime();
    expect(Math.abs(again - Date.now() - 30 * DAY)).toBeLessThan(HOUR / 60);
    await h.set(order.id, { reopenedAt: null });
    const when = new Date(await until()).getTime();
    expect(Math.abs(when - Date.now() - 10 * DAY)).toBeLessThan(HOUR / 60);
    expect(await until(ben)).toBeUndefined();
    await h.orders.refundUntakenGigs(when - 1000);
    expect(await h.order(order.id)).toMatchObject({ status: OrderStatus.PENDING, cancelledAt: null });
    await h.orders.refundUntakenGigs(when);
    const over = await h.order(order.id);
    expect(over.status).toBe(OrderStatus.CANCELLED);
    expect(Math.abs(over.cancelledAt.getTime() - Date.now())).toBeLessThan(HOUR / 60);
    expect(await until()).toBeNull();
  });

  it('a helper who leaves on the last day gives it 30 new days', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const order = await h.acceptedOrder(ann, ben);
    await h.set(order.id, { paidAt: ago(31 * DAY), createdAt: ago(31 * DAY) });
    await h.orders.cancelOrder(order.id, ben.id);
    await h.orders.refundUntakenGigs();
    expect(await h.order(order.id)).toMatchObject({ status: OrderStatus.PENDING, paymentStatus: OrderPaymentStatus.PAID });
    await h.orders.refundUntakenGigs(Date.now() + 31 * DAY);
    expect((await h.order(order.id)).status).toBe(OrderStatus.CANCELLED);
  });

  it('someone takes it while it is being refunded: one of the two happens, never both', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    for (let i = 0; i < 5; i++) {
      const order = await h.paidOrder(ann);
      await h.set(order.id, { paidAt: ago(31 * DAY) });
      const [took] = await Promise.allSettled([h.orders.acceptOrder(order.id, ben.id), h.orders.refundUntakenGigs()]);
      const now = await h.order(order.id);
      expect([now.status, h.refundsFor(order).length]).toEqual(
        took.status === 'fulfilled' ? [OrderStatus.ACCEPTED, 0] : [OrderStatus.CANCELLED, 1],
      );
      if (took.status === 'fulfilled') await h.orders.markDone(order.id, ben.id);
    }
  });

  it('Stripe refuses one: the team hears of it, the others go back, and it is tried again', async () => {
    const ann = await h.user('Ann');
    const [bad, good] = [await h.paidOrder(ann), await h.paidOrder(ann)];
    for (const { id } of [bad, good]) await h.set(id, { paidAt: ago(31 * DAY) });
    const refund = h.stripe.refundPaymentIntent.bind(h.stripe);
    const broken = jest.spyOn(h.stripe, 'refundPaymentIntent').mockImplementation((async (...args: any[]) => {
      if (JSON.stringify(args).includes(bad.id)) throw stripeError('StripeInvalidRequestError', 'No such charge');
      return (refund as any)(...args);
    }) as any);
    await h.orders.refundUntakenGigs();
    await allTold(2000);
    expect((await h.order(bad.id)).status).toBe(OrderStatus.PENDING);
    expect((await h.order(good.id)).status).toBe(OrderStatus.CANCELLED);
    expect(h.teamMails(bad.id)).toHaveLength(1);
    broken.mockRestore();
    await h.orders.refundUntakenGigs();
    expect((await h.order(bad.id)).paymentStatus).toBe(OrderPaymentStatus.REFUNDED);
  });

  it('is no mark against who posted it', async () => {
    const ann = await h.user('Ann');
    for (let i = 0; i < 4; i++) await h.set((await h.paidOrder(ann)).id, { paidAt: ago(31 * DAY) });
    await h.orders.refundUntakenGigs();
    await h.orders.createOrder(ann.id, gig);
  });
});

describe('gigs to do at the same time', () => {
  const TOO_MANY = 'You already have 5 gigs to do';
  const open = async (times: number) => {
    const orders: Order[] = [];
    for (let i = 0; i < times; i++) orders.push(await h.paidOrder(await h.user('Ann')));
    return orders;
  };

  it('five, also when all are taken in the same second; one done or dropped makes room for one', async () => {
    const ben = await h.user('Ben');
    const orders = await open(8);
    const answers = await Promise.allSettled(orders.map(({ id }) => h.orders.acceptOrder(id, ben.id)));
    const taken = orders.filter((_, i) => answers[i].status === 'fulfilled');
    const left = orders.filter((_, i) => answers[i].status === 'rejected');
    expect(taken).toHaveLength(5);
    for (const answer of answers) if (answer.status === 'rejected') expect(answer.reason.message).toContain(TOO_MANY);
    // The answer to the first try got lost
    await h.orders.acceptOrder(taken[0].id, ben.id);
    await h.orders.markDone(taken[0].id, ben.id);
    await h.orders.acceptOrder(left[0].id, ben.id);
    await expect(h.orders.acceptOrder(left[1].id, ben.id)).rejects.toThrow(TOO_MANY);
    await h.orders.cancelOrder(taken[1].id, ben.id);
    await h.orders.acceptOrder(left[1].id, ben.id);
    await expect(h.orders.acceptOrder(left[2].id, ben.id)).rejects.toThrow(TOO_MANY);
    // Someone else can
    await h.orders.acceptOrder(left[2].id, (await h.user('Cleo')).id);
  });

  it('one that is being settled does not count, and posting is not limited by it', async () => {
    const ben = await h.user('Ben');
    const orders = await open(6);
    for (const { id } of orders.slice(0, 5)) await h.orders.acceptOrder(id, ben.id);
    await h.orders.createOrder(ben.id, gig);
    const [{ id, requesterId }] = orders;
    await h.orders.cancelOrder(id, requesterId);
    await expect(h.orders.acceptOrder(orders[5].id, ben.id)).rejects.toThrow(TOO_MANY);
    await h.orders.answerCancelRequest(id, ben.id, CancelAnswer.DECLINE);
    await h.orders.acceptOrder(orders[5].id, ben.id);
  });
});

describe('paying and cancelling again and again', () => {
  const REFUSAL = /^You cancelled 3 paid gigs within a day\. You can post again in (an hour|\d+ hours)\.$/;
  const cancelled = async (ann: any, times: number) => {
    const ids: string[] = [];
    for (let i = 0; i < times; i++) {
      const { id } = await h.paidOrder(ann);
      await h.orders.cancelOrder(id, ann.id);
      ids.push(id);
    }
    return ids;
  };

  it('the third one is refunded as well, and then it waits until the first is a day old', async () => {
    const ann = await h.user('Ann');
    const earlier = await h.orders.createOrder(ann.id, gig);
    const ids = await cancelled(ann, 2);
    ids.push(...(await cancelled(ann, 1)));
    for (const id of ids) expect((await h.order(id)).paymentStatus).toBe(OrderPaymentStatus.REFUNDED);
    await expect(h.orders.createOrder(ann.id, gig)).rejects.toThrow('You can post again in 24 hours.');
    // Nor pay for what was written before
    await expect(h.payments.preparePayment(await h.order(earlier.id), ann)).rejects.toThrow(REFUSAL);
    expect((await h.order(earlier.id)).paymentIntentId).toBeNull();
    await h.set(ids[0], { paidCancelAt: ago(23.5 * HOUR) });
    await expect(h.orders.createOrder(ann.id, gig)).rejects.toThrow('You can post again in an hour.');
    await h.set(ids[0], { paidCancelAt: ago(24 * HOUR) });
    await h.orders.createOrder(ann.id, gig);
    await h.payments.preparePayment(await h.order(earlier.id), ann);
  });

  it('the answer to an earlier try still arrives, and a payment that went through is still seen', async () => {
    const ann = await h.user('Ann');
    const id = '5b0f6a3e-9d1c-4f43-8b55-0a4f4d6e7c11';
    await h.orders.createOrder(ann.id, { ...gig, id } as any);
    await h.payments.preparePayment(await h.order(id), ann);
    await cancelled(ann, 3);
    expect((await h.orders.createOrder(ann.id, { ...gig, id } as any)).id).toBe(id);
    const { paymentIntentId } = await h.order(id);
    const paid = jest.spyOn(h.stripe, 'getPaymentIntent').mockResolvedValue({
      id: paymentIntentId, status: 'succeeded', chargeId: 'ch_late', clientSecret: 'x',
    } as any);
    await expect(h.payments.preparePayment(await h.order(id), ann)).rejects.toThrow('already paid');
    paid.mockRestore();
    expect((await h.order(id)).paymentStatus).toBe(OrderPaymentStatus.PAID);
  });

  it('counts when the helper agreed or never answered, as the requester asked for it', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    const agreed = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(agreed.id, ann.id);
    await h.orders.answerCancelRequest(agreed.id, ben.id, CancelAnswer.APPROVE);
    const silent = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(silent.id, ann.id);
    await h.set(silent.id, { cancelRequestedAt: ago(49 * HOUR) });
    await h.orders.expireCancelRequests();
    await h.orders.createOrder(ann.id, gig);
    await cancelled(ann, 1);
    await expect(h.orders.createOrder(ann.id, gig)).rejects.toThrow(REFUSAL);
  });

  it('counts when the helper leaves after being asked to cancel', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    await cancelled(ann, 2);
    const asked = await h.acceptedOrder(ann, ben);
    await h.orders.cancelOrder(asked.id, ann.id);
    await h.orders.cancelOrder(asked.id, ben.id);
    expect((await h.order(asked.id)).paymentStatus).toBe(OrderPaymentStatus.REFUNDED);
    await expect(h.orders.createOrder(ann.id, gig)).rejects.toThrow(REFUSAL);
  });

  it("doesn't count what a suspension cancelled: whoever is let back in can post", async () => {
    const ann = await h.user('Ann');
    const orders = [await h.paidOrder(ann), await h.paidOrder(ann), await h.paidOrder(ann)];
    await h.get(UsersService).suspend(ann.id);
    await h.orders.closeGigsOfSuspended(ann.id);
    for (const { id } of orders) expect((await h.order(id)).paymentStatus).toBe(OrderPaymentStatus.REFUNDED);
    await h.get(UsersService).unsuspend(ann.id);
    await h.orders.createOrder(ann.id, gig);
  });

  it('counts when the card was charged but the server had not heard of it yet', async () => {
    const ann = await h.user('Ann');
    await cancelled(ann, 2);
    const { id } = await h.orders.createOrder(ann.id, gig);
    await h.payments.preparePayment(await h.order(id), ann);
    const { paymentIntentId } = await h.order(id);
    const cancel = jest.spyOn(h.stripe, 'cancelPaymentIntent').mockRejectedValueOnce(stripeError('StripeInvalidRequestError', 'succeeded'));
    const look = jest.spyOn(h.stripe, 'getPaymentIntent').mockResolvedValue({
      id: paymentIntentId, status: 'succeeded', chargeId: 'ch_early', clientSecret: 'x',
    } as any);
    await h.orders.cancelOrder(id, ann.id);
    cancel.mockRestore();
    look.mockRestore();
    expect((await h.order(id)).paymentStatus).toBe(OrderPaymentStatus.REFUNDED);
    await expect(h.orders.createOrder(ann.id, gig)).rejects.toThrow(REFUSAL);
  });

  it("doesn't count what was never paid, what PinGig took down, or a helper who gave up during a dispute", async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    for (let i = 0; i < 4; i++) {
      const { id } = await h.orders.createOrder(ann.id, gig);
      await h.orders.cancelOrder(id, ann.id);
    }
    for (let i = 0; i < 2; i++) await h.orders.removeGig((await h.paidOrder(ann)).id);
    for (let i = 0; i < 2; i++) {
      const { id } = await h.disputedOrder(ann, ben, 1);
      await h.orders.cancelOrder(id, ben.id);
      expect((await h.order(id)).paymentStatus).toBe(OrderPaymentStatus.REFUNDED);
    }
    await h.orders.createOrder(ann.id, gig);
  });

  it('is between them and their own gigs: others post, and they can still help', async () => {
    const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
    await cancelled(ann, 3);
    const order = await h.paidOrder(ben);
    await h.orders.acceptOrder(order.id, ann.id);
    const answer = await h.http('POST', '/orders', { as: ann, body: gig });
    expect([answer.status, answer.body.message]).toEqual([400, expect.stringMatching(REFUSAL)]);
  });
});
