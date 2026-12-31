/**
 * My gigs is read in two parts, the running gigs and the finished ones. A gig
 * that ends or reopens between the two must be listed exactly once.
 */
import { EntityManager } from 'typeorm';
import { Order, OrderStatus } from '../src/orders/order.entity';
import { Harness } from './harness';

jest.setTimeout(20000);

let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

/** Run `between` after the first of the two reads, before the second one starts. */
async function listedWhile(userId: string, between: () => Promise<unknown>) {
  const real = EntityManager.prototype.find;
  let first: Promise<unknown> | undefined;
  const spy = jest.spyOn(EntityManager.prototype, 'find').mockImplementation(function (this: EntityManager, ...args: any[]) {
    const read = () => real.apply(this, args as any) as Promise<any>;
    if (args[0] !== Order) return read();
    if (first) return first.then(read);
    const result = read();
    first = result.then(between);
    return first.then(() => result);
  });
  try {
    return await h.orders.findOrdersByUser(userId);
  } finally {
    spy.mockRestore();
  }
}

test('a gig cancelled while the list is read is in it once', async () => {
  const ann = await h.user('Ann');
  const { id } = await h.paidOrder(ann);
  const listed = await listedWhile(ann.id, () => h.orders.cancelOrder(id, ann.id));
  expect(listed.map((o) => o.id)).toEqual([id]);
  expect((await h.orders.findOrdersByUser(ann.id)).map((o) => o.status)).toEqual([OrderStatus.CANCELLED]);
});

test('a gig reopened while the list is read is not missing from it', async () => {
  const ann = await h.user('Ann');
  const { id } = await h.paidOrder(ann);
  await h.orders.cancelOrder(id, ann.id);
  const listed = await listedWhile(ann.id, () => h.set(id, { status: OrderStatus.PENDING }));
  expect(listed.map((o) => o.id)).toEqual([id]);
});
