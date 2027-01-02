import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { gunzipSync } from 'zlib';
import { NotificationsService } from '../src/notifications/notifications.service';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/** Pushes, through the real Expo library, to a push service of our own on this machine. */
const expoValues = require('expo-server-sdk/build/ExpoClientValues');
let h: Harness;
let expo: Server;
const realUrl = expoValues.sendApiUrl;

interface Push { to: string; title: string; body: string; data: any }
type Answer = { status: number; body: string } | 'hang';
const accept = (messages: Push[]): Answer => ({ status: 200, body: JSON.stringify({ data: messages.map(() => ({ status: 'ok', id: 'r' })) }) });
let answer: (messages: Push[]) => Answer = accept;
/** Every push the service took, and every request it got. */
const delivered: Push[] = [];
let requests = 0;

jest.setTimeout(30000);
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: () => unknown, ms = 15000) => {
  for (const end = Date.now() + ms; !(await what()); await pause(20)) {
    if (Date.now() > end) throw new Error(`Never happened: ${what}`);
  }
};

beforeAll(async () => {
  expo = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let raw = Buffer.concat(chunks);
      if (req.headers['content-encoding'] === 'gzip') raw = gunzipSync(raw);
      const messages: Push[] = JSON.parse(raw.toString());
      requests += 1;
      const a = answer(messages);
      if (a === 'hang') return;
      if (a.status === 200 && a.body.includes('"data"')) delivered.push(...messages);
      res.writeHead(a.status, { 'Content-Type': 'application/json' }).end(a.body);
    });
  });
  await new Promise<void>((r) => expo.listen(0, r));
  expoValues.sendApiUrl = `http://127.0.0.1:${(expo.address() as AddressInfo).port}/push`;
  h = await Harness.start();
  (h.get(NotificationsService) as any).expo.retryMinTimeout = 10;
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(async () => {
  expoValues.sendApiUrl = realUrl;
  expo.closeAllConnections(); // ends any push left hanging
  expo.close();
  await h.stop();
});
beforeEach(async () => {
  // Nobody left over from other files is nearby
  await h.db.getRepository(User).update({ pushNotificationsEnabled: true }, { pushNotificationsEnabled: false });
  answer = accept;
  delivered.length = 0;
  requests = 0;
});

const phone = (user: User) => `ExponentPushToken[${user.id}]`;
/** Someone with the app on their phone, standing where the harness posts gigs. */
async function person(name: string, nearby = false) {
  const user = await h.user(name, true, { phone: `+1${Math.floor(1e9 + Math.random() * 9e9)}` });
  await h.http('POST', '/users/push-token', { as: user, body: { expoPushToken: phone(user) } });
  if (nearby) {
    await h.db.getRepository(User).update(user.id, { lastLatitude: 40.8, lastLongitude: -73.9, lastLocationUpdatedAt: new Date() });
  }
  return user;
}
const to = (user: User) => delivered.filter((p) => p.to === phone(user)).map((p) => p.body);
const act = async (user: User, path: string, body: unknown = {}) =>
  expect((await h.http('POST', path, { as: user, body })).status).toBeLessThan(300);
/** Wait for the pushes so far, so the next step's can't overtake them. */
const arrived = (count: number) => until(() => delivered.length >= count);

describe('Who hears what over the life of a gig', () => {
  it('each step reaches one person, in plain words, with nothing private', async () => {
    const [ann, ben, cat] = [await person('Ann'), await person('Ben', true), await person('Cat', true)];
    const order = await h.paidOrder(ann, 25);
    await arrived(2);
    const id = `/orders/${order.id}`;
    await h.set(order.id, { description: 'Door code 4711' });
    await act(ben, `${id}/accept`);
    await arrived(3);
    await act(ben, `${id}/cancel`);
    await arrived(4);
    await act(cat, `${id}/accept`);
    await arrived(5);
    await h.say(order, cat, 'My number is private');
    await act(cat, `${id}/mark-done`);
    await arrived(6);
    await act(ann, `${id}/dispute`);
    await arrived(7);
    await h.orders.resolveDispute(order.id, 'payout');
    await arrived(9);

    // From where they stand to the gig's public spot
    const newGig = expect.stringMatching(/^Carry boxes - \$25\.00 \(\d+ m away\)$/);
    const settled = 'PinGig reviewed the dispute about "Carry boxes" and paid the helper.';
    expect(to(ann)).toEqual([
      'Ben accepted "Carry boxes".',
      'Your helper dropped out of "Carry boxes". Other people can take it again.',
      'Cat accepted "Carry boxes".',
      expect.stringContaining('Your helper finished "Carry boxes"'),
      settled,
    ]);
    expect(to(ben)).toEqual([newGig]);
    expect(to(cat)).toEqual([newGig, expect.stringContaining('reported a problem with "Carry boxes"'), settled]);
    const everything = JSON.stringify(delivered.map(({ title, body, data }) => ({ title, body, data })));
    for (const secret of ['4711', 'private', '@test.com', ann.phone, cat.phone, 'acct_', 'pi_']) {
      expect(everything).not.toContain(secret);
    }
    for (const p of delivered) expect(p.data.orderId).toBe(order.id);
  });

  it('a cancellation: asked, declined, then agreed, each told to the other person', async () => {
    const [ann, ben] = [await person('Ann'), await person('Ben')];
    const [first, second] = [await h.acceptedOrder(ann, ben), await h.acceptedOrder(ann, ben)];
    await arrived(2);
    delivered.length = 0;
    await act(ann, `/orders/${first.id}/cancel`);
    await arrived(1);
    await act(ben, `/orders/${first.id}/cancel-request/approve`);
    await arrived(2);
    await act(ann, `/orders/${second.id}/cancel`);
    await arrived(3);
    await act(ben, `/orders/${second.id}/cancel-request/decline`);
    await arrived(4);
    expect(to(ben)).toEqual(Array(2).fill(expect.stringContaining('wants to cancel')));
    expect(to(ann)).toEqual([
      expect.stringContaining('cancelled and the reward refunded'),
      expect.stringContaining('declined to cancel'),
    ]);
  });

  it('Stripe confirming a payment twice at once tells each neighbour once', async () => {
    const [ann, ben] = [await person('Ann'), await person('Ben', true)];
    const { id } = await h.orders.createOrder(ann.id, { title: 'Walk dog', rewardAmount: 20, latitude: 40.8, longitude: -73.9 });
    await h.payments.preparePayment(await h.order(id), ann);
    const { paymentIntentId } = await h.order(id);
    const paid = () => h.webhook('payment_intent.succeeded', { id: paymentIntentId, metadata: { orderId: id } });
    await Promise.all([paid(), paid()]);
    await paid();
    expect(to(ben)).toEqual([expect.stringMatching(/^Walk dog - \$20\.00 \(\d+ m away\)$/)]);
    expect(to(ann)).toEqual([]);
  });
});

