import { ChatService } from '../src/chat/chat.service';
import { MailService } from '../src/mail/mail.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { Harness } from './harness';

/** A deploy stops the server between the commit and the telling. */
const pause = (ms = 300) => new Promise((resolve) => setTimeout(resolve, ms));

/** Holds the first call until released, and notes what did get out. */
function heldSend(service: object, method: string) {
  // The harness mocks some already: spyOn gives that same mock back
  const real = (service as any)[method].getMockImplementation?.() ?? (service as any)[method];
  const out: unknown[][] = [];
  let release: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const spy = jest.spyOn(service as any, method).mockImplementation(async (...args: unknown[]) => {
    await gate;
    out.push(args);
    return real?.apply(service, args);
  });
  return { out, spy, release: () => release() };
}

describe('A graceful stop waits for what is being told', () => {
  let h: Harness;
  let stopped: boolean;
  beforeEach(async () => {
    h = await Harness.start();
    stopped = false;
  });
  afterEach(async () => {
    if (!stopped) await h.stop();
    jest.restoreAllMocks();
  });

  async function stopWhileHeld(send: ReturnType<typeof heldSend>) {
    await pause();
    expect(send.spy).toHaveBeenCalled();
    let left = false;
    const leaving = h.stop().then(() => (left = true));
    stopped = true;
    await pause(1000);
    const leftEarly = left;
    send.release();
    await leaving;
    expect(leftEarly).toBe(false);
    expect(send.out).toHaveLength(1);
  }

  it('the mail about a late payment that is refunded', async () => {
    const requester = await h.user('Rita', false);
    const where = { latitude: 59.33, longitude: 18.06, address: 'Main Street 1' };
    const order = await h.orders.createOrder(requester.id, { title: 'Carry boxes', description: 'Two boxes', rewardAmount: 20, ...where } as any);
    const full = await h.order(order.id);
    await h.orders.cancelOrder(order.id, requester.id);
    await pause();
    const mail = heldSend(h.get(MailService), 'send');
    await h.webhook('payment_intent.succeeded', { id: full.paymentIntentId, latest_charge: `ch_${order.id}`, metadata: { orderId: order.id } });
    await stopWhileHeld(mail);
  });

  it('the push about a chat message', async () => {
    const [requester, helper] = [await h.user('Rita', false), await h.user('Hal')];
    const order = await h.acceptedOrder(requester, helper);
    await pause();
    const push = heldSend(h.get(NotificationsService), 'sendToUser');
    await h.get(ChatService).saveMessage(order.id, requester.id, 'On my way');
    await stopWhileHeld(push);
  });

  it('the push for a request that is still being answered when the stop comes', async () => {
    const [requester, helper] = [await h.user('Rita', false), await h.user('Hal')];
    const order = await h.acceptedOrder(requester, helper);
    await pause();
    const check = heldSend(h.orders, 'markDone');
    const push = jest.spyOn(h.get(NotificationsService), 'sendToUser');
    let sent = 0;
    push.mockImplementation(async () => {
      await pause(500);
      await h.db.query('SELECT 1');
      sent++;
      return undefined;
    });
    const request = h.http('POST', `/orders/${order.id}/mark-done`, { as: helper });
    await pause();
    const leaving = h.stop();
    stopped = true;
    await pause();
    check.release();
    await request;
    await leaving;
    expect(sent).toBe(1);
  });
});
