/**
 * People for whom the Map tab is the main screen, on iPhone and Android: pins,
 * cards and lists on a pin while others take, cancel, reword and reopen gigs,
 * the back button, location and signal coming and going, walking about.
 * The map, the list and the server must tell the same story.
 */
import { Network, phoneFor, type Phone } from './support';
import { accept, newcomer, openMyGig, openNearbyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';
import { PIN } from './support/pin';

// As device.tsx's map, but noting where the app moves it to
jest.mock('react-native-maps', () => {
  const React = require('react');
  const { Pressable, View } = require('react-native');
  const { device } = require('./support/device-state');
  const MapView = React.forwardRef(({ children, onPanDrag, initialRegion }: any, ref: any) => {
    React.useImperativeHandle(ref, () => ({
      animateToRegion: (region: unknown) => (device.regions ??= []).push(region),
    }));
    return (
      <View testID="map" {...({ onPanDrag, initialRegion } as object)}>
        {children}
      </View>
    );
  });
  const Marker = ({ onPress, accessibilityLabel }: any) => (
    <Pressable accessibilityLabel={accessibilityLabel} onPress={onPress} />
  );
  return { __esModule: true, default: MapView, Marker, PROVIDER_GOOGLE: 'google' };
});

type Spot = { latitude: number; longitude: number };
type Os = 'ios' | 'android';
const north = ({ latitude, longitude }: Spot, meters: number) => ({
  latitude: latitude + meters / 111_200,
  longitude,
});

const person = (name: string, spot: Spot, os: Os = 'ios', network?: Network) =>
  newcomer(phoneFor(name, network, os), spot);

async function gigAt(requester: Phone, spot: Spot, title: string, reward = 20) {
  requester.device.location = { ...spot };
  return paidGig(requester, title, reward);
}

const pins = (phone: Phone) =>
  phone.elements().filter((n) => PIN.test(n.props.accessibilityLabel ?? '') && n.props.onClick);
/** The titles of jobs on the front screen. */
const jobs = (phone: Phone) => phone.lines().filter((line) => /^Job\b/.test(line)).sort();
const counted = (n: number, distance = '2 km') => `${n} gig${n === 1 ? '' : 's'} within ${distance}`;
const cardOpen = (phone: Phone) => phone.buttons().includes('Close');

async function rests(phone: Phone, times = 5) {
  for (let i = 0; i < times; i++) await phone.rest();
}

/** Wait, touching nothing: the map asks again every ten seconds. */
async function eventually(phone: Phone, what: string, done: () => boolean, ms = 35_000) {
  for (const end = Date.now() + ms; !done(); ) {
    if (Date.now() > end) {
      throw new Error(`${phone.owner}: after ${ms / 1000} s still not ${what}. On screen:\n${phone.lines().join('\n')}`);
    }
    await phone.rest();
  }
}

async function tapPin(phone: Phone, index = 0) {
  await eventually(phone, `pin ${index} on the map`, () => pins(phone).length > index, 15_000);
  pins(phone)[index].props.onClick({ nativeEvent: {} });
  await rests(phone, 3);
}

/** Every title to be had by tapping one pin after the other. */
async function onTheMap(phone: Phone) {
  const found: string[] = [];
  for (let i = 0; i < pins(phone).length; i++) {
    await tapPin(phone, i);
    found.push(...jobs(phone));
    await phone.tapNow('Close');
  }
  return found.sort();
}

async function openMap(phone: Phone, line: string | RegExp) {
  await phone.tap('Map');
  await phone.sees(line);
}

/** What the server would tell this person about the gigs around them. */
async function onServer(phone: Phone, radius = 2000) {
  const { latitude, longitude } = phone.device.location;
  const { orders } = await phone.call('get', `/orders/nearby?latitude=${latitude}&longitude=${longitude}&radius=${radius}`);
  return orders.map((o: { title: string }) => o.title).sort() as string[];
}

/** Map, list (at 2 km) and server, all the same. */
async function allAgree(phone: Phone, titles: string[]) {
  const wanted = [...titles].sort();
  expect(await onServer(phone)).toEqual(wanted);
  await phone.tap('Nearby');
  await phone.tap('2 km');
  await phone.pullToRefresh();
  await eventually(phone, `list ${wanted}`, () => jobs(phone).join() === wanted.join(), 15_000);
  await openMap(phone, counted(wanted.length));
  expect(await onTheMap(phone)).toEqual(wanted);
}

describe.each(['ios', 'android'] as const)('%s', (os) => {
  test('a whole gig from the map: pin, card, gig, accept, come back, the pin is gone', async () => {
    const spot = somewhere();
    const ann = await person('Ann', spot);
    await gigAt(ann, spot, 'Job: hedge', 30);
    await gigAt(ann, north(spot, 900), 'Job: bins', 10);
    const ben = await person('Ben', spot, os);
    await setUpPayouts(ben);

    await openMap(ben, counted(2));
    expect(pins(ben)).toHaveLength(2);
    await tapPin(ben);
    if (!ben.reads('Job: hedge')) await tapPin(ben, 1);
    await ben.sees('Job: hedge');
    await ben.tap('Job: hedge');
    await ben.sees('Requester');
    await accept(ben);
    if (os === 'android') await ben.back();
    else await ben.goBack();

    await ben.sees(counted(1));
    expect(pins(ben)).toHaveLength(1);
    expect(jobs(ben)).toEqual([]);
    expect(cardOpen(ben)).toBe(false);
    await allAgree(ben, ['Job: bins']);
    await openMyGig(ben, 'Job: hedge', 'Helping');
    await ben.sees('In progress');
  });

  test('location refused at first: the map says so, and finds the gigs once allowed in Settings', async () => {
    const spot = somewhere();
    const ann = await person('Ann', spot);
    await gigAt(ann, spot, 'Job: next door');
    const ben = phoneFor('Ben', undefined, os);
    ben.device.locationAllowed = false;
    await newcomer(ben, spot);
    await ben.tap('Map');
    await ben.answer('Turn on location');
    await ben.sees('Turn on location to see gigs');
    expect(ben.reads(/gigs? within/)).toBe(false);
    await ben.tap('Open Settings');

    ben.device.locationAllowed = true;
    await ben.leaveAndReturn();
    await ben.sees(counted(1));
    expect(ben.hasButton('Open Settings')).toBe(false);
    await allAgree(ben, ['Job: next door']);
  });
});

test('several gigs on one pin: open one, accept it, come back to the others', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  for (const n of [1, 2, 3]) await gigAt(ann, spot, `Job ${n}`);
  const ben = await person('Ben', spot, 'android');
  await setUpPayouts(ben);

  await openMap(ben, counted(3));
  expect(pins(ben)).toHaveLength(1);
  await tapPin(ben);
  expect(jobs(ben)).toEqual(['Job 1', 'Job 2', 'Job 3']);
  await ben.tap('Job 2');
  await ben.sees('Requester');
  await accept(ben);
  await ben.back();
  await ben.sees(counted(2));
  expect(jobs(ben)).toEqual(['Job 1', 'Job 3']);
  await allAgree(ben, ['Job 1', 'Job 3']);
});