describe('Which phone', () => {
  it('one with notifications turned off in Settings is not counted on, but says so only for itself', async () => {
    const ann = await person('Ann');
    const token = async () => (await h.db.getRepository(User).findOneByOrFail({ id: ann.id })).expoPushToken;
    const off = (expoPushToken: unknown) => h.http('DELETE', '/users/push-token', { as: ann, body: { expoPushToken } });
    // Her old phone, while the new one has taken over
    expect((await off('ExponentPushToken[old-phone]')).status).toBe(200);
    expect(await token()).toBe(phone(ann));
    for (const odd of [undefined, null, 7, {}, ['x'], '']) expect((await off(odd)).status).toBe(400);
    expect(await token()).toBe(phone(ann));
    // Somebody else's phone is not theirs to turn off, e.g. one they passed on
    const ben = await person('Ben');
    expect((await h.http('DELETE', '/users/push-token', { as: ben, body: { expoPushToken: phone(ann) } })).status).toBe(200);
    expect(await token()).toBe(phone(ann));
    expect((await off(phone(ann))).status).toBe(200);
    expect(await token()).toBeNull();
  });

  it('a phone passed to someone else gets only their news; a logged-out one gets none', async () => {
    const [ann, ben] = [await person('Ann'), await person('Ben')];
    const [eve, fay] = [await person('Eve'), await person('Fay')];
    // Eve signs in on Ann's phone
    await h.http('POST', '/users/push-token', { as: eve, body: { expoPushToken: phone(ann) } });
    const hers = await h.acceptedOrder(ann, ben);
    // Fay logged out without a connection, and the app reports it later
    await h.db.getRepository(User).update(fay.id, { lastLatitude: 40.8, lastLongitude: -73.9, lastLocationUpdatedAt: new Date() });
    await h.http('POST', '/auth/forget-phone', { body: { expoPushToken: phone(fay) } });
    // She may have switched alerts off while there was no connection
    expect(await h.db.getRepository(User).findOneBy({ id: fay.id })).toMatchObject({ lastLatitude: null, lastLongitude: null });
    await h.acceptedOrder(fay, ben);
    const eves = await h.acceptedOrder(eve, ben);
    await arrived(1);
    await pause(300);
    expect(delivered.map((p) => [p.to, p.data.orderId])).toEqual([[phone(ann), eves.id]]);
    expect(delivered.map((p) => p.data.orderId)).not.toContain(hers.id);
  });
});

describe('When the push service misbehaves', () => {
  it('a "slow down" answer is retried, and the push arrives once', async () => {
    const [ann, ben] = [await person('Ann'), await person('Ben')];
    answer = (m) => (requests === 1 ? { status: 429, body: '{"errors":[{"code":"TOO_MANY_REQUESTS","message":"slow down"}]}' } : accept(m));
    await h.acceptedOrder(ann, ben);
    await arrived(1);
    expect(to(ann)).toHaveLength(1);
  });

  it.each<[string, Answer]>([
    ['is broken', { status: 500, body: 'Internal Server Error' }],
    ['answers nonsense', { status: 200, body: '<html>' }],
    ['refuses', { status: 400, body: '{"errors":[{"code":"BAD","message":"no"}]}' }],
    ['never answers', 'hang'],
  ])('gigs go on when it %s', async (_, reply) => {
    // (With nobody nearby when it hangs: Stripe's confirmation waits for that push)
    const [ann, ben] = [await person('Ann'), await person('Ben', reply !== 'hang')];
    answer = () => reply;
    const order = await h.paidOrder(ann);
    await act(ben, `/orders/${order.id}/accept`);
    await act(ben, `/orders/${order.id}/mark-done`);
    await act(ann, `/orders/${order.id}/complete`);
    expect(h.transfersFor(order)).toHaveLength(1);
  });

  it('one uninstalled phone among many does not stop the others', async () => {
    const [ann, ben, cat] = [await person('Ann'), await person('Ben', true), await person('Cat', true)];
    answer = (messages) => ({
      status: 200,
      body: JSON.stringify({
        data: messages.map((m) =>
          m.to === phone(ben) ? { status: 'error', message: 'gone', details: { error: 'DeviceNotRegistered' } } : { status: 'ok', id: 'r' },
        ),
      }),
    });
    await h.paidOrder(ann);
    expect(to(cat)).toHaveLength(1);
  });
});
