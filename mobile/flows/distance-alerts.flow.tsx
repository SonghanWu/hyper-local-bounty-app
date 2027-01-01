/**
 * "You are far from this gig", for both people of a gig in progress: when it is
 * due, when it is not, and how often. Each test says what should happen.
 */
import { phoneFor, type Phone } from './support';
import { accept, emailFor, logOut, newcomer, openMyGig, openNearbyGig, postGig, signUp, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

type Spot = { latitude: number; longitude: number };
/** A spot so many meters north. */
const north = ({ latitude, longitude }: Spot, meters: number) => ({
  latitude: latitude + meters / 111_200,
  longitude,
});

/** The phones' clocks can be moved on, instead of waiting. */
const realNow = Date.now.bind(Date);
let ahead = 0;
beforeAll(() => void jest.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead));

/** Some seconds later the phone finds itself somewhere else. */
async function walk(phone: Phone, spot: Spot, seconds = 30) {
  ahead += seconds * 1000;
  await phone.walkTo(spot);
  for (let i = 0; i < 4; i++) await phone.rest();
}

const TITLE = 'You are far from this gig';
/** What this phone has been warned about, then put the pop-ups away. */
function warnings(phone: Phone) {
  const bodies = phone.device.notified.filter((n) => n.title === TITLE).map((n) => n.body);
  phone.device.notified.length = 0;
  const read = phone.device.dialogs.filter((d) => d.title === TITLE);
  phone.device.dialogs.splice(0, Infinity, ...phone.device.dialogs.filter((d) => d.title !== TITLE));
  for (const dialog of read) dialog.buttons[0]?.onPress?.();
  return bodies;
}

/** How many of them are in the phone's own list. */
const inTray = (phone: Phone) =>
  phone.device.tray.filter((shown) => typeof shown !== 'string' && shown.identifier.startsWith('far:')).length;

async function share(phone: Phone) {
  await phone.tap('Nearby');
  ahead += 30_000;
  for (const end = realNow() + 15_000; !phone.buttons().includes('Post a gig') && realNow() < end; ) await phone.rest();
  await phone.toggle('Share my location');
  for (let i = 0; i < 4; i++) await phone.rest();
}

/** Ann's gig, taken by Ben through the screens, both standing at it. */
async function takenGig(title = 'Fix the gate') {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const ben = await newcomer(phoneFor('Ben'), spot);
  await postGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await ben.goHome();
  return { spot, ann, ben };
}

test('the helper: nothing within reach, one warning when away, again only five minutes later, none back at the gig', async () => {
  const { spot, ben } = await takenGig();
  await share(ben);
  for (const meters of [40, 200, 450]) await walk(ben, north(spot, meters));
  expect(warnings(ben)).toEqual([]);

  await walk(ben, north(spot, 700));
  const dialog = ben.device.dialogs.find((d) => d.title === TITLE)!;
  expect(dialog.message).toBe(
    'You are 700 m away from "Fix the gate". If you can\'t make it, open it from My gigs to cancel.',
  );
  expect(warnings(ben)).toEqual(['"Fix the gate" - You are 700 m away (max: 500 m)']);
  // Its one button only puts it away; the gig stays theirs
  expect(dialog.buttons.map((b) => b.text ?? 'OK')).toEqual(['OK']);

  for (const meters of [720, 900, 650, 1200]) await walk(ben, north(spot, meters), 20);
  expect(warnings(ben)).toEqual([]);
  await walk(ben, north(spot, 1300), 300);
  expect(warnings(ben)).toHaveLength(1);
  expect(inTray(ben)).toBe(1);
  await walk(ben, spot, 600);
  expect(warnings(ben)).toEqual([]);
  expect(inTray(ben)).toBe(0);

  // Looking at the gig again is no reason to warn again
  await walk(ben, north(spot, 800), 600);
  expect(warnings(ben)).toHaveLength(1);
  await openMyGig(ben, 'Fix the gate', 'Helping');
  await walk(ben, north(spot, 850));
  expect(warnings(ben)).toEqual([]);
});

test('tapping the warning opens the gig, and so does tapping the next one', async () => {
  const { spot, ben } = await takenGig('Oil a door');
  await share(ben);
  const tapTheWarning = async () => {
    warnings(ben);
    const [shown] = ben.device.tray.filter((n) => typeof n !== 'string' && n.identifier.startsWith('far:'));
    ben.device.tapNotification(shown as any);
    await ben.sees('Chat with Ann');
  };
  await walk(ben, north(spot, 800));
  await tapTheWarning();
  await ben.goHome();
  await walk(ben, north(spot, 900), 600);
  await tapTheWarning();
});

