/**
 * The approximate place: people who haven't taken a gig see it at the middle of
 * its grid cell; the requester and the accepted helper see the exact place.
 * Each test says what every phone should be told, and when.
 */
import fs from 'fs';
import { distanceBetween } from '../src/utils/distance';
import { formatDistance } from '../src/utils/format';
import { phoneFor, type Phone } from './support';
import { Faulty } from './support/faults';
import { accept, emailFor, logIn, newcomer, openMyGig, openNearbyGig, postGig, publicSpot, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';
import { PIN } from './support/pin';

type Spot = { latitude: number; longitude: number };
/** A spot so many meters north. */
const north = ({ latitude, longitude }: Spot, meters: number) => ({
  latitude: latitude + meters / 111_200,
  longitude,
});
/** A spot in the cell around this middle, this many degrees off it. */
const off = ({ latitude, longitude }: Spot, up: number, right = 0) => ({
  latitude: latitude + up,
  longitude: longitude + right,
});

const ABOUT = 'Shows about where it is. You get the exact place when you accept.';
const FAR = 'You are far from this gig';

/**
 * Wait for the open page to catch up with someone else's doing. Moving the clock
 * on can reconnect a phone, which then updates without saying so.
 */
async function heard(phone: Phone, shows: () => boolean) {
  for (const end = realNow() + 15_000; !shows() && realNow() < end; ) await phone.rest();
  expect(shows()).toBe(true);
  phone.putAway();
}

/** The phones' clocks can be moved on, instead of waiting. */
const realNow = Date.now.bind(Date);
let ahead = 0;
beforeAll(() => void jest.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead));

async function rests(phone: Phone, times = 8) {
  for (let i = 0; i < times; i++) await phone.rest();
}

/** Some time later the phone finds itself somewhere else. */
async function walk(phone: Phone, spot: Spot, seconds = 600) {
  ahead += seconds * 1000;
  await phone.walkTo(spot);
  await rests(phone, 4);
}

/** The distance alerts this phone has shown since last asked, then put them away. */
function warnings(phone: Phone) {
  const bodies = phone.device.notified.filter((n) => n.title === FAR).map((n) => n.body);
  phone.device.notified.length = 0;
  phone.device.dialogs.splice(0, Infinity, ...phone.device.dialogs.filter((d) => d.title !== FAR));
  return bodies;
}
const farFrom = (title: string, meters: number) => `"${title}" - You are ${meters} m away (max: 500 m)`;

async function share(phone: Phone) {
  await phone.tap('Nearby');
  ahead += 30_000;
  for (const end = realNow() + 15_000; !phone.buttons().includes('Post a gig') && realNow() < end; ) await phone.rest();
  await phone.toggle('Share my location');
  await rests(phone, 4);
}

/** Where "Open in Maps" on the open gig page would take them. */
async function maps(phone: Phone): Promise<Spot> {
  phone.device.openedLinks.length = 0;
  await phone.tap(/^Open in Maps/);
  for (let i = 0; i < 100 && !phone.device.openedLinks.length; i++) await phone.rest();
  const [, latitude, longitude] = phone.device.openedLinks[0].match(/(-?\d+\.\d+),(-?\d+\.\d+)/)!;
  return { latitude: Number(latitude), longitude: Number(longitude) };
}

/** The open gig page says "about" and leads to the middle of the cell. */
async function toldAbout(phone: Phone, exact: Spot) {
  await phone.sees(ABOUT);
  expect(distanceBetween(await maps(phone), publicSpot(exact))).toBeLessThan(0.5);
}

/** The open gig page leads to the door itself. */
async function toldExactly(phone: Phone, exact: Spot) {
  await phone.doesNotSee(ABOUT);
  expect(distanceBetween(await maps(phone), exact)).toBeLessThan(0.5);
}

const pins = (phone: Phone) => phone.elements().filter((n) => PIN.test(n.props.accessibilityLabel ?? '') && n.props.onClick);

async function openPin(phone: Phone, index: number) {
  // As the native map does; with two pins there is no telling them apart by label
  (pins(phone)[index].props as any).onClick({});
  await rests(phone, 2);
}

/** The "… away" lines on screen. */
const distances = (phone: Phone) => phone.lines().filter((line) => / away/.test(line));
const metersSaid = (text: string) => {
  const [, value, unit] = text.match(/([\d.]+) ?(k?m) away/)!;
  return Number(value) * (unit === 'km' ? 1000 : 1);
};

