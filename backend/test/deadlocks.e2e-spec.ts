import { ChatService } from '../src/chat/chat.service';
import { OrderPaymentStatus, OrderStatus } from '../src/orders/order.entity';
import { PaymentsService } from '../src/payments/payments.service';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { WalletService } from '../src/wallet/wallet.service';
import { Harness } from './harness';

/** Two transactions that take the same rows in opposite order, held at the moment where that matters. */
let h: Harness;

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());
afterEach(() => jest.restoreAllMocks());

const outcome = (work: Promise<unknown>) =>
  work.then(
    () => 'ok',
    (error) => (error.code ?? error.message) as string,
  );

/** Until this many queries stand in line for a lock. */
async function waiting(count = 1) {
  for (let i = 0; i < 200; i++) {
    const [{ n }] = await h.db.query(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (n >= count) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Nobody is waiting for a lock');
}

function hold(target: any, method: string) {
  const real = target[method].bind(target);
  let release: () => void;
  let reached: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const there = new Promise<void>((r) => (reached = r));
  jest.spyOn(target, method).mockImplementationOnce(async (...args: unknown[]) => {
    reached();
    await gate;
    return real(...args);
  });
  return { there, release: () => release() };
}

async function gig() {
  const requester = await h.user('Rita');
  const helper = await h.user('Hugo');
  const { id } = await h.acceptedOrder(requester, helper);
  return { requester, helper, id };
}

const write = (orderId: string, senderId: string) => outcome(h.get(ChatService).saveMessage(orderId, senderId, 'Done soon'));

it('the helper writes while the requester confirms a gig paid from the wallet', async () => {
  const { requester, helper, id } = await gig();
  await h.set(id, { paymentStatus: OrderPaymentStatus.NOT_REQUIRED, escrowedAmount: 20 });
  const pay = hold(h.get(WalletService), 'releaseEscrow');
  const confirming = outcome(h.orders.completeOrder(id, requester.id));
  await pay.there;
  const writing = write(id, helper.id);
  await waiting();
  pay.release();
  expect(await Promise.all([confirming, writing])).toEqual(['ok', 'ok']);
});

it('the requester writes while the same gig is opened again', async () => {
  const { requester, id } = await gig();
  const saving = hold(h.db.manager, 'transaction');
  const writing = write(id, requester.id);
  await saving.there;
  await h.set(id, { status: OrderStatus.CANCELLED, paymentStatus: OrderPaymentStatus.NOT_REQUIRED, isDemo: true });
  const lock = hold(h.get(UsersService), 'lockActiveUser');
  const reopening = outcome(h.orders.updateOrder(id, requester.id, { title: 'Again' }));
  await lock.there;
  saving.release();
  await waiting();
  lock.release();
  // The message may be refused by then, but not by the database
  expect(await writing).not.toBe('40P01');
  expect(await reopening).not.toBe('40P01');
});

it('a message and a phone that changes hands between the two in the chat', async () => {
  const { requester, helper, id } = await gig();
  // The token save takes the rows by id, the message takes the sender first
  const [reader, sender] = [requester, helper].sort((a, b) => (a.id < b.id ? -1 : 1));
  const token = `ExponentPushToken[${id}]`;
  await h.db.getRepository(User).update(reader.id, { expoPushToken: token });
  const blocker = h.db.createQueryRunner();
  await blocker.startTransaction();
  await blocker.query(`SELECT id FROM orders WHERE id = $1 FOR UPDATE`, [id]);
  const writing = write(id, sender.id);
  await waiting();
  const saving = outcome(h.get(UsersService).savePushToken(sender.id, token));
  await new Promise((r) => setTimeout(r, 200));
  await blocker.commitTransaction();
  await blocker.release();
  expect(await Promise.all([writing, saving])).toEqual(['ok', 'ok']);
});

it('a message does not wait for Stripe to make a customer', async () => {
  const { requester, helper, id } = await gig();
  await h.db.getRepository(User).update(requester.id, { stripeCustomerId: null });
  let release: (id: string) => void;
  let reached: () => void;
  const there = new Promise<void>((r) => (reached = r));
  const creating = (h.get(PaymentsService) as any).createOnce(requester.id, 'stripeCustomerId', () => {
    reached();
    return new Promise<string>((r) => (release = r));
  });
  await there;
  const writing = write(id, helper.id);
  const first = await Promise.race([writing, new Promise((r) => setTimeout(() => r('still waiting'), 3000))]);
  release(`cus_${id}`);
  await creating;
  await writing;
  expect(first).toBe('ok');
});
