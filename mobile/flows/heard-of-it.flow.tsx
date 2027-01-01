/** Somebody posts a gig: do the people who are there hear of it? */
import fs from 'fs';
import { database, phoneFor, type Phone } from './support';
import { newcomer, somewhere } from './support/people';
import { paidGig } from './support/seed';

/** Kilometres from where they were last time. */
const elsewhere = (spot: { latitude: number; longitude: number }) => ({ ...spot, latitude: spot.latitude + 0.2 });

const lastSpot = async (phone: Phone) => {
  const { user } = await phone.call('get', '/users/me');
  const [row] = database('SELECT "lastLatitude" AS latitude FROM users WHERE id = $1', [user.id]);
  return Number(row.latitude);
};

/** Wait until the server has them here. */
async function heardFrom(phone: Phone, latitude: number, ms = 5_000) {
  const end = performance.now() + ms;
  let last = await lastSpot(phone);
  while (Math.abs(last - latitude) > 0.001 && performance.now() < end) {
    await phone.rest();
    last = await lastSpot(phone);
  }
  expect(last).toBeCloseTo(latitude, 3);
}

test('indoors, where GPS never answers: the rough position is enough to hear of gigs there', async () => {
  const home = somewhere();
  const work = elsewhere(home);
  const ben = phoneFor('Ben');
  ben.device.pushToken = 'ExponentPushToken[heard-of-it-ben]';
  await newcomer(ben, home);
  await heardFrom(ben, home.latitude);
  await ben.closeApp();
  ben.device.location = work;
  ben.device.gpsMs = Infinity;
  ben.device.roughMs = 300;
  await ben.openApp();
  await ben.sees('Gigs near you');
  // Looking for a last position takes up to 5 seconds first here
  await heardFrom(ben, work.latitude, 15_000);

  // And so a gig there is news to them
  const ann = await newcomer(phoneFor('Ann'), work);
  const gig = await paidGig(ann, 'Carry boxes');
  const told = () =>
    fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8').split('\n')
      .some((line) => line.startsWith('FLOW push ') && line.includes('heard-of-it-ben') && line.includes(gig));
  for (let i = 0; i < 40 && !told(); i++) await ben.rest();
  expect(told()).toBe(true);
});

test('the same when the phone has a fresh last position: a rough one follows the silent GPS', async () => {
  const home = somewhere();
  const work = elsewhere(home);
  const cat = await newcomer(phoneFor('Cat'), home);
  await heardFrom(cat, home.latitude);
  await cat.closeApp();
  cat.device.location = work;
  cat.device.lastKnown = work;
  cat.device.gpsMs = Infinity;
  cat.device.roughMs = 300;
  await cat.openApp();
  await cat.sees('Gigs near you');
  // The exact position is given up on after 20 seconds
  await heardFrom(cat, work.latitude, 30_000);
});
