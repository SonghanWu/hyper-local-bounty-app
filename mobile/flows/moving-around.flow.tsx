import { Network, phoneFor, type Phone } from './support';
import { accept, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';

const android = (name: string, network?: Network) => phoneFor(name, network, 'android');

/** About 3 km north: another neighbourhood. */
const away = ({ latitude, longitude }: { latitude: number; longitude: number }) => ({
  latitude: latitude + 0.03,
  longitude,
});

const farAlerts = (phone: Phone) =>
  phone.device.notified.filter((n) => n.title === 'You are far from this gig');

test('location switched off, then refused for good: the app says so and recovers', async () => {
  const ann = android('Ann');
  ann.device.location = somewhere();
  ann.device.locationOn = false;
  await newcomer(ann, ann.device.location);
  await ann.answer('Turn on device location?', 'No thanks');
  await ann.sees('Turn on location');
  await ann.tap('Try again');
  await ann.answer('Turn on device location?', 'Turn on');
  await ann.sees(/^No gigs within/);

  await ann.closeApp();
  ann.device.locationAllowed = ann.device.locationCanAskAgain = false;
  await ann.openApp();
  await ann.sees('Turn on location');
  await ann.tap('Open Settings');
  expect(ann.device.openedLinks).toContain('settings:');
  ann.device.locationAllowed = true;
  await ann.leaveAndReturn();
  await ann.sees(/^No gigs within/);
});

test('location allowed late in Settings: the map finds the gigs here too', async () => {
  const spot = somewhere();
  const ben = await newcomer(android('Ben'), spot);
  await postGig(ben, 'Right next door');
  const ann = android('Ann');
  ann.device.locationAllowed = false;
  await newcomer(ann, spot);
  await ann.tap('Map');
  await ann.answer('Turn on location');
  await ann.tap('Nearby');
  await ann.tap('Open Settings');
  ann.device.locationAllowed = true;
  await ann.leaveAndReturn();
  await ann.sees('Right next door');
  await ann.tap('Map');
  await ann.sees('1 gig within 2 km');
});

test('after going across town, the map shows the gigs there', async () => {
  const home = somewhere();
  const ben = await newcomer(android('Ben'), away(home));
  await postGig(ben, 'Across town');
  const ann = await newcomer(android('Ann'), home);
  await ann.tap('Map');
  await ann.sees('0 gigs within 2 km');
  await ann.walkTo(away(home));
  await ann.leaveAndReturn();
  await ann.tap('Nearby');
  await ann.pullToRefresh();
  await ann.sees('Across town');
  await ann.tap('Map');
  await ann.sees('1 gig within 2 km');
});

test('a gig posted after going somewhere else is placed where the phone is now', async () => {
  const home = somewhere();
  const ann = await newcomer(android('Ann'), home);
  await ann.walkTo(away(home));
  await ann.leaveAndReturn();
  await postGig(ann, 'Help me here');
  const [gig] = await ann.myGigs();
  expect(Number(gig.latitude)).toBeCloseTo(away(home).latitude, 3);
});

/** Ann's gig, taken by Ben, who is standing at it. */
async function takenGig(network?: Network) {
  const spot = somewhere();
  const ann = await newcomer(android('Ann'), spot);
  const ben = await newcomer(android('Ben', network), spot);
  await postGig(ann, 'Fix the gate');
  await openNearbyGig(ben, 'Fix the gate');
  await accept(ben);
  await ben.back();
  await openMyGig(ann, 'Fix the gate');
  return { spot, ann, ben };
}

async function confirmDone(ann: Phone) {
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
}

async function walkAwaySharing(ben: Phone, spot: { latitude: number; longitude: number }) {
  await ben.walkTo(away(spot));
  await ben.tap('Nearby');
  await ben.toggle('Share my location');
  await ben.rest();
  await ben.rest();
}

test('the helper who walks away from an unfinished gig is told, also after reopening the app', async () => {
  const { spot, ben } = await takenGig();
  await walkAwaySharing(ben, spot);
  await ben.answer('You are far from this gig');
  expect(farAlerts(ben)).toHaveLength(1);

  await ben.closeApp();
  ben.device.notified.length = 0;
  ben.device.location = spot;
  await ben.openApp();
  await ben.tap('My gigs');
  await ben.sees(/^Helping \(1/);
  await walkAwaySharing(ben, spot);
  expect(farAlerts(ben)).toHaveLength(1);
});

test('no distance alert after marking the gig done and going home', async () => {
  const { spot, ben } = await takenGig();
  await openMyGig(ben, 'Fix the gate', 'Helping');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  await ben.back();
  await walkAwaySharing(ben, spot);
  expect(farAlerts(ben)).toHaveLength(0);
});

test('no distance alert for a gig that ended while the phone was offline', async () => {
  const network = await Network.start();
  try {
    const { spot, ann, ben } = await takenGig(network);
    network.cut();
    await confirmDone(ann);
    network.restore();
    await openMyGigsList(ben);
    await walkAwaySharing(ben, spot);
    expect(farAlerts(ben)).toHaveLength(0);
  } finally {
    network.stop();
  }
});

/** Ben looks at his list, which shows the gig as completed. */
async function openMyGigsList(ben: Phone) {
  await ben.tap('My gigs');
  await ben.tap(/^Helping \(/);
  for (let i = 0; i < 40 && !ben.reads('Completed'); i++) await ben.pullToRefresh();
  await ben.sees('Completed');
}
