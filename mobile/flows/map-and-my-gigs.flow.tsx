/**
 * The map, the list and My gigs over a long stretch: the same gigs on both
 * whatever distance each is set to, pins and cards while gigs come and go, and
 * a history whose rows say what their pages say.
 */
import { Network, phoneFor, type Phone } from './support';
import { accept, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';
import { PIN } from './support/pin';

type Spot = { latitude: number; longitude: number };
/** A spot so many meters north. */
const north = ({ latitude, longitude }: Spot, meters: number) => ({
  latitude: latitude + meters / 111_200,
  longitude,
});

/** Someone posts this far north of the spot, without tapping through it all. */
async function gigAt(requester: Phone, spot: Spot, meters: number, title: string) {
  requester.device.location = north(spot, meters);
  return paidGig(requester, title);
}

const pins = (phone: Phone) =>
  phone.elements().filter((n) => PIN.test(n.props.accessibilityLabel ?? '') && n.props.onClick);

async function tapPin(phone: Phone, index = 0) {
  pins(phone)[index]?.props.onClick({ nativeEvent: {} });
  for (let i = 0; i < 4; i++) await phone.rest();
}

const titles = (phone: Phone) => phone.lines().filter((line) => /^Job /.test(line)).sort();

/** The titles on every card, one pin after the other. */
async function onTheMap(phone: Phone) {
  const found: string[] = [];
  for (let i = 0; i < pins(phone).length; i++) {
    await tapPin(phone, i);
    found.push(...titles(phone));
    // The card may have gone with its gig by now
    await phone.tapNow('Close');
  }
  return found.sort();
}

async function neighbourhood() {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const ben = await newcomer(phoneFor('Ben'), spot);
  return { spot, ann, ben };
}

test('each distance on the list and on the map shows the same gigs, and choosing on one leaves the other', async () => {
  const { spot, ann, ben } = await neighbourhood();
  const at: Array<[number, string]> = [
    [300, 'Job at 300 m'],
    [800, 'Job at 800 m'],
    [1600, 'Job at 1.6 km'],
    [4000, 'Job at 4 km'],
    [8000, 'Job at 8 km'],
  ];
  for (const [meters, title] of at) await gigAt(ann, spot, meters, title);
  const within = (meters: number) => at.filter(([m]) => m <= meters).map(([, t]) => t).sort();
  const counted = (n: number, distance: string) => `${n} gig${n === 1 ? '' : 's'} within ${distance}`;

  for (const [distance, meters] of [['500 m', 500], ['5 km', 5000], ['1 km', 1000], ['10 km', 10000]] as const) {
    await ben.tap('Nearby');
    await ben.tap(distance);
    await ben.pullToRefresh();
    for (let i = 0; i < 100 && titles(ben).join() !== within(meters).join(); i++) await ben.rest();
    expect(titles(ben)).toEqual(within(meters));

    await ben.tap('Map');
    await ben.tap(distance);
    await ben.sees(counted(within(meters).length, distance));
    expect(await onTheMap(ben)).toEqual(within(meters));
  }

  await ben.tap('500 m');
  await ben.sees(counted(1, '500 m'));
  await ben.tap('Nearby');
  await ben.sees('Job at 8 km');
  await ben.tap('Map');
  await ben.sees(counted(1, '500 m'));
});

test('a card for many gigs on one spot, while they are taken and cancelled one by one', async () => {
  const { spot, ann, ben } = await neighbourhood();
  const cy = await newcomer(phoneFor('Cy'), spot);
  await setUpPayouts(cy);
  const ids: string[] = [];
  for (const n of [1, 2, 3]) ids.push(await gigAt(ann, spot, 200, `Job ${n}`));

  await ben.tap('Map');
  await ben.sees('3 gigs within 2 km');
  expect(pins(ben)).toHaveLength(1);
  await tapPin(ben);
  expect(titles(ben)).toEqual(['Job 1', 'Job 2', 'Job 3']);

  // Someone else takes one; this one is gone when Ben comes back from it
  await ben.tap('Job 1');
  await ben.sees('Requester');
  await cy.call('post', `/orders/${ids[0]}/accept`);
  await ben.goBack();
  await ben.sees('2 gigs within 2 km');
  expect(titles(ben)).toEqual(['Job 2', 'Job 3']);

  await ann.call('post', `/orders/${ids[1]}/cancel`);
  await ben.tap('Nearby');
  await ben.doesNotSee('Job 2');
  await ben.tap('Map');
  await ben.sees('1 gig within 2 km');
  expect(titles(ben)).toEqual(['Job 3']);

  await ben.tap('Job 3');
  await ben.sees('Requester');
  await ann.call('post', `/orders/${ids[2]}/cancel`);
  await ben.tap(/^Accept for \$/);
  await ben.answer('Accept this gig?', 'Accept');
  await ben.answer('Could not accept this gig');
  await ben.sees('0 gigs within 2 km');
  expect(pins(ben)).toHaveLength(0);
  expect(ben.buttons()).not.toContain('Close');
});

test('a gig is never on its owner’s map, and comes back to the neighbour’s when the helper drops out', async () => {
  const { ann, ben } = await neighbourhood();
  await postGig(ann, 'Job: mow');
  await ann.tap('Map');
  await ann.sees('0 gigs within 2 km');
  expect(pins(ann)).toHaveLength(0);

  await openNearbyGig(ben, 'Job: mow');
  await accept(ben);
  await ben.goBack();
  await ben.tap('Map');
  await ben.sees('0 gigs within 2 km');

  await openMyGig(ben, 'Job: mow', 'Helping');
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  // Open again, and so still his to read
  await ben.sees(/^Accept for \$/);
  await ben.goBack();
  await ben.sees('Helping (0)');
  await ben.tap('Map');
  await ben.sees('1 gig within 2 km');
  await ben.tap('Nearby');
  await ben.sees('Job: mow');
});

test('across town and back again: the map and the list agree at each end', async () => {
  const { spot, ann, ben } = await neighbourhood();
  const far = north(spot, 30_000);
  await gigAt(ann, spot, 100, 'Job at home');
  await gigAt(ann, far, 100, 'Job across town');

  for (const [where, title] of [[spot, 'Job at home'], [far, 'Job across town'], [spot, 'Job at home']] as const) {
    ben.device.location = { ...where };
    await ben.tap('Nearby');
    await ben.pullToRefresh();
    await ben.sees(title);
    expect(titles(ben)).toEqual([title]);
    await ben.tap('Map');
    await ben.sees('1 gig within 2 km');
    for (let i = 0; i < 100 && (await onTheMap(ben)).join() !== title; i++) await ben.rest();
    expect(await onTheMap(ben)).toEqual([title]);
  }
});

test('a longer distance on a slow connection: the list does not say there is nothing before it has heard', async () => {
  const network = await Network.start();
  try {
    const spot = somewhere();
    const ann = await newcomer(phoneFor('Ann'), spot);
    await gigAt(ann, spot, 7000, 'Job at 7 km');
    const ben = await newcomer(phoneFor('Ben', network), spot);
    await ben.sees('No gigs within 1 km');

    network.delayMs = 1500;
    await ben.tap('10 km');
    // There is one, so this is not true at any moment
    expect(ben.reads('No gigs within 10 km')).toBe(false);
    await ben.sees('Job at 7 km');
    await ben.tap('2 km');
    expect(ben.reads('Job at 7 km')).toBe(false);
    await ben.sees('No gigs within 2 km');
  } finally {
    network.stop();
  }
});

test('weeks of gigs: what waits for them, what is going on, what is over, newest first, the counts add up, and every row says what its page says', async () => {
  const { ann, ben } = await neighbourhood();
  await setUpPayouts(ben);
  await setUpPayouts(ann);
  const post = (n: number) => paidGig(ann, `Job ${n}`);
  const take = async (id: string) => void (await ben.call('post', `/orders/${id}/accept`));
  const finish = async (id: string) => {
    await take(id);
    await ben.call('post', `/orders/${id}/mark-done`);
    await ann.call('post', `/orders/${id}/complete`);
  };

  await finish(await post(1));
  await ann.call('post', `/orders/${await post(2)}/cancel`);
  await take(await post(3));
  await post(4);
  const waiting = await post(5);
  await take(waiting);
  await ben.call('post', `/orders/${waiting}/mark-done`);
  await ann.call('post', '/orders', { title: 'Job 6', rewardAmount: 20, ...ann.device.location });
  await finish(await post(7));
  // And one the other way round
  const theirs = await paidGig(ben, 'Job 8');
  await ann.call('post', `/orders/${theirs}/accept`);

  const rows: Array<[number, string]> = [
    [5, 'In progress'],
    [6, 'Payment needed'],
    [4, 'Open'],
    [3, 'In progress'],
    [7, 'Completed'],
    [2, 'Cancelled'],
    [1, 'Completed'],
  ];
  const statuses = /^(Open|In progress|Completed|Cancelled|Payment needed)$/;
  /** Each row's title and the status under it, from the top down. */
  const list = () => {
    const found: Array<[number, string]> = [];
    let gig = 0;
    for (const line of ann.lines()) {
      const title = line.match(/^Job (\d+)$/);
      if (title) gig = Number(title[1]);
      else if (gig && statuses.test(line)) found.push([gig, line]);
    }
    return found;
  };

  await ann.tap('My gigs');
  await ann.sees('Posted (7)');
  await ann.sees('Helping (1)');
  expect(list()).toEqual(rows);

  for (const [n, status] of rows) {
    await ann.tap(`Job ${n}`);
    await ann.sees('Requester');
    // The pill at the top; the timeline below has words of its own
    expect(ann.lines().find((line) => statuses.test(line))).toBe(status);
    await ann.goBack();
    await ann.sees('Posted (7)');
  }

  await ann.tap('Helping (1)');
  await ann.tap('Job 8');
  await ann.sees('Requester');
  await ann.goBack();
  await ann.sees(/^For Ben, posted /);
  await ann.tap('Wallet');
  await ann.tap('My gigs');
  await ann.sees(/^For Ben, posted /);
  expect(list()).toEqual([[8, 'In progress']]);
});

test('the way to a gig: about where it is before accepting, the exact place after', async () => {
  const spot = somewhere();
  const home = { latitude: spot.latitude + 0.0005, longitude: spot.longitude + 0.0005 };
  const [ann, ben] = [await newcomer(phoneFor('Ann'), home), await newcomer(phoneFor('Ben'), home)];
  const place = async (phone: Phone) => {
    phone.device.openedLinks.length = 0;
    await phone.tap(/^Open in Maps/);
    for (let i = 0; i < 100 && !phone.device.openedLinks.length; i++) await phone.rest();
    const [, latitude, longitude] = phone.device.openedLinks[0].match(/(-?\d+\.\d+),(-?\d+\.\d+)/)!;
    return Math.hypot(Number(latitude) - home.latitude, Number(longitude) - home.longitude) * 111_000;
  };
  const about = 'Shows about where it is. You get the exact place when you accept.';
  await postGig(ann, 'Water the plants');
  await openMyGig(ann, 'Water the plants');
  await ann.doesNotSee(about);
  expect(await place(ann)).toBeLessThan(1);

  await openNearbyGig(ben, 'Water the plants');
  await ben.sees(about);
  expect(await place(ben)).toBeCloseTo(78.5, 0);
  await accept(ben);
  await ben.doesNotSee(about);
  expect(await place(ben)).toBeLessThan(1);
});