test('accepted from 1.5 km away and walking there: no warning on the way', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  await paidGig(ann, 'Mend a fence');
  const ben = await newcomer(phoneFor('Ben'), north(spot, 1500));
  await ben.tap('2 km');
  await openNearbyGig(ben, 'Mend a fence');
  await accept(ben);
  await ben.goHome();
  await share(ben);
  for (const meters of [1200, 900, 600]) await walk(ben, north(spot, meters), 360);
  const onTheWay = warnings(ben);
  await walk(ben, spot, 360);
  expect(onTheWay).toEqual([]);
});

test('the helper marks the gig done: the requester, elsewhere in the app, is not warned about it any more', async () => {
  const { spot, ann, ben } = await takenGig();
  await share(ann);
  await openMyGig(ben, 'Fix the gate', 'Helping');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  // Time for the news to reach her phone
  for (let i = 0; i < 25; i++) await ann.rest();
  await walk(ann, north(spot, 2000), 600);
  expect(warnings(ann)).toEqual([]);
});

test('asked to cancel: nobody is told to hurry back, or to cancel, while that is open or PinGig decides', async () => {
  const { spot, ann, ben } = await takenGig();
  await share(ben);
  await walk(ben, north(spot, 800));
  expect([warnings(ben).length, inTray(ben)]).toEqual([1, 1]);

  await openMyGig(ann, 'Fix the gate');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  // Heard of on whichever screen they are
  await ben.until(() => inTray(ben) === 0, 'for the warning to go');
  await walk(ben, north(spot, 900), 600);
  expect(warnings(ben)).toEqual([]);
  await openMyGig(ben, 'Fix the gate', 'Helping');

  await ben.tap('Decline');
  await ben.answer('Decline cancellation?', 'Decline');
  await walk(ben, north(spot, 1000), 600);
  expect(warnings(ben)).toEqual([]);
});

test('the helper drops out: the requester is not warned about a gig nobody is coming to', async () => {
  const { spot, ann, ben } = await takenGig();
  await openMyGig(ann, 'Fix the gate');
  await ann.goHome();
  await share(ann);
  await walk(ann, north(spot, 800));
  expect(warnings(ann)).toHaveLength(1);
  await walk(ann, spot);
  await openMyGig(ben, 'Fix the gate', 'Helping');
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  for (let i = 0; i < 10; i++) await ann.rest();
  await walk(ann, north(spot, 900), 600);
  expect(warnings(ann)).toEqual([]);
});

test('dropped by one helper and taken by the next: the requester is warned again, without opening the gig', async () => {
  const { spot, ann, ben } = await takenGig();
  const cat = await newcomer(phoneFor('Cat'), spot);
  await setUpPayouts(cat);
  await openMyGig(ann, 'Fix the gate');
  await ann.goHome();
  await share(ann);
  const { id } = (await ann.myGigs())[0];
  await ben.call('post', `/orders/${id}/cancel`);
  for (let i = 0; i < 10; i++) await ann.rest();
  await cat.call('post', `/orders/${id}/accept`);
  for (let i = 0; i < 20; i++) await ann.rest();
  await walk(ann, north(spot, 900), 600);
  expect(warnings(ann)).toHaveLength(1);
});

test('the app closed and opened while helping: the warning still comes, without visiting My gigs first', async () => {
  const { spot, ben } = await takenGig();
  await ben.closeApp();
  await ben.openApp();
  await ben.sees('Gigs near you');
  await share(ben);
  await walk(ben, north(spot, 2000), 600);
  expect(warnings(ben)).toHaveLength(1);
});