test('taken and cancelled by others while the list on a pin is open: rows go by themselves', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  const taken = await gigAt(ann, spot, 'Job 1');
  const cancelled = await gigAt(ann, spot, 'Job 2');
  await gigAt(ann, spot, 'Job 3');
  const cy = await person('Cy', spot);
  await setUpPayouts(cy);
  const ben = await person('Ben', spot, 'android');
  await openMap(ben, counted(3));
  await tapPin(ben);

  await cy.call('post', `/orders/${taken}/accept`);
  await eventually(ben, 'without Job 1', () => jobs(ben).join() === 'Job 2,Job 3');
  expect(ben.reads(counted(2))).toBe(true);
  await ann.call('post', `/orders/${cancelled}/cancel`);
  await eventually(ben, 'without Job 2', () => jobs(ben).join() === 'Job 3');
  expect(ben.reads(counted(1))).toBe(true);
  await allAgree(ben, ['Job 3']);
});

test('reworded and repriced while its card is open: the card follows, and so does the gig opened from it', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  // Unpaid-for money can't change, so only the words
  const id = await gigAt(ann, spot, 'Job: old words');
  const ben = await person('Ben', spot);
  await openMap(ben, counted(1));
  await tapPin(ben);
  await ben.sees('Job: old words');

  await ann.call('put' as 'post', `/orders/${id}`, { title: 'Job: new words' });
  await eventually(ben, 'the new words', () => jobs(ben).join() === 'Job: new words');
  await ben.tap('Job: new words');
  await ben.sees('Requester');
  await ben.sees('Job: new words');
  await ben.goBack();
  await ben.sees('Job: new words');
});

