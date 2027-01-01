/** Someone who has used the app for years: long lists, and the few things that still matter in them. */
import { database, type Phone } from './support';
import { accept, neighbours, openMyGig, openNearbyGig, postGig } from './support/people';

const idOf = async (phone: Phone) => (await phone.call('get', '/auth/me')).id as string;
const rows = (phone: Phone, pattern: RegExp) => phone.lines().filter((line) => pattern.test(line));

/** Finished gigs from one person for another, an hour apart. `first` is the oldest. */
function history(requester: string, helper: string, word: string, count: number, at: { latitude: number; longitude: number }) {
  database(
    `INSERT INTO orders (title, "rewardAmount", status, "paymentStatus", latitude, longitude, "requesterId", "helperId",
                         "acceptedAt", "completedAt", "createdAt", "updatedAt")
     SELECT $1 || ' ' || n, 20, 'COMPLETED', 'PAID_OUT', $2, $3, $4::uuid, $5::uuid, at, at, at, at
     FROM (SELECT n, now() AT TIME ZONE 'UTC' - ($6::int + 1 - n) * interval '1 hour' AS at
           FROM generate_series(1, $6::int) n) g`,
    [word, at.latitude, at.longitude, requester, helper, count],
  );
}

test('hundreds of payments: the Wallet draws only the rows near the screen, and the first one still opens', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  history(await idOf(ann), await idOf(ben), 'Errand', 120, ann.device.location);

  await ben.tap('Wallet');
  await ben.sees('Earned: Errand 120');
  expect(rows(ben, /^Earned: /)[0]).toBe('Earned: Errand 120');
  expect(rows(ben, /^Earned: /).length).toBeLessThan(40);

  expect(await ben.readThrough(/^Earned: Errand \d+$/)).toHaveLength(120);
  // Still all of them after pulling to refresh
  await ben.pullToRefresh();
  for (let y = 0; y <= 12_000 && !ben.reads('Earned: Errand 1'); y += 350) await ben.scrollTo(y);
  await ben.tap('Earned: Errand 1');
  await ben.sees('Requester');
});

test('an old gig that needs an answer among hundreds of finished ones is listed, says so, and opens', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Paint the fence');
  await openNearbyGig(ben, 'Paint the fence');
  await accept(ben);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  // Posted before all the others
  database(`UPDATE orders SET "createdAt" = now() - interval '2 years' WHERE title = 'Paint the fence'`);
  history(await idOf(ann), await idOf(ben), 'Chore', 100, ann.device.location);

  await ann.tap('My gigs');
  await ann.sees('Posted (101)');
  await ann.sees('Chore 100');
  expect(rows(ann, /^Chore \d+$/)[0]).toBe('Chore 100');
  expect(rows(ann, /^Chore \d+$/).length).toBeLessThan(40);
  expect(await ann.readThrough(/^(Chore \d+|Ben says it's done: please check)$/)).toHaveLength(101);
  await openMyGig(ann, 'Paint the fence');
});

test('sixty gigs at one spot: one pin, and the card reaches each of them', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  database(
    `INSERT INTO orders (title, "rewardAmount", status, "paymentStatus", latitude, longitude, "requesterId", "createdAt")
     SELECT 'Box ' || n, 20, 'PENDING', 'PAID', $1, $2, $3::uuid, now() AT TIME ZONE 'UTC' - (61 - n) * interval '1 minute'
     FROM generate_series(1, 60) n`,
    [ann.device.location.latitude, ann.device.location.longitude, await idOf(ann)],
  );

  await ben.tap('Map');
  await ben.tap('60 gigs here');
  await ben.sees('Box 1');
  expect(rows(ben, /^Box \d+$/)).toHaveLength(60);
  await ben.tap('Box 1');
  await ben.sees('Requester');
});

test('a chat of 1,500 messages opens at the newest, without drawing them all', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Walk the dog');
  await openNearbyGig(ben, 'Walk the dog');
  await accept(ben);
  database(
    `INSERT INTO chat_messages ("orderId", "senderId", message, "createdAt")
     SELECT o.id, $1::uuid, 'Note ' || n, o."acceptedAt" + n * interval '10 milliseconds'
     FROM orders o, generate_series(1, 1500) n WHERE o.title = 'Walk the dog' AND o."requesterId" = $2::uuid`,
    [await idOf(ben), await idOf(ann)],
  );

  await openMyGig(ann, 'Walk the dog');
  await ann.tap('Chat with Ben');
  await ann.sees('Note 1500');
  expect(rows(ann, /^Note \d+$/).length).toBeLessThan(100);
});