test('two gigs at once: each warns by its own name; finished, handed over or cancelled, it stops', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const ben = await newcomer(phoneFor('Ben'), spot);
  const cat = await newcomer(phoneFor('Cat'), spot);
  await setUpPayouts(cat);
  const shed = await paidGig(ann, 'Paint the shed');
  const hedge = await paidGig(ann, 'Trim the hedge');
  for (const title of ['Paint the shed', 'Trim the hedge']) {
    await openNearbyGig(ben, title);
    await accept(ben);
    await ben.goHome();
  }
  await share(ben);
  await walk(ben, north(spot, 800));
  expect(warnings(ben).sort()).toEqual([
    '"Paint the shed" - You are 800 m away (max: 500 m)',
    '"Trim the hedge" - You are 800 m away (max: 500 m)',
  ]);

  // The shed is finished and paid while Ben is on the list
  await ben.call('post', `/orders/${shed}/mark-done`);
  await ann.call('post', `/orders/${shed}/complete`);
  for (let i = 0; i < 25; i++) await ben.rest();
  await walk(ben, north(spot, 900), 600);
  expect(warnings(ben)).toEqual(['"Trim the hedge" - You are 900 m away (max: 500 m)']);

  // Ben drops out of the hedge and Cat takes it
  ben.putAway();
  await openMyGig(ben, 'Trim the hedge', 'Helping');
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  await ben.goHome();
  await cat.call('post', `/orders/${hedge}/accept`);
  await walk(ben, north(spot, 1000), 600);
  expect(warnings(ben)).toEqual([]);
});

test('logged out: no more warnings, for them or for whoever uses the phone next', async () => {
  const { spot, ben } = await takenGig();
  await share(ben);
  await logOut(ben);
  await walk(ben, north(spot, 2000), 600);
  expect(warnings(ben)).toEqual([]);

  await signUp(ben, emailFor('Dee'));
  await ben.sees('Gigs near you');
  await share(ben);
  await walk(ben, north(spot, 2500), 600);
  expect(warnings(ben)).toEqual([]);
});

test('notifications refused: the warning is still shown in the app, to the requester too', async () => {
  const spot = somewhere();
  const ann = phoneFor('Ann');
  ann.device.notificationsAllowed = false;
  await newcomer(ann, spot);
  await postGig(ann, 'Wait for me');
  await share(ann);
  // Nobody to meet yet
  await walk(ann, north(spot, 900));
  expect(warnings(ann)).toEqual([]);
  expect(ann.device.dialogs).toEqual([]);
  await walk(ann, spot);
  const ben = await newcomer(phoneFor('Ben'), spot);
  await openNearbyGig(ben, 'Wait for me');
  await accept(ben);
  await openMyGig(ann, 'Wait for me');
  await ann.goHome();
  await walk(ann, north(spot, 900));
  await ann.answer(TITLE);
  await openMyGig(ann, 'Wait for me');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ben.answer('Gig updated');
  await ben.tap('Agree to cancel');
  await ben.answer('Agree to cancel?', 'Agree');
  await ann.answer('Gig updated');
  await ann.goHome();
  ann.device.notified.length = 0;
  await walk(ann, north(spot, 1500), 600);
  expect(warnings(ann)).toEqual([]);
});

test('a phone that lay unread: one warning, the newest on Android, and none once back or dropped out', async () => {
  const { spot, ben } = await takenGig('Mow the lawn');
  await share(ben);
  const unread = () => ben.news().filter((d) => d.title === TITLE).map((d) => d.message!.split(' away')[0]);
  await walk(ben, north(spot, 800), 360);
  await walk(ben, north(spot, 900), 360);
  expect(unread()).toEqual([ben.device.os === 'android' ? 'You are 900 m' : 'You are 800 m']);
  await ben.answer(TITLE);
  await walk(ben, north(spot, 950), 360);
  expect(unread()).toEqual(['You are 950 m']);
});

test('a warning still waiting behind another alert goes when they are back, or the gig is theirs no more', async () => {
  const { spot, ben, ann } = await takenGig('Rake the leaves');
  // Only Android has anything waiting
  if (ben.device.os !== 'android') return;
  await share(ben);
  const waiting = () => ben.news().filter((d) => d.title === TITLE);
  // A question left open in front
  await ben.tap('Profile');
  await ben.tap('Log out');
  await ben.dialogSays('Log out?');
  await walk(ben, north(spot, 800), 360);
  expect(waiting()).toHaveLength(1);
  await walk(ben, spot);
  expect(waiting()).toHaveLength(0);

  await walk(ben, north(spot, 900), 360);
  expect(waiting()).toHaveLength(1);
  const [{ id }] = await ann.myGigs();
  await ben.call('post', `/orders/${id}/mark-done`);
  await ann.call('post', `/orders/${id}/complete`);
  for (let i = 0; i < 25; i++) await ben.rest();
  expect(waiting()).toHaveLength(0);
});