test('cancelled a moment before its card is tapped: said in plain words, and the map is right again', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  const id = await gigAt(ann, spot, 'Job: gone');
  const ben = await person('Ben', spot, 'android');
  await openMap(ben, counted(1));
  await tapPin(ben);
  await ann.call('post', `/orders/${id}/cancel`);
  await ben.tap('Job: gone');
  await ben.answer("Couldn't load this gig");
  await ben.sees(counted(0));
  expect(pins(ben)).toHaveLength(0);
  expect(cardOpen(ben)).toBe(false);
});

test('a helper drops out while the map is open: the pin comes back by itself', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  const id = await gigAt(ann, spot, 'Job: reopened');
  const cy = await person('Cy', spot);
  await setUpPayouts(cy);
  await cy.call('post', `/orders/${id}/accept`);
  const ben = await person('Ben', spot);
  await openMap(ben, counted(0));
  await cy.call('post', `/orders/${id}/cancel`);
  await eventually(ben, 'the gig back', () => ben.reads(counted(1)) && pins(ben).length === 1);
  expect(cardOpen(ben)).toBe(false);
  await allAgree(ben, ['Job: reopened']);
});

test('a card that went with its gig does not spring open again when the gig comes back', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  const id = await gigAt(ann, spot, 'Job: back again');
  const cy = await person('Cy', spot);
  await setUpPayouts(cy);
  const ben = await person('Ben', spot);
  await openMap(ben, counted(1));
  await tapPin(ben);
  await cy.call('post', `/orders/${id}/accept`);
  await eventually(ben, 'the card gone', () => ben.reads(counted(0)) && !cardOpen(ben));

  await cy.call('post', `/orders/${id}/cancel`);
  await eventually(ben, 'the gig back', () => ben.reads(counted(1)));
  // Nothing was tapped, so nothing should open over the map
  expect(jobs(ben)).toEqual([]);
});

test('Android Back with a card open closes the card and stays on the map', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  await gigAt(ann, spot, 'Job 1');
  await gigAt(ann, spot, 'Job 2');
  const ben = await person('Ben', spot, 'android');
  await openMap(ben, counted(2));
  await tapPin(ben);
  expect(jobs(ben)).toEqual(['Job 1', 'Job 2']);

  await ben.back();
  await rests(ben);
  expect(ben.reads('Gigs near you')).toBe(false);
  expect(ben.reads(counted(2))).toBe(true);
  expect(cardOpen(ben)).toBe(false);
});

test('Android Back from a gig opened off a card returns to the map and the card, and the pin still works', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  await gigAt(ann, spot, 'Job: look only');
  const ben = await person('Ben', spot, 'android');
  await openMap(ben, counted(1));
  await tapPin(ben);
  for (let i = 0; i < 3; i++) {
    await ben.tap('Job: look only');
    await ben.sees('Requester');
    await ben.back();
    await ben.sees(counted(1));
    expect(jobs(ben)).toEqual(['Job: look only']);
  }
  await ben.tap('Close');
  await tapPin(ben);
  await ben.sees('Job: look only');
  expect(ben.device.exits).toBe(0);
});

test('an impatient double tap on a card row opens the gig once', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  await gigAt(ann, spot, 'Job: twice');
  const ben = await person('Ben', spot);
  await openMap(ben, counted(1));
  await tapPin(ben);
  await ben.tap('Job: twice', { times: 2 });
  await ben.sees('Requester');
  await ben.goBack();
  await ben.sees(counted(1));
});

