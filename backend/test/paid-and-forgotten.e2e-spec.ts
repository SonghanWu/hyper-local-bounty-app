import { Harness, HOUR } from './harness';
import { allTold } from '../src/common/before-leaving';
import { CancelAnswer } from '../src/orders/orders.service';
import { OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';

/** "Confirm it's done" reached Stripe, which paid the helper, and then the line went dead. */
let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

let told: jest.SpyInstance;
beforeEach(() => void (told = jest.spyOn(h.orders as any, 'notifyOrderUpdate')));
afterEach(() => told.mockRestore());

async function paidInSilence() {
  const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
  const order = await h.acceptedOrder(ann, ben);
  const pay = h.stripe.createTransfer.bind(h.stripe);
  const dead = jest.spyOn(h.stripe, 'createTransfer').mockImplementation(async (...args) => {
    await pay(...args);
    throw Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' });
  });
  await expect(h.orders.completeOrder(order.id, ann.id)).rejects.toThrow();
  dead.mockRestore();
  expect(await h.order(order.id)).toMatchObject({ status: OrderStatus.ACCEPTED, paymentStatus: OrderPaymentStatus.PAID });
  return { ann, ben, order };
}
const isDone = async ({ ben, order }: Awaited<ReturnType<typeof paidInSilence>>) => {
  await allTold(2000);
  expect(await h.order(order.id)).toMatchObject({ status: OrderStatus.COMPLETED, paymentStatus: OrderPaymentStatus.PAID_OUT });
  expect(h.transfersFor(order)).toHaveLength(1);
  expect(h.refundsFor(order)).toHaveLength(0);
  const news = told.mock.calls.map(([update]) => update).filter((update) => update?.to === ben.id && update.payload.status === 'COMPLETED');
  expect(news.map((update) => update.payload.message)).toEqual(['"Carry boxes" was confirmed and you were paid.']);
  expect(h.teamMails(order.id)).toHaveLength(0);
};

it('the helper wants to drop out: they hear that they are paid, and the gig is done', async () => {
  const x = await paidInSilence();
  await expect(h.orders.cancelOrder(x.order.id, x.ben.id)).rejects.toThrow('The requester already paid you for this gig.');
  await isDone(x);
});

it('the requester wants to cancel, and the helper agrees: no refund, and the gig is done', async () => {
  const x = await paidInSilence();
  await h.orders.cancelOrder(x.order.id, x.ann.id);
  await expect(h.orders.answerCancelRequest(x.order.id, x.ben.id, CancelAnswer.APPROVE)).rejects.toThrow('already paid');
  await isDone(x);
});

it('the requester wants to cancel, and the helper says nothing for 48 hours', async () => {
  const x = await paidInSilence();
  await h.orders.cancelOrder(x.order.id, x.ann.id);
  await h.set(x.order.id, { cancelRequestedAt: new Date(Date.now() - 49 * HOUR) });
  await h.orders.expireCancelRequests();
  await isDone(x);
});

it('Stripe is still out of reach: the gig stays as it was, and the next try ends it', async () => {
  const x = await paidInSilence();
  const look = h.stripe.findTransfer.bind(h.stripe);
  const dead = jest.spyOn(h.stripe, 'findTransfer').mockRejectedValue(new Error('socket hang up')).mockImplementationOnce(look);
  await expect(h.orders.cancelOrder(x.order.id, x.ben.id)).rejects.toThrow('already paid you');
  expect((await h.order(x.order.id)).status).toBe(OrderStatus.ACCEPTED);
  dead.mockRestore();
  await expect(h.orders.cancelOrder(x.order.id, x.ben.id)).rejects.toThrow('already paid you');
  await isDone(x);
});
