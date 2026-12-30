import { phoneFor } from './support';
import { fillInGig, newcomer, postGig, somewhere } from './support/people';

const GPS_MS = 6000;

test('the list and the map open without waiting for GPS', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  await postGig(ann, 'Carry boxes');

  const ben = await newcomer(phoneFor('Ben'), location);
  await ben.closeApp();
  ben.device.gpsMs = GPS_MS;
  ben.device.lastKnown = location;
  const opened = Date.now();
  await ben.openApp();
  await ben.sees('Carry boxes');
  await ben.tap('Map');
  await ben.sees(/^1 gig within/);
  expect(Date.now() - opened).toBeLessThan(GPS_MS);
});

test('a last known position elsewhere is corrected, and never used for a new gig', async () => {
  const here = somewhere();
  const before = { latitude: here.latitude + 0.2, longitude: here.longitude };
  const cat = await newcomer(phoneFor('Cat'), here);
  await postGig(cat, 'Water plants');

  const dan = await newcomer(phoneFor('Dan'), here);
  await dan.closeApp();
  dan.device.gpsMs = 2000;
  dan.device.lastKnown = before;
  await dan.openApp();
  await dan.sees('No gigs within 1 km');
  await fillInGig(dan, 'Walk my dog');
  await dan.answer('Gig posted');
  const [gig] = await dan.myGigs();
  expect(Number(gig.latitude)).toBeCloseTo(here.latitude, 4);

  await dan.sees('Water plants');
  await dan.tap('Map');
  await dan.sees(/^1 gig within/);
});

test('no last known position: a rough one from Wi-Fi is enough for the list', async () => {
  const location = somewhere();
  const eve = await newcomer(phoneFor('Eve'), location);
  await postGig(eve, 'Fix a shelf');

  const fay = await newcomer(phoneFor('Fay'), location);
  await fay.closeApp();
  fay.device.gpsMs = 10_000;
  fay.device.roughMs = 500;
  const opened = Date.now();
  await fay.openApp();
  await fay.sees('Fix a shelf');
  expect(Date.now() - opened).toBeLessThan(fay.device.gpsMs);
});
