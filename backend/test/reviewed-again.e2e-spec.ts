import { randomUUID } from 'crypto';
import { allTold } from '../src/common/before-leaving';
import { NotificationsService } from '../src/notifications/notifications.service';
import { OrderStatus } from '../src/orders/order.entity';
import { User } from '../src/users/user.entity';
import { UsersService } from '../src/users/users.service';
import { Harness } from './harness';

/** Found by reading the services through once more. */
jest.setTimeout(60000);

let h: Harness;
let ann: User; // posts gigs
let ben: User; // helps
let cat: User; // lives nearby
let pushes: any[] = [];
let deliver: jest.SpyInstance;

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async () => {});
  deliver = jest.spyOn(h.get(NotificationsService) as any, 'deliver').mockImplementation(async (messages: any) => {
    pushes.push(...messages);
  });
});
afterAll(() => h.stop());

const settle = () => new Promise((r) => setTimeout(r, 300));

beforeEach(async () => {
  await settle();
  // Nobody from the test before is nearby
  await h.db.query('UPDATE users SET "lastLatitude" = NULL, "lastLongitude" = NULL');
  [ann, ben, cat] = [await h.user('Ann', false), await h.user('Ben'), await h.user('Cat')];
  await h.db.getRepository(User).update(cat.id, {
    expoPushToken: `ExponentPushToken[${cat.id}]`,
    pushNotificationsEnabled: true,
    lastLatitude: 40.8,
    lastLongitude: -73.9,
    lastLocationUpdatedAt: new Date(),
  });
  await settle();
  pushes = [];
  h.mails.length = 0;
});

/** A gig taken long enough ago to be announced again when its helper leaves. */
async function takenAWhile() {
  const order = await h.acceptedOrder(ann, ben);
  await h.set(order.id, { acceptedAt: new Date(Date.now() - 30 * 60_000) });
  await settle();
  pushes = [];
  h.mails.length = 0;
  return order;
}

describe('A helper leaves the gig of a suspended account', () => {
  it('refunds it instead of opening it to others again', async () => {
    const order = await takenAWhile();
    await h.get(UsersService).suspend(ann.id);

    await h.orders.cancelOrder(order.id, ben.id);
    await settle();

    expect(await h.order(order.id)).toMatchObject({ status: OrderStatus.CANCELLED, paymentStatus: 'REFUNDED' });
    expect(pushes).toEqual([]);
    expect(h.mails.filter((m) => m.to === ann.email)).toEqual([
      expect.objectContaining({ text: expect.stringContaining('your account is suspended') }),
    ]);
  });
});

/** Holds the next alert to those nearby until it is let go. */
function slowAlert() {
  let release: () => void;
  const gate = new Promise<void>((r) => (release = r));
  deliver.mockImplementationOnce(() => gate);
  return () => release();
}

/** Whether a shutdown, or a script that is about to exit, waits for the alert. */
async function isWaitedFor(release: () => void) {
  await settle();
  let left = false;
  const leaving = allTold(5000).then(() => (left = true));
  await settle();
  const leftEarly = left;
  release();
  await leaving;
  return !leftEarly;
}

describe('An alert about a nearby gig is not lost when the server stops', () => {
  it('when the gig is open again', async () => {
    const order = await takenAWhile();
    const release = slowAlert();
    await h.orders.cancelOrder(order.id, ben.id);
    expect(await isWaitedFor(release)).toBe(true);
  });

  it('when a gig is posted without card payments', async () => {
    const payments = h.payments as unknown as { enabled: boolean };
    payments.enabled = false;
    await h.db.getRepository(User).update(ann.id, { balance: 100 });
    const release = slowAlert();
    await h.orders.createOrder(ann.id, { id: randomUUID(), title: 'Mow', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
    payments.enabled = true;
    expect(await isWaitedFor(release)).toBe(true);
  });
});
