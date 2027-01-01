import { randomUUID } from 'crypto';
import { createServer, Server } from 'http';
import { AddressInfo } from 'net';
import { gunzipSync } from 'zlib';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PushReceiptsService } from '../src/notifications/push-receipts.service';
import { RedisService } from '../src/redis/redis.service';
import { MailService } from '../src/mail/mail.service';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/**
 * What Expo only says a quarter of an hour later: that a phone no longer has
 * the app, or that Apple or Google does not take PinGig's key. The real Expo
 * library talks to a stand-in for Expo on this machine.
 */
const values = require('expo-server-sdk/build/ExpoClientValues');
const realUrls = { sendApiUrl: values.sendApiUrl, getReceiptsApiUrl: values.getReceiptsApiUrl };
const MINUTE = 60 * 1000;

let h: Harness;
let expo: Server;
/** By push token: what Google or Apple said in the end. */
let outcome: Map<string, string>;
let sent: Map<string, string>;
let asked: string[][];
let down: boolean;

const users = () => h.db.getRepository(User);
const read = (minutesLater: number) =>
  h.get(PushReceiptsService).read((h.get(NotificationsService) as any).expo, Date.now() + minutesLater * MINUTE);
const waiting = () => h.get(RedisService).getClient().zCard('push:receipts');
const notDelivered = () => h.teamMails('Notifications do not reach phones');

async function person(name: string) {
  const user = await h.user(name);
  const token = `ExponentPushToken[${randomUUID()}]`;
  await users().update(user.id, { expoPushToken: token, pushNotificationsEnabled: true });
  return { ...user, token, tokenNow: async () => (await users().findOneByOrFail({ id: user.id })).expoPushToken };
}
const push = (to: { id: string }) => h.get(NotificationsService).sendToUser(to.id, 'Hello', 'There is news', {});

beforeAll(async () => {
  expo = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const body = JSON.parse((req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString());
      let data: unknown;
      if (req.url === '/getReceipts') {
        asked.push(body.ids);
        const receipts = body.ids.filter((id: string) => sent.has(id)).map((id: string) => {
          const error = outcome.get(sent.get(id)!);
          return [id, error ? { status: 'error', message: `It says ${error}`, details: { error } } : { status: 'ok' }];
        });
        data = Object.fromEntries(receipts);
      } else {
        data = body.map(({ to }: { to: string }) => {
          const id = randomUUID();
          sent.set(id, to);
          return { status: 'ok', id };
        });
      }
      const failing = down && req.url === '/getReceipts';
      res.writeHead(failing ? 500 : 200, { 'Content-Type': 'application/json' });
      res.end(failing ? '{}' : JSON.stringify({ data }));
    });
  });
  await new Promise<void>((r) => expo.listen(0, r));
  const base = `http://127.0.0.1:${(expo.address() as AddressInfo).port}`;
  Object.assign(values, { sendApiUrl: `${base}/send`, getReceiptsApiUrl: `${base}/getReceipts` });
  h = await Harness.start();
});
afterAll(async () => {
  Object.assign(values, realUrls);
  expo.closeAllConnections();
  expo.close();
  await h.stop();
});
beforeEach(async () => {
  outcome = new Map();
  sent = new Map();
  asked = [];
  down = false;
  await h.get(RedisService).getClient().del('push:receipts');
  await h.db.query(`DELETE FROM team_notices WHERE key LIKE 'push %'`);
});

