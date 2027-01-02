import { ChatService } from '../src/chat/chat.service';
import { ChatMessage } from '../src/chat/chat-message.entity';
import { Order, OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { SafetyService } from '../src/safety/safety.service';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { Harness, HOUR } from './harness';
import { LIMITS } from '../src/orders/fair-use';

// One person takes and cancels more here than anyone may (fair-use.e2e-spec.ts has the limits)
Object.assign(LIMITS, { gigsToDo: 1000, paidCancels: 1000 });

/** Something else happens after a request checked and before it saved. */
let h: Harness;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());
afterEach(() => jest.restoreAllMocks());

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Holds the next request right after it looked for a block. */
function holdAfterBlockCheck() {
  const safety = h.get(SafetyService);
  const real = safety.isBlockedEitherWay.bind(safety);
  let release: () => void;
  let reached: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const there = new Promise<void>((r) => (reached = r));
  jest.spyOn(safety, 'isBlockedEitherWay').mockImplementationOnce(async (...args) => {
    const found = await real(...args);
    reached();
    await gate;
    return found;
  });
  return { there, release: () => release() };
}

async function pair() {
  return { requester: await h.user('Rita'), helper: await h.user('Hugo') };
}

/** Holds the next transaction before it starts: for a message, everything has been checked by then. */
function holdBeforeSaving() {
  const { manager } = h.db;
  const real = manager.transaction.bind(manager) as (...args: unknown[]) => Promise<unknown>;
  let release: () => void;
  let reached: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const there = new Promise<void>((r) => (reached = r));
  jest.spyOn(manager, 'transaction').mockImplementationOnce(async (...args: unknown[]) => {
    reached();
    await gate;
    return real(...args);
  });
  return { there, release: () => release() };
}

const written = (orderId: string) => h.db.getRepository(ChatMessage).countBy({ orderId });

/** Sends a message, and does `meanwhile` between the checks and the save. */
async function sendDuring(orderId: string, senderId: string, meanwhile: () => Promise<unknown>) {
  const hold = holdBeforeSaving();
  const sending = h.get(ChatService).saveMessage(orderId, senderId, 'Are you there?').then(
    () => 'saved',
    (error) => error.message as string,
  );
  await hold.there;
  await meanwhile();
  hold.release();
  return sending;
}

it('a message is not saved to someone who blocked the sender meanwhile', async () => {
  const { requester, helper } = await pair();
  const { id } = await h.acceptedOrder(requester, helper);
  const result = await sendDuring(id, requester.id, () => h.get(SafetyService).blockUser(helper.id, requester.id));
  expect(result).toBe('You cannot message this user');
  expect(await written(id)).toBe(0);
});

it('a message is not saved to an account deleted meanwhile', async () => {
  const { requester, helper } = await pair();
  const { id } = await h.completedOrder(requester, helper);
  const result = await sendDuring(id, requester.id, () => h.get(UsersService).deleteAccount(helper.id));
  expect(result).toMatch('deleted their account');
  expect(await written(id)).toBe(0);
});

it('a message is not saved from an account suspended meanwhile', async () => {
  const { requester, helper } = await pair();
  const { id } = await h.acceptedOrder(requester, helper);
  const result = await sendDuring(id, requester.id, () => h.get(UsersService).suspend(requester.id));
  expect(result).toMatch('suspended');
  expect(await written(id)).toBe(0);
});

it('a block does not answer before an accept that had passed it is saved', async () => {
  const { requester, helper } = await pair();
  const { id } = await h.paidOrder(requester);
  const hold = holdAfterBlockCheck();
  const accepting = h.orders.acceptOrder(id, helper.id);
  await hold.there;
  let statusWhenBlocked: OrderStatus;
  const blocking = h
    .get(SafetyService)
    .blockUser(requester.id, helper.id)
    .then(async () => (statusWhenBlocked = (await h.order(id)).status));
  await pause(300);
  hold.release();
  await Promise.all([accepting, blocking]);
  expect(statusWhenBlocked).toBe(OrderStatus.ACCEPTED);
});

it('a gig is not opened again for an account deleted meanwhile', async () => {
  const requester = await h.user('Rita');
  const { id } = await h.paidOrder(requester);
  // Only gigs without a card payment can be opened again
  await h.set(id, { status: OrderStatus.CANCELLED, paymentStatus: OrderPaymentStatus.NOT_REQUIRED, isDemo: true });

  const holder = h.db.createQueryRunner();
  await holder.startTransaction();
  await holder.manager.findOne(Order, { where: { id }, lock: { mode: 'pessimistic_write' } });
  const opening = h.orders.updateOrder(id, requester.id, { title: 'Carry more boxes' }).catch((e) => e.status);
  await pause(300);
  await h.get(UsersService).deleteAccount(requester.id);
  await holder.commitTransaction();
  await holder.release();

  expect(await opening).toBe(401);
  expect((await h.order(id)).status).toBe(OrderStatus.CANCELLED);
  expect((await h.db.getRepository(User).findOneByOrFail({ id: requester.id })).deletedAt).not.toBeNull();
});

it('a new helper who has done nothing yet is not paid for the one before', async () => {
  const { requester, helper } = await pair();
  const next = await h.user('Nora');
  const { id } = await h.acceptedOrder(requester, helper);
  await h.set(id, { doneAt: new Date(Date.now() - 73 * HOUR) });
  const orders = h.orders as any;
  const real = orders.lockOrder.bind(orders);
  // Found as unanswered for 72 hours, and before its turn comes somebody else is on it
  jest.spyOn(orders, 'lockOrder').mockImplementation(async (...args: unknown[]) => {
    if (args[1] === id) await h.set(id, { helperId: next.id, doneAt: null });
    return real(...args);
  });
  await h.orders.payUnansweredOrders();
  expect(await h.order(id)).toMatchObject({ status: 'ACCEPTED', helperId: next.id, paymentStatus: 'PAID', stripeTransferId: null });
});

it.each(['deletedAt', 'suspendedAt'])('nothing is posted or taken by an account whose %s was set after the login was checked', async (column) => {
  const { requester, helper } = await pair();
  const open = await h.paidOrder(requester);
  await h.db.getRepository(User).update([requester.id, helper.id], { [column]: new Date() });
  const gig = { title: 'Too late', rewardAmount: 20, latitude: 40.8, longitude: -73.9 };
  await expect(h.orders.createOrder(requester.id, gig)).rejects.toThrow('Unauthorized');
  await expect(h.orders.acceptOrder(open.id, helper.id)).rejects.toThrow();
  expect(await h.order(open.id)).toMatchObject({ helperId: null });
  expect(await h.db.getRepository(Order).countBy({ requesterId: requester.id })).toBe(1);
});