test('location taken away in Settings and given back: the map says what is wrong, then recovers', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  await gigAt(ann, spot, 'Job: still here');
  const ben = await person('Ben', spot);
  await openMap(ben, counted(1));

  // iOS ends the app when its permission is changed
  await ben.closeApp();
  ben.device.locationAllowed = false;
  await ben.openApp();
  await ben.sees('Turn on location');
  await ben.tap('Map');
  await ben.answer('Turn on location');
  await ben.sees('Turn on location to see gigs');
  expect(pins(ben)).toHaveLength(0);

  await ben.closeApp();
  ben.device.locationAllowed = true;
  await ben.openApp();
  await ben.sees('Gigs near you');
  await openMap(ben, counted(1));
  await tapPin(ben);
  await ben.sees('Job: still here');
});

test('signal lost with the map open, then back: it says so, keeps trying, and catches up by itself', async () => {
  const network = await Network.start();
  try {
    const spot = somewhere();
    const ann = await person('Ann', spot);
    const old = await gigAt(ann, spot, 'Job: old');
    const ben = await person('Ben', spot, 'android', network);
    await openMap(ben, counted(1));
    await tapPin(ben);

    network.cut();
    await eventually(ben, 'the trouble said', () => ben.reads("Can't load gigs, trying again"));
    await ben.tap('Job: old');
    await ben.answer("Couldn't load this gig");
    await ben.sees("Can't load gigs, trying again");
    await ann.call('post', `/orders/${old}/cancel`);
    await gigAt(ann, spot, 'Job: new');
    network.restore();
    await eventually(ben, 'caught up', () => ben.reads(counted(1)) && !cardOpen(ben));
    await allAgree(ben, ['Job: new']);
  } finally {
    network.stop();
  }
});

test('opening the map with no signal: no claim of "0 gigs", and the gigs appear when it returns', async () => {
  const network = await Network.start();
  try {
    const spot = somewhere();
    const ann = await person('Ann', spot);
    await gigAt(ann, spot, 'Job: waiting');
    const ben = await person('Ben', spot, 'ios', network);
    network.cut();
    await openMap(ben, "Can't load gigs, trying again");
    expect(ben.reads(/gigs? within/)).toBe(false);
    network.restore();
    await eventually(ben, 'the gig', () => ben.reads(counted(1)));
    await tapPin(ben);
    await ben.sees('Job: waiting');
  } finally {
    network.stop();
  }
});

test('a longer distance on a slow connection: the map does not say "0 gigs within 10 km" before it has heard', async () => {
  const network = await Network.start();
  try {
    const spot = somewhere();
    const ann = await person('Ann', spot);
    await gigAt(ann, north(spot, 7000), 'Job at 7 km');
    const ben = await person('Ben', spot, 'ios', network);
    await openMap(ben, counted(0));
    network.delayMs = 2000;
    await ben.tap('10 km');
    // There is one, so this is not true at any moment
    expect(ben.lines()).not.toContain(counted(0, '10 km'));
    await eventually(ben, 'the far gig', () => ben.reads(counted(1, '10 km')));
  } finally {
    network.stop();
  }
});

test('walking across town with the map open: the pins and the count follow', async () => {
  const spot = somewhere();
  const away = north(spot, 6000);
  const ann = await person('Ann', spot);
  await gigAt(ann, spot, 'Job at the start');
  await gigAt(ann, away, 'Job over there 1');
  await gigAt(ann, away, 'Job over there 2');
  const ben = await person('Ben', spot);
  await openMap(ben, counted(1));

  await ben.walkTo(away);
  // Longer than the map's own refresh, with the screen on the whole time
  await eventually(ben, `${counted(2)} where Ben now stands`, () => ben.reads(counted(2)), 25_000);
});

