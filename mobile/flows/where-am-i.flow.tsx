/** Rough, late, moving and far-flung locations. Each test says what should happen. */
import { phoneFor, type Phone } from './support';
import { accept, fillInGig, newcomer, openNearbyGig, postGig, somewhere } from './support/people';
import { paidGig } from './support/seed';
import { PIN } from './support/pin';

type Spot = { latitude: number; longitude: number };
/** A spot so many kilometres north. */
const north = ({ latitude, longitude }: Spot, km: number) => ({ latitude: latitude + km / 111.2, longitude });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What the list says about the only gig on it. */
async function inList(phone: Phone) {
  await phone.tap('Nearby');
  await phone.sees(/ away, posted/);
  return phone.lines().find((line) => / away, posted/.test(line))!.split(' away')[0];
}

/** What the map's card says about the only pin. */
async function onMap(phone: Phone) {
  await phone.tap('Map');
  await phone.sees(/^1 gig within/);
  await phone.tap(PIN);
  await phone.sees(/ away$/);
  return phone.lines().find((line) => / away$/.test(line))!.replace(' away', '');
}

test('only the approximate location is allowed: posting a gig warns that the pin may be kilometres off', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  ann.device.accuracy = 3000;
  await ann.closeApp();
  // What the phone reports can be this far from where it is
  ann.device.location = north(spot, 2.5);
  await ann.openApp();
  await ann.sees(/^No gigs within/);
  await ann.tap('Post a gig');
  await ann.sees('What do you need done?');
  const onTheForm = ann.lines();
  await ann.tap('Close');
  await fillInGig(ann, 'Help at my door');
  for (let i = 0; i < 10; i++) await ann.rest();
  const said = [...onTheForm, ...ann.lines()].join(' | ');
  expect(said).toMatch(/approximate|precise|rough|exact location/i);
});

test('only the approximate location is allowed: the helper standing at the gig is not told they are far away', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const ben = await newcomer(phoneFor('Ben'), spot);
  await postGig(ann, 'Fix the gate');
  await openNearbyGig(ben, 'Fix the gate');
  await accept(ben);
  await ben.goHome();
  // Still at the gate, but the phone only knows it within 3 km
  ben.device.accuracy = 3000;
  ben.device.location = north(spot, 1.5);
  await ben.toggle('Share my location');
  for (let i = 0; i < 10; i++) await ben.rest();
  expect(ben.device.notified.map((n) => n.body)).toEqual([]);
});

test('the location arrives late: the gig is posted once, where the phone is when it arrives', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  ann.device.gpsMs = 6000;
  await fillInGig(ann, 'Slow to find');
  // Walking on while the phone is still looking
  ann.device.location = north(spot, 0.2);
  await ann.answer('Gig posted');
  const gigs = await ann.myGigs();
  expect(gigs).toHaveLength(1);
  expect(Number(gigs[0].latitude)).toBeCloseTo(north(spot, 0.2).latitude, 4);
});

test('the form is closed while the phone is still looking for itself: nothing is posted or charged', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  ann.device.gpsMs = 3000;
  await fillInGig(ann, 'Never mind');
  await ann.tap('Close');
  await sleep(5000);
  expect({ gigs: (await ann.myGigs()).map((g) => g.title), paymentSheets: ann.device.sheetsShown }).toEqual({
    gigs: [],
    paymentSheets: 0,
  });
});

test('moved while the form was open: the gig is where they are when they send it', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'At the park');
  await ann.walkTo(north(spot, 1));
  await ann.type('Reward in dollars', '20');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  const [gig] = await ann.myGigs();
  expect(Number(gig.latitude)).toBeCloseTo(north(spot, 1).latitude, 4);
});

test('back in the app after going across town, the list and the map give the same distance', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  await paidGig(ann, 'Next door');
  const ben = await newcomer(phoneFor('Ben'), spot);
  await ben.tap('10 km');
  expect(await inList(ben)).toBe('0 m');

  // Phone in the pocket, 3 km on, and then the app is opened again
  await ben.walkTo(north(spot, 3));
  await ben.leaveAndReturn();
  await ben.tap('Map');
  await ben.tap('10 km');
  const map = await onMap(ben);
  expect(map).toBe('3 km');
  for (let i = 0; i < 10; i++) await ben.rest();
  expect(await inList(ben)).toBe(map);
});

test.each([
  ['either side of the date line', { latitude: -16.5, longitude: 179.998 }, { latitude: -16.5, longitude: -179.998 }, '390 m'],
  ['across the North Pole', { latitude: 89.998, longitude: 10 }, { latitude: 89.998, longitude: -170 }, '335 m'],
])('%s: list and map find the gig and agree on how far it is', async (_, there, here, distance) => {
  const ann = await newcomer(phoneFor('Ann'), there);
  const title = `Far-flung ${distance}`;
  const id = await paidGig(ann, title);
  const ben = await newcomer(phoneFor('Ben'), here);
  await ben.sees(title);
  expect(await inList(ben)).toBe(distance);
  expect(await onMap(ben)).toBe(distance);
  // Out of the way of the next run
  await ann.call('post', `/orders/${id}/cancel`);
});