test('one gig from posting to payment: list, map, gig page and alerts tell each phone what it may know', async () => {
  const cell = somewhere();
  const home = off(cell, 0.0008); // 89 m north of where others see it
  const [ann, ben, cat] = [
    await newcomer(phoneFor('Ann'), home),
    await newcomer(phoneFor('Ben'), north(home, 1500)),
    await newcomer(phoneFor('Cat'), home),
  ];
  await setUpPayouts(ben);
  await setUpPayouts(cat);
  await postGig(ann, 'Water the garden');
  await openMyGig(ann, 'Water the garden');
  await toldExactly(ann, home);

  // Ben, 1.5 km off: the list and the map measure to the middle of the cell
  const toMiddle = distanceBetween(ben.device.location, publicSpot(home));
  await ben.tap('2 km');
  await ben.tap('Nearby');
  await ben.pullToRefresh();
  await ben.sees(/ away, posted/);
  const [listedAs] = distances(ben);
  const about = listedAs.split(' away')[0];
  expect(Math.abs(metersSaid(listedAs) - toMiddle)).toBeLessThan(toMiddle * 0.01 + 50);
  await ben.tap('Map');
  await ben.sees('1 gig within 2 km');
  await openPin(ben, 0);
  await ben.sees(`${about} away`);
  await ben.tap('Water the garden');
  await toldAbout(ben, home);

  // Accepting from the map gives the door
  await accept(ben);
  await toldExactly(ben, home);
  await ben.goBack();
  await ben.doesNotSee('Water the garden');
  await heard(ann, () => ann.reads('Chat with Ben'));
  await toldExactly(ann, home);

  // The alerts are measured to the door: 450 m north of it is 539 m from the middle
  await share(ben);
  await walk(ben, north(home, 900));
  expect(warnings(ben)).toEqual([]); // still on the way
  await walk(ben, home);
  await walk(ben, north(home, 450));
  expect(warnings(ben)).toEqual([]);
  await walk(ben, north(home, 600));
  expect(warnings(ben)).toEqual([farFrom('Water the garden', 600)]);

  await openMyGig(ben, 'Water the garden', 'Helping');
  await toldExactly(ben, home);
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  await toldAbout(ben, home);
  await walk(ben, north(home, 1500));
  expect(warnings(ben)).toEqual([]);
  await ben.goBack();
  await ben.sees('Helping (0)');
  await heard(ann, () => !ann.reads('Chat with Ben') && ann.hasButton('Edit gig'));
  await toldExactly(ann, home);

  await openNearbyGig(cat, 'Water the garden');
  await toldAbout(cat, home);
  await accept(cat);
  await toldExactly(cat, home);
  await ben.tap('Nearby');
  await ben.pullToRefresh();
  await ben.sees('No gigs within 2 km');
  await heard(ann, () => ann.reads('Chat with Cat'));
  await cat.tap('Mark as done');
  await cat.answer('Work finished?', 'Mark as done');
  await cat.sees('Waiting for confirmation');
  await heard(ann, () => ann.hasButton("Confirm it's done"));
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await toldExactly(ann, home);
  await heard(cat, () => cat.reads('Completed'));
  await toldExactly(cat, home);
}, 180_000);

test('a gig page left open while someone else accepts never turns exact, and then says it is gone', async () => {
  const home = off(somewhere(), 0.0008);
  const [ann, ben, cat, dee] = [
    await newcomer(phoneFor('Ann'), home),
    await newcomer(phoneFor('Ben'), home),
    await newcomer(phoneFor('Cat'), home),
    await newcomer(phoneFor('Dee'), home),
  ];
  await setUpPayouts(ben);
  await paidGig(ann, 'Carry a sofa');
  for (const phone of [cat, dee, ben]) await openNearbyGig(phone, 'Carry a sofa');
  await accept(ben);
  await rests(cat);
  await toldAbout(cat, home);
  await toldAbout(dee, home);

  await cat.tap(/^Accept for \$/);
  await cat.answer('Accept this gig?', 'Accept');
  await cat.answer('Could not accept this gig');
  await cat.sees('Gigs near you');
  await cat.doesNotSee('Carry a sofa');

  await dee.leaveAndReturn();
  await dee.answer('No longer available');
  await dee.sees('Gigs near you');
  await toldExactly(ben, home);
}, 90_000);

test('the signal goes just as they accept: "about" until the page has heard, then the door, and alerts for it', async () => {
  const home = off(somewhere(), 0.0008);
  const faulty = await Faulty.start();
  try {
    const ann = await newcomer(phoneFor('Ann'), home);
    const ben = await newcomer(phoneFor('Ben', faulty), home);
    await setUpPayouts(ben);
    await paidGig(ann, 'Walk the dog');
    await share(ben);
    await openNearbyGig(ben, 'Walk the dog');

    faulty.next = 'slow';
    await ben.tap(/^Accept for \$/);
    await ben.answer('Accept this gig?', 'Accept');
    for (const end = realNow() + 15_000; (await ann.myGigs())[0].status !== 'ACCEPTED' && realNow() < end; ) await ben.rest();
    faulty.cut();
    await ben.answer('Could not accept this gig');
    await toldAbout(ben, home);
    await walk(ben, north(home, 900));
    expect(warnings(ben)).toEqual([]);
    await walk(ben, home);

    faulty.restore();
    await ben.sees(`Chat with Ann`);
    await toldExactly(ben, home);
    await walk(ben, north(home, 600));
    expect(warnings(ben)).toEqual([farFrom('Walk the dog', 600)]);
  } finally {
    faulty.stop();
  }
}, 120_000);