test('a long walk in small steps: the map keeps up, also after a look at another screen', async () => {
  const spot = somewhere();
  const ben = await person('Ben', spot);
  const regions = () => ((ben.device as any).regions ??= []) as Spot[];
  await openMap(ben, counted(0));
  regions().length = 0;
  for (let meters = 60; meters <= 600; meters += 60) await ben.walkTo(north(spot, meters));
  await eventually(ben, 'the map keeping up', () => regions().length > 0);
  expect(regions().pop()!.latitude).toBeGreaterThan(north(spot, 350).latitude);

  // Back from the Home screen of the phone, without a detour to where the walk began
  regions().length = 0;
  await ben.leaveAndReturn();
  await rests(ben, 5);
  regions().forEach(({ latitude }) => expect(latitude).toBeGreaterThan(north(spot, 350).latitude));
});

test('a pin they are reading stays on the map while they walk on', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  await gigAt(ann, spot, 'Job: read me');
  const ben = await person('Ben', spot);
  const regions = () => ((ben.device as any).regions ??= []) as Spot[];
  await openMap(ben, counted(1));
  await tapPin(ben);
  await ben.sees('Job: read me');
  regions().length = 0;
  for (let meters = 60; meters <= 360; meters += 60) await ben.walkTo(north(spot, meters));
  await rests(ben, 10);
  expect(regions()).toEqual([]);
  await ben.tap('Show my location');
  expect(regions().pop()!.latitude).toBeGreaterThan(north(spot, 250).latitude);
});

test('location switched off on a trip: the map and Nearby say this is an older place, until it is on again', async () => {
  const spot = somewhere();
  const ben = await person('Ben', spot);
  await openMap(ben, counted(0));
  expect(ben.reads(/^Location is off/)).toBe(false);

  ben.device.locationOn = false;
  await ben.leaveAndReturn();
  await ben.sees('Location is off: this is where you last were');
  await ben.tap('Nearby');
  await ben.sees(/^PinGig can't see where you are/);

  ben.device.locationOn = true;
  await ben.leaveAndReturn();
  await eventually(ben, 'Nearby without the notice', () => !ben.reads(/^PinGig can't see where you are/));
  await ben.tap('Map');
  await eventually(ben, 'the map without the notice', () => !ben.reads(/^Location is off/));

  // The same for someone who wants no alerts
  await ben.tap('Nearby');
  await ben.toggle('Alerts for new gigs');
  expect(ben.reads(/^Location is off/)).toBe(false);
  ben.device.locationOn = false;
  await ben.leaveAndReturn();
  await ben.sees('Location is off: these gigs are near where you last were.');
  ben.device.locationOn = true;
  await ben.leaveAndReturn();
  await eventually(ben, 'Nearby without the notice', () => !ben.reads(/^Location is off/));
});

test('a map moved by hand is left where it is; "Show my location" goes to where they are now', async () => {
  const spot = somewhere();
  const ben = await person('Ben', spot);
  const regions = () => ((ben.device as any).regions ??= []) as Spot[];
  await openMap(ben, counted(0));

  // Not moved by hand yet, so it follows them across town
  await ben.walkTo(north(spot, 3000));
  await ben.leaveAndReturn();
  await eventually(ben, 'the map following', () => regions().length > 0, 10_000);
  expect(regions().pop()!.latitude).toBeCloseTo(north(spot, 3000).latitude, 4);

  ben.elements().find((n) => n.props.testID === 'map')!.props.onPanDrag();
  regions().length = 0;
  await ben.walkTo(north(spot, 6000));
  await ben.leaveAndReturn();
  await rests(ben, 10);
  expect(regions()).toEqual([]);
  await ben.tap('Show my location');
  expect(regions().pop()!.latitude).toBeCloseTo(north(spot, 6000).latitude, 4);
});

test('choosing a distance shows all of it, and "Show my location" keeps it in view', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  await gigAt(ann, north(spot, 4000), 'Job at 4 km');
  const ben = await person('Ben', spot);
  type Region = Spot & { latitudeDelta: number; longitudeDelta: number };
  const shown = () => ((ben.device as any).regions as Region[]).at(-1)!;
  const sees = (region: Region, gig: Spot) => Math.abs(gig.latitude - region.latitude) < region.latitudeDelta / 2;
  await openMap(ben, counted(0));
  const first = ben.elements().find((n) => n.props.testID === 'map')!.props.initialRegion as Region;
  expect(sees(first, north(spot, 1900))).toBe(true);

  await ben.tap('5 km');
  await ben.sees(counted(1, '5 km'));
  expect(sees(shown(), north(spot, 4900))).toBe(true);
  expect(shown().longitudeDelta).toBeGreaterThan(shown().latitudeDelta); // a degree is shorter that way
  ben.elements().find((n) => n.props.testID === 'map')!.props.onPanDrag();
  await ben.tap('Show my location');
  expect(sees(shown(), north(spot, 4900))).toBe(true);
  await ben.tap('500 m');
  expect(sees(shown(), north(spot, 4000))).toBe(false);
});

test('a shorter distance with a far card open: the card goes, and longer brings the pin back', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  await gigAt(ann, north(spot, 4000), 'Job at 4 km');
  const ben = await person('Ben', spot, 'android');
  await openMap(ben, counted(0));
  await ben.tap('5 km');
  await ben.sees(counted(1, '5 km'));
  await tapPin(ben);
  await ben.sees('4 km away');
  await ben.tap('500 m');
  await ben.sees(counted(0, '500 m'));
  await eventually(ben, 'no card', () => !cardOpen(ben) && pins(ben).length === 0, 10_000);
  await ben.tap('10 km');
  await ben.sees(counted(1, '10 km'));
  expect(pins(ben)).toHaveLength(1);
});

test.each(['ios', 'android'] as const)('%s: blocking someone from a gig off the map removes their pins, both ways', async (os) => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  const cy = await person('Cy', spot);
  await gigAt(ann, spot, 'Job of Ann 1');
  await gigAt(ann, spot, 'Job of Ann 2');
  await gigAt(cy, spot, 'Job of Cy');
  const ben = await person('Ben', spot, os);
  await gigAt(ben, spot, 'Job of Ben');
  await openMap(ann, counted(2));
  await openMap(ben, counted(3));
  await tapPin(ben);
  await ben.tap('Job of Ann 1');
  await ben.sees('Requester');
  await ben.tap('Report or block');
  await ben.answer('Options', 'Block user');
  await ben.answer('Block Ann?', 'Block');
  await ben.answer('Blocked');
  await ben.sees(counted(1));
  expect(jobs(ben)).toEqual(['Job of Cy']);
  await allAgree(ben, ['Job of Cy']);
  await eventually(ann, "without Ben's gig", () => ann.reads(counted(1)));
  await allAgree(ann, ['Job of Cy']);
});