it('a server dying while it mails the team leaves the warning to the next one', async () => {
  const ann = await person('Ann');
  outcome.set(ann.token, 'InvalidCredentials');
  (h.get(MailService).send as jest.Mock).mockImplementationOnce(() => new Promise(() => undefined));
  await push(ann);
  void read(20).catch(() => undefined);
  await new Promise((r) => setTimeout(r, 500));
  // The process dies with its mail: what it had not committed goes with it
  await h.db.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`,
  );
  await push(ann);
  await read(20);
  expect(notDelivered()).toHaveLength(1);
  h.mails.length = 0;
});

it('a phone without the app is forgotten a quarter of an hour later, and only that one', async () => {
  const [ann, ben] = [await person('Ann'), await person('Ben')];
  outcome.set(ann.token, 'DeviceNotRegistered');
  await push(ann);
  await push(ben);

  await read(10);
  expect(asked).toEqual([]);
  expect(await ann.tokenNow()).toBe(ann.token);

  await read(16);
  expect(await ann.tokenNow()).toBeNull();
  expect(await ben.tokenNow()).toBe(ben.token);
  expect(await waiting()).toBe(0);
  expect(notDelivered()).toEqual([]);
});

it('a new phone registered meanwhile keeps getting news', async () => {
  const ann = await person('Ann');
  outcome.set(ann.token, 'DeviceNotRegistered');
  await push(ann);
  await users().update(ann.id, { expoPushToken: 'ExponentPushToken[new-phone]' });
  await read(16);
  expect(await ann.tokenNow()).toBe('ExponentPushToken[new-phone]');
});

it('the team hears once a day that Google refuses the key, and nobody loses their token', async () => {
  const [ann, ben] = [await person('Ann'), await person('Ben')];
  for (const who of [ann, ben]) outcome.set(who.token, 'InvalidCredentials');
  const before = notDelivered().length;
  for (const who of [ann, ben, ann]) {
    await push(who);
    await read(16);
  }
  expect(notDelivered()).toHaveLength(before + 1);
  expect(notDelivered().at(-1)!.text).toContain('It says InvalidCredentials');
  expect(await ann.tokenNow()).toBe(ann.token);

  await h.db.query(`UPDATE team_notices SET "createdAt" = now() - interval '25 hours' WHERE key LIKE 'push %'`);
  await push(ben);
  await read(16);
  expect(notDelivered()).toHaveLength(before + 2);
});

it('too many to one phone is nobody’s fault', async () => {
  const ann = await person('Ann');
  outcome.set(ann.token, 'MessageRateExceeded');
  const before = notDelivered().length;
  await push(ann);
  await read(16);
  expect(notDelivered()).toHaveLength(before);
  expect(await ann.tokenNow()).toBe(ann.token);
});

it('while Expo has trouble the receipts wait, but not longer than Expo keeps them', async () => {
  const ann = await person('Ann');
  outcome.set(ann.token, 'DeviceNotRegistered');
  await push(ann);
  down = true;
  await expect(read(16)).rejects.toThrow();
  expect(await waiting()).toBe(1);
  down = false;
  await read(30);
  expect(await ann.tokenNow()).toBeNull();

  await push(await person('Ben'));
  asked = [];
  await read(24 * 60);
  expect(asked).toEqual([]);
  expect(await waiting()).toBe(0);
});

it('a Redis that takes the question and never answers does not keep the next run from starting', async () => {
  const silent = { zRemRangeByScore: async () => 0, zRangeByScore: () => new Promise(() => undefined) };
  const client = jest.spyOn(h.get(RedisService), 'getClient').mockReturnValue(silent as any);
  await expect(read(16)).rejects.toThrow('Redis does not answer').finally(() => client.mockRestore());
}, 15_000);

it('a receipt that Expo does not have yet is asked for again, and holds up no other', async () => {
  const [ann, ben] = [await person('Ann'), await person('Ben')];
  await h.get(PushReceiptsService).expect([{ to: ann.token }], [{ status: 'ok', id: 'late' }]);
  outcome.set(ann.token, 'DeviceNotRegistered');
  outcome.set(ben.token, 'DeviceNotRegistered');
  await push(ben);
  await read(16);
  expect(await ben.tokenNow()).toBeNull();
  expect(await ann.tokenNow()).toBe(ann.token);
  expect(await waiting()).toBe(1);

  sent.set('late', ann.token);
  await read(40);
  expect(await ann.tokenNow()).toBeNull();
  expect(await waiting()).toBe(0);
});

it('a busy day’s receipts are all read, 300 at a time', async () => {
  const messages = Array.from({ length: 700 }, (_, i) => ({ to: `ExponentPushToken[${i}]` }));
  const tickets = messages.map(({ to }) => {
    const id = randomUUID();
    sent.set(id, to);
    return { status: 'ok' as const, id };
  });
  await h.get(PushReceiptsService).expect(messages, tickets);
  await read(16);
  expect(asked.map((ids) => ids.length)).toEqual([300, 300, 100]);
  expect(await waiting()).toBe(0);
});

it('a push is sent all the same while Redis is away', async () => {
  const ann = await person('Ann');
  jest.spyOn(h.get(RedisService).getClient(), 'zAdd').mockRejectedValueOnce(new Error('Redis is away'));
  expect(await push(ann)).not.toBe(false);
  expect([...sent.values()]).toEqual([ann.token]);
});