test('two neighbours in one building and one in the next cell: two pins, and accepting one tells nothing of the others', async () => {
  const cell = somewhere();
  const [flat1, flat2, over] = [off(cell, 0.0006, 0.0003), off(cell, -0.0006, -0.0003), off(cell, 0.0026)];
  const [ann, amy, abe] = [
    await newcomer(phoneFor('Ann'), flat1),
    await newcomer(phoneFor('Amy'), flat2),
    await newcomer(phoneFor('Abe'), over),
  ];
  await paidGig(ann, 'Feed the fish');
  await paidGig(amy, 'Post a parcel');
  await paidGig(abe, 'Fix a shelf');
  const ben = await newcomer(phoneFor('Ben'), north(cell, -300));
  await setUpPayouts(ben);

  const inBuilding = distanceBetween(ben.device.location, publicSpot(flat1));
  const nextDoor = distanceBetween(ben.device.location, publicSpot(over));
  await ben.sees('Fix a shelf');
  await ben.sees('Feed the fish');
  await ben.sees('Post a parcel');
  // The server measures on a spheroid, so allow it a percent
  const near = (line: string, meters: number) => Math.abs(metersSaid(line) - meters) < meters * 0.01 + 2;
  expect(distances(ben).filter((line) => near(line, inBuilding))).toHaveLength(2);

  await ben.tap('Map');
  await ben.sees('3 gigs within 2 km');
  expect(pins(ben)).toHaveLength(2);
  const cards: string[][] = [];
  for (const pin of [0, 1]) {
    await openPin(ben, pin);
    cards.push(distances(ben));
    await ben.tap('Close');
  }
  const [pair, single] = cards[0].length === 2 ? cards : [cards[1], cards[0]];
  expect(pair).toHaveLength(2);
  expect(pair[0]).toBe(pair[1]);
  expect(near(pair[0], inBuilding)).toBe(true);
  expect(single).toHaveLength(1);
  expect(near(single[0], nextDoor)).toBe(true);

  await openPin(ben, cards[0].length === 2 ? 0 : 1);
  await ben.tap('Feed the fish');
  await toldAbout(ben, flat1);
  await accept(ben);
  await toldExactly(ben, flat1);
  await ben.goBack();
  await ben.sees('2 gigs within 2 km');
  await ben.doesNotSee('Feed the fish');
  await ben.tap('Post a parcel');
  await toldAbout(ben, flat2);
}, 120_000);

test('the requester always has the door: My gigs, after editing, from far away, and a second gig from elsewhere', async () => {
  const cell = somewhere();
  const home = off(cell, 0.0008);
  const work = off(cell, 0.0086);
  const ann = await newcomer(phoneFor('Ann'), home);
  const ben = await newcomer(phoneFor('Ben'), home);
  await postGig(ann, 'Mow the lawn');
  await openMyGig(ann, 'Mow the lawn');
  await toldExactly(ann, home);

  // Reworded from across town: the gig stays where it was posted
  await walk(ann, work);
  await ann.tap('Edit gig');
  await ann.type('What do you need done?', 'Mow the back lawn');
  await ann.tap('Save changes');
  await ann.savedChanges();
  await ann.sees('Mow the back lawn');
  await toldExactly(ann, home);
  await openNearbyGig(ben, 'Mow the back lawn');
  await toldAbout(ben, home);
  await ben.goBack();

  await ann.goHome();
  await postGig(ann, 'Water the office plants');
  await openMyGig(ann, 'Water the office plants');
  await toldExactly(ann, work);
  await ann.goBack();
  await ann.tap('Mow the back lawn');
  await toldExactly(ann, home);
  await openNearbyGig(ben, 'Water the office plants');
  await toldAbout(ben, work);
}, 120_000);