test('their own gigs are never on their map, also when they share the pin with a neighbour', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  const ben = await person('Ben', spot);
  await gigAt(ann, spot, 'Job of Ann');
  await gigAt(ben, spot, 'Job of Ben');
  for (const [phone, other] of [[ann, 'Job of Ben'], [ben, 'Job of Ann']] as const) {
    await openMap(phone, counted(1));
    await tapPin(phone);
    expect(jobs(phone)).toEqual([other]);
  }
});

test('a crowded neighbourhood: every gig is reachable by pin and by list, as many as the count says', async () => {
  const spot = somewhere();
  const ann = await person('Ann', spot);
  const titles: string[] = [];
  for (let i = 1; i <= 30; i++) {
    const title = `Job ${String(i).padStart(2, '0')}`;
    // Twelve in one building, the rest spread about
    await gigAt(ann, i <= 12 ? spot : north(spot, ((i % 6) - 3) * 450), title);
    titles.push(title);
  }
  const ben = await person('Ben', spot);
  await openMap(ben, counted(30));
  expect(await onTheMap(ben)).toEqual(titles);
  expect(await onServer(ben)).toEqual(titles);
  await ben.tap('Nearby');
  await ben.tap('2 km');
  await ben.sees(/^Job /);
  expect((await ben.readThrough(/^Job \d\d$/)).sort()).toEqual(titles);
});
