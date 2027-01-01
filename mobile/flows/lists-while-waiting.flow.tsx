/**
 * The Nearby list while an answer is still on its way.
 */
import { phoneFor, ServerTrouble, type Phone } from './support';
import { newcomer, postGig, somewhere } from './support/people';

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

const until = async (phone: Phone, done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await phone.rest();
  expect(done()).toBe(true);
};

/** A neighbour 1.5 km from a gig, whose phone only ever has a rough position, as indoors. */
async function indoors() {
  const there = somewhere();
  await postGig(await newcomer(phoneFor('Ann'), there), 'Carry boxes');
  const here = { latitude: there.latitude + 0.0135, longitude: there.longitude };
  const ben = await newcomer(phoneFor('Ben', server), here);
  await ben.closeApp();
  ben.device.gpsMs = 60_000;
  ben.device.roughMs = 100;
  ben.device.lastKnown = null;
  await ben.openApp();
  await ben.sees('No gigs within 1 km');
  return ben;
}

test('another distance chosen while a pull-to-refresh still looks for the phone: the list is of that distance', async () => {
  const ben = await indoors();
  ben.device.roughMs = 4000;
  await ben.pullToRefresh();
  await ben.tap('5 km');
  await ben.sees('Carry boxes');
  // The refresh finds the phone only now
  for (let i = 0; i < 60; i++) await ben.rest();
  await ben.sees('Carry boxes');
  await ben.doesNotSee(/^No gigs within/);
});

test('the distance changed twice and the first answer comes last: the list stays with the second', async () => {
  const ben = await indoors();
  const release = server.hold(/^GET \/orders\/nearby.*radius=500(&|$)/);
  await ben.tap('500 m');
  await until(ben, () => release.answered());
  await ben.tap('5 km');
  await ben.sees('Carry boxes');
  release();
  for (let i = 0; i < 10; i++) await ben.rest();
  await ben.sees('Carry boxes');
});