test('a requester on the border of a cell: others are within 160 m, the door is exact, and no alert at home', async () => {
  const cell = somewhere();
  const east = 0.5 / (500 * Math.cos((cell.latitude * Math.PI) / 180));
  // A corner of four cells, and a GPS that wanders by a few decimeters
  const [one, two] = [off(cell, 0.001 - 4e-6, east - 4e-6), off(cell, 0.001 + 4e-6, east + 4e-6)];
  expect(distanceBetween(publicSpot(one), publicSpot(two))).toBeGreaterThan(200);
  const ann = await newcomer(phoneFor('Ann'), one);
  const ben = await newcomer(phoneFor('Ben'), one);
  await setUpPayouts(ben);
  await share(ann);
  await postGig(ann, 'First errand');
  await walk(ann, two);
  await postGig(ann, 'Second errand');
  expect(warnings(ann)).toEqual([]);

  for (const [title, exact] of [['First errand', one], ['Second errand', two]] as const) {
    expect(distanceBetween(publicSpot(exact), exact)).toBeLessThan(160);
    await openNearbyGig(ben, title);
    await toldAbout(ben, exact);
    await ben.goBack();
    await openMyGig(ann, title);
    await toldExactly(ann, exact);
    await ann.goHome();
  }
  await openNearbyGig(ben, 'First errand');
  await accept(ben);
  await toldExactly(ben, one);
  await ben.goHome();
  await share(ben);
  // 450 m from the door is within reach, wherever the cells lie
  await walk(ben, north(one, 450));
  expect(warnings(ben)).toEqual([]);
  await walk(ben, north(one, 520));
  expect(warnings(ben)).toEqual([farFrom('First errand', 520)]);
}, 120_000);

test('the notification, the list and the map give the same distance, to the middle of the cell', async () => {
  const home = off(somewhere(), 0.0008);
  const ann = await newcomer(phoneFor('Ann'), home);
  const ben = phoneFor('Ben');
  const token = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
  ben.device.pushToken = token;
  await newcomer(ben, north(home, 800));
  await share(ben);
  const id = await paidGig(ann, 'Sweep the steps');
  const pushed = () =>
    fs
      .readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8')
      .split('\n')
    .slice(0, -1) // The last one may be half written
      .filter((line) => line.startsWith('FLOW push '))
      .map((line) => JSON.parse(line.slice('FLOW push '.length)))
      .find((push) => push.to === token && push.data.orderId === id);
  for (let i = 0; i < 100 && !pushed(); i++) await ben.rest();
  const said = metersSaid(pushed().body);
  const expected = distanceBetween(ben.device.location, publicSpot(home));
  expect(Math.abs(said - expected)).toBeLessThan(5);
  expect(said - distanceBetween(ben.device.location, home)).toBeGreaterThan(80);

  await ben.pullToRefresh();
  await ben.sees(new RegExp(`^${formatDistance(said)} away, posted`));
  await ben.tap('Map');
  await ben.sees('1 gig within 2 km');
  await openPin(ben, 0);
  await ben.sees(`${formatDistance(said)} away`);

  // Tapping the notification
  ben.device.tapNotification(id);
  await ben.sees('Requester');
  await toldAbout(ben, home);
}, 90_000);

/** Ben's account on two phones, both sharing, and a gig of Ann's accepted on the first. */
async function twoPhones(title: string) {
  const home = off(somewhere(), 0.0008);
  const ann = await newcomer(phoneFor('Ann'), home);
  const email = emailFor('Ben');
  const first = await newcomer(phoneFor('Ben'), home, email);
  const second = phoneFor('Ben');
  second.device.location = { ...home };
  await second.openApp();
  await logIn(second, email);
  await second.sees('Gigs near you');
  await setUpPayouts(first);
  await paidGig(ann, title);
  await share(second);
  await openNearbyGig(second, title);
  await toldAbout(second, home);
  await openNearbyGig(first, title);
  await accept(first);
  return { home, first, second };
}

async function dropOut(phone: Phone) {
  await phone.tap('Cancel gig');
  await phone.answer('Drop out of this gig?', 'Drop out');
  await phone.answer('You dropped out');
}

test('accepted on one phone: the other has the door once looked at, and "about" again after dropping out', async () => {
  const { home, first, second } = await twoPhones('Move the bins');
  await second.leaveAndReturn();
  await second.sees('Chat with Ann');
  await toldExactly(second, home);
  await walk(second, north(home, 600));
  expect(warnings(second)).toEqual([farFrom('Move the bins', 600)]);
  await walk(second, home);

  await dropOut(first);
  await toldAbout(first, home);
  await second.leaveAndReturn();
  await toldAbout(second, home);
  await walk(second, north(home, 900));
  expect(warnings(second)).toEqual([]);
}, 120_000);

test('dropped out on one phone: the other, not looked at since, does not warn about a gig that is no longer theirs', async () => {
  const { home, first, second } = await twoPhones('Rake the leaves');
  await second.goHome();
  await second.tap('My gigs');
  await second.tap(/^Helping \(1/);
  await second.sees('Rake the leaves');
  await second.tap('Nearby');

  await dropOut(first);
  await second.leaveAndReturn();
  await rests(second, 10);
  await walk(second, north(home, 900));
  expect(warnings(second)).toEqual([]);
}, 120_000);
