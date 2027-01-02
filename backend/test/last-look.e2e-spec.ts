import { OrderStatus } from '../src/orders/order.entity';
import { Harness } from './harness';
import { LIMITS } from '../src/orders/fair-use';

// One person takes and cancels more here than anyone may (fair-use.e2e-spec.ts has the limits)
Object.assign(LIMITS, { gigsToDo: 1000, paidCancels: 1000 });

let h: Harness;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

describe('A helper dropping out while the owner is being suspended', () => {
  it('waits for the suspension, and the gig is not opened again', async () => {
    const ann = await h.user('ann');
    const ben = await h.user('ben');
    const order = await h.acceptedOrder(ann, ben);

    const suspension = h.db.createQueryRunner();
    await suspension.startTransaction();
    await suspension.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [ann.id]);
    await suspension.query(`UPDATE users SET "suspendedAt" = now() WHERE id = $1`, [ann.id]);

    const dropped = h.orders.cancelOrder(order.id, ben.id);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await suspension.commitTransaction();
    await suspension.release();
    await dropped;

    expect(await h.order(order.id)).toMatchObject({ status: OrderStatus.CANCELLED });
    expect(h.refundsFor(order)).toHaveLength(1);
  });
});
