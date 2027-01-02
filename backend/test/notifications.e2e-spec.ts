import { NotificationsService } from '../src/notifications/notifications.service';
import { SafetyService } from '../src/safety/safety.service';
import { User } from '../src/users/user.entity';
import { Harness, HOUR } from './harness';
import { LIMITS } from '../src/orders/fair-use';

// One person takes and cancels more here than anyone may (fair-use.e2e-spec.ts has the limits)
Object.assign(LIMITS, { gigsToDo: 1000, paidCancels: 1000 });

/** Who hears about a new task. Orders in the harness are posted at 40.8, -73.9. */
let h: Harness;
let requester: User;
let pushedTo: string[];

beforeAll(async () => {
  h = await Harness.start();
  const { expo } = h.get(NotificationsService) as any;
  jest.spyOn(expo, 'sendPushNotificationsAsync').mockImplementation(async (messages: any[]) => {
    pushedTo.push(...messages.map((m) => m.to));
    return [];
  });
});
afterAll(() => h.stop());
beforeEach(async () => {
  await h.db.getRepository(User).update({ pushNotificationsEnabled: true }, { pushNotificationsEnabled: false });
  requester = await h.user('Ann', false);
  pushedTo = [];
});

/** Someone `metres` north of the task, last seen five minutes ago. */
async function neighbour(name: string, metres: number, extra: Partial<User> = {}) {
  const user = await h.user(name);
  return h.db.getRepository(User).save({
    ...user,
    expoPushToken: `ExponentPushToken[${user.id}]`,
    pushNotificationsEnabled: true,
    notificationRadius: 2000,
    lastLatitude: 40.8 + metres / 111_000,
    lastLongitude: -73.9,
    lastLocationUpdatedAt: new Date(Date.now() - HOUR / 12),
    ...extra,
  });
}

it('reaches people within their own radius who were recently active and want notifications', async () => {
  const near = await neighbour('Near', 500);
  const wide = await neighbour('Wide', 4000, { notificationRadius: 5000 });
  await neighbour('Far', 3000);
  await neighbour('Narrow', 900, { notificationRadius: 500 });
  await neighbour('Muted', 100, { pushNotificationsEnabled: false });
  const thisMorning = await neighbour('This morning', 100, { lastLocationUpdatedAt: new Date(Date.now() - 23 * HOUR) });
  await neighbour('Stale', 100, { lastLocationUpdatedAt: new Date(Date.now() - 25 * HOUR) });
  await h.paidOrder(requester);
  expect(pushedTo.sort()).toEqual([near.expoPushToken, wide.expoPushToken, thisMorning.expoPushToken].sort());
});

it('skips the requester and anyone blocked in either direction', async () => {
  const safety = h.get(SafetyService);
  const poster = await neighbour('Poster', 0);
  const blocked = await neighbour('Blocked', 100);
  const blocker = await neighbour('Blocker', 100);
  const other = await neighbour('Other', 100);
  await safety.blockUser(poster.id, blocked.id);
  await safety.blockUser(blocker.id, poster.id);
  await h.paidOrder(poster);
  expect(pushedTo).toEqual([other.expoPushToken]);
});

it('says nothing about a task until it is paid for', async () => {
  await neighbour('Near', 100);
  await h.orders.createOrder(requester.id, {
    title: 'Unpaid',
    rewardAmount: 20,
    latitude: 40.8,
    longitude: -73.9,
  });
  await new Promise((r) => setTimeout(r, 200));
  expect(pushedTo).toEqual([]);
});

it('a day after someone was last here, where that was is erased, and nobody else is touched', async () => {
  const gone = await neighbour('Gone', 100, { expoPushToken: null, lastLocationUpdatedAt: new Date(Date.now() - 24 * HOUR - 1000) });
  const today = await neighbour('Today', 100, { lastLocationUpdatedAt: new Date(Date.now() - 24 * HOUR + 60_000) });
  await h.get(NotificationsService).forgetOldPositions();
  const row = (id: string) => h.db.getRepository(User).findOneByOrFail({ id });
  expect(await row(gone.id)).toMatchObject({ lastLatitude: null, lastLongitude: null, lastLocationUpdatedAt: gone.lastLocationUpdatedAt });
  expect((await row(today.id)).lastLatitude).not.toBeNull();
});
