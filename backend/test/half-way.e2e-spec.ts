/** The server stops after saving and before telling, and timers that run into people. */
import { User } from '../src/users/user.entity';
import { OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { Harness, HOUR } from './harness';
import { LIMITS } from '../src/orders/fair-use';

// One person takes and cancels more here than anyone may (fair-use.e2e-spec.ts has the limits)
Object.assign(LIMITS, { gigsToDo: 1000, paidCancels: 1000 });

let h: Harness;
let orders: any;
let ann: User;
let ben: User;

beforeAll(async () => {
  h = await Harness.start();
  orders = h.orders;
});
afterAll(() => h.stop());

beforeEach(async () => {
  [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
  h.mails.length = 0;
});

const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
/** What each of them sees in the app, without having been told anything. */
const seen = async (user: User, id: string) => (await h.http('GET', `/orders/${id}`, { as: user })).body.order;
/** From here on nothing is told: the server is gone. */
function goneBeforeTelling() {
  return [
    jest.spyOn(orders, 'notifyOrderUpdate').mockImplementation(async () => undefined),
    jest.spyOn(orders, 'sendUnsentTeamMail').mockImplementation(async () => undefined),
  ];
}
const restarted = (spies: jest.SpyInstance[]) => spies.forEach((spy) => spy.mockRestore());

async function due(column: 'doneAt' | 'cancelRequestedAt', hours: number) {
  const order = await h.acceptedOrder(ann, ben);
  if (column === 'doneAt') await h.orders.markDone(order.id, ben.id);
  else await h.orders.cancelOrder(order.id, ann.id);
  await h.set(order.id, { [column]: ago(hours) });
  return h.order(order.id);
}

describe('The server stops after saving and before telling', () => {
  it('after paying for unanswered work: both see it, and the next run pays nothing more', async () => {
    const order = await due('doneAt', 73);
    const gone = goneBeforeTelling();
    await h.orders.payUnansweredOrders();
    restarted(gone);
    await h.orders.payUnansweredOrders();
    expect(h.transfersFor(order)).toHaveLength(1);
    for (const who of [ann, ben]) expect(await seen(who, order.id)).toMatchObject({ status: OrderStatus.COMPLETED });
  });

  it('after refunding an unanswered cancellation: both see it, and it is refunded once', async () => {
    const order = await due('cancelRequestedAt', 49);
    const gone = goneBeforeTelling();
    await h.orders.expireCancelRequests();
    restarted(gone);
    await h.orders.expireCancelRequests();
    expect(h.refundsFor(order)).toHaveLength(1);
    for (const who of [ann, ben]) expect(await seen(who, order.id)).toMatchObject({ status: OrderStatus.CANCELLED });
  });

  it('after noting a chargeback: the next run tells the team once, and the helper sees the hold', async () => {
    const order = await h.acceptedOrder(ann, ben);
    const dispute = { id: `du_${order.id.replace(/-/g, '').slice(0, 24)}`, payment_intent: order.paymentIntentId, status: 'needs_response' };
    const gone = goneBeforeTelling();
    await h.webhook('charge.dispute.created', dispute);
    restarted(gone);
    await h.webhook('charge.dispute.created', dispute);
    await h.orders.retryTeamMails();
    await h.orders.retryTeamMails();
    expect(h.teamMails('chargeback opened')).toHaveLength(1);
    expect((await seen(ben, order.id)).chargebackAt).toBeTruthy();
  });
});

describe('A timer and a person at the deadline', () => {
  it('the helper drops out as the 72 hours run out: paid, or back on the list, never both', async () => {
    for (let round = 0; round < 6; round++) {
      const order = await due('doneAt', 72);
      await Promise.allSettled([h.orders.payUnansweredOrders(), h.orders.cancelOrder(order.id, ben.id)]);
      const after = await h.order(order.id);
      expect([OrderStatus.COMPLETED, OrderStatus.PENDING]).toContain(after.status);
      expect(h.transfersFor(order)).toHaveLength(after.status === OrderStatus.COMPLETED ? 1 : 0);
      expect(h.refundsFor(order)).toHaveLength(0);
    }
  });

  it('the requester presses cancel again as the 48 hours run out, on two servers’ timers too', async () => {
    for (let round = 0; round < 6; round++) {
      const order = await due('cancelRequestedAt', 48);
      await Promise.allSettled([
        h.orders.expireCancelRequests(),
        h.orders.cancelOrder(order.id, ann.id),
        h.orders.expireCancelRequests(),
      ]);
      expect(await h.order(order.id)).toMatchObject({ status: OrderStatus.CANCELLED, paymentStatus: OrderPaymentStatus.REFUNDED });
      expect(h.refundsFor(order)).toHaveLength(1);
    }
  });
});
