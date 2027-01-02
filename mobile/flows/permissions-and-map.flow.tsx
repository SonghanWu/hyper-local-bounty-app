import { phoneFor, pushedTo, type Phone } from './support';
import { accept, emailFor, newcomer, openMyGig, openNearbyGig, postGig, signUp, somewhere } from './support/people';
import { paidGig } from './support/seed';
import { PIN } from './support/pin';

/** Press the pin of this gig: pins are drawn in the order the server sent the gigs. */
async function tapPinFor(phone: Phone, title: string) {
  const pins = () => phone.elements().filter((n) => PIN.test(n.props.accessibilityLabel ?? '') && n.props.onClick);
  for (let i = 0; i < pins().length; i++) {
    pins()[i].props.onClick({ nativeEvent: {} });
    for (let j = 0; j < 5; j++) await phone.rest();
    if (phone.reads(title)) return;
  }
  throw new Error(`No pin opens ${title}`);
}

const pinCount = (phone: Phone) =>
  phone.elements().filter((n) => PIN.test(n.props.accessibilityLabel ?? '') && n.props.onClick).length;

test('location refused: the map does not claim there are no gigs, and says what to do', async () => {
  const spot = somewhere();
  const ben = await newcomer(phoneFor('Ben'), spot);
  await postGig(ben, 'Right next door');

  const ann = phoneFor('Ann');
  ann.device.locationAllowed = false;
  await newcomer(ann, spot);
  await ann.sees('Turn on location');
  await ann.tap('Map');
  await ann.answer('Turn on location');
  // Later the same day the pop-up is gone; only the screen itself is left
  await ann.tap('Nearby');
  await ann.tap('Map');
  for (let i = 0; i < 5; i++) await ann.rest();
  // Nothing was searched, and there is a gig right here
  expect(ann.reads(/^0 gigs within/)).toBe(false);
  expect(ann.reads(/location/i) || ann.hasButton('Open Settings')).toBe(true);
});

test('location switched off while the app is open: pulling down still brings new gigs, or says why not', async () => {
  const spot = somewhere();
  const ben = await newcomer(phoneFor('Ben'), spot);
  const ann = await newcomer(phoneFor('Ann'), spot);
  await ann.sees(/^No gigs within/);
  await paidGig(ben, 'New since you looked');

  ann.device.locationOn = false;
  await ann.pullToRefresh();
  for (let i = 0; i < 20 && !ann.reads('New since you looked') && !ann.reads(/turn on location/i); i++) {
    await ann.rest();
  }
  expect(ann.device.dialogs.length > 0 || ann.reads('New since you looked') || ann.reads(/turn on location/i)).toBe(true);
});

test('allowed once, then taken away, then only approximate: every screen has a way forward', async () => {
  const spot = somewhere();
  const ben = await newcomer(phoneFor('Ben'), spot);
  const ann = await newcomer(phoneFor('Ann'), spot);
  await postGig(ann, 'Before revoking');

  // iOS closes the app when location is changed in Settings
  await ann.closeApp();
  ann.device.locationAllowed = false;
  await ann.openApp();
  await ann.sees('Turn on location');
  expect(ann.hasButton('Open Settings')).toBe(true);
  await openMyGig(ann, 'Before revoking');
  await ann.goBack();
  await ann.tap('Wallet');
  await ann.sees('Paid: Before revoking');
  await ann.tap('Profile');
  await ann.sees('Log out');
  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'No location');
  await ann.type('Reward in dollars', '20');
  await ann.tap('Continue to payment');
  expect((await ann.answer('Location needed')).message).toMatch(/Settings/);
  await ann.tap('Close');

  // Allowed again, but only roughly: a few kilometres of doubt
  await ann.closeApp();
  ann.device.locationAllowed = true;
  ann.device.accuracy = 3000;
  await ann.openApp();
  await ann.sees(/^No gigs within/);
  await ann.tap('Map');
  await ann.sees(/^0 gigs within/);
  await paidGig(ben, 'Roughly here');
  await openNearbyGig(ann, 'Roughly here');
  await accept(ann);
});

test('notifications refused, then allowed in Settings: they start without reinstalling', async () => {
  const token = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
  const phone = phoneFor('Nan');
  phone.device.location = somewhere();
  phone.device.pushToken = token;
  phone.device.notificationsAllowed = false;
  await phone.openApp();
  await signUp(phone, emailFor('Nan'));
  await postGig(phone, 'Tell me when taken');
  expect(pushedTo(token)).toEqual([]);

  // Settings, allow, and back to the app, which iOS keeps running
  phone.device.notificationsAllowed = true;
  await phone.leaveAndReturn();
  await phone.tap('My gigs');
  await phone.tap('Nearby');
  for (let i = 0; i < 30 && !pushedTo(token).length; i++) await phone.rest();
  expect(pushedTo(token)).toEqual(['Nan']);
});

test('map journey: pins match the list, same spot, a gig vanishing under its card, moving, and back again', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const sofa = await paidGig(ann, 'Sofa upstairs');
  await paidGig(ann, 'Same doorway');
  const ben = await newcomer(phoneFor('Ben'), spot);
  await ben.sees('Sofa upstairs');
  await ben.sees('Same doorway');

  await ben.tap('Map');
  await ben.sees('2 gigs within 2 km');
  // At one doorway, two pins would cover each other: one opens both
  expect(pinCount(ben)).toBe(1);
  await tapPinFor(ben, 'Sofa upstairs');
  await ben.sees('Same doorway');

  // Map, gig, back, Nearby, gig, back, Map, and Nearby again
  await ben.tap('Same doorway');
  await ben.sees('Requester');
  await ben.goBack();
  await ben.sees('2 gigs within 2 km');
  await ben.tap('Nearby');
  await ben.sees('Gigs near you');
  await ben.tap('Sofa upstairs');
  await ben.sees('Requester');
  await ben.goBack();
  await ben.sees('Gigs near you');
  await ben.tap('Map');
  await tapPinFor(ben, 'Sofa upstairs');
  await ben.tap('Nearby');
  await ben.sees('Gigs near you');
  await ben.tap('Map');

  // Cancelled while its card is open
  await ann.call('post', `/orders/${sofa}/cancel`);
  await ben.leaveAndReturn();
  await ben.tap('Nearby');
  await ben.tap('Map');
  await ben.sees('1 gig within 2 km');
  await ben.doesNotSee('Sofa upstairs');
  expect(pinCount(ben)).toBe(1);

  // Across town and back
  await ben.walkTo({ latitude: spot.latitude + 0.05, longitude: spot.longitude });
  await ben.leaveAndReturn();
  await ben.sees('0 gigs within 2 km');
  expect(pinCount(ben)).toBe(0);
  await ben.tap('10 km');
  await ben.sees('1 gig within 10 km');
  await ben.tap('Nearby');
  await ben.walkTo(spot);
  await ben.pullToRefresh();
  await ben.sees('Same doorway');
  await ben.doesNotSee('Sofa upstairs');
});

test.each(['ios', 'android'] as const)('%s: location was allowed once, and that has run out: posting asks again instead of sending them to Settings', async (os) => {
  const ann = await newcomer(phoneFor('Ann', undefined, os), somewhere());
  await ann.sees(/^No gigs within/);
  // Away for a while. The app is still there when they come back, the permission is not
  await ann.goTo('background');
  ann.device.locationAllowed = false;
  ann.device.locationAsked = os === 'ios' ? 'never' : 'once';
  await ann.goTo('active');
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'Feed the fish');
  await ann.type('Reward in dollars', '20');
  await ann.tap('Continue to payment');
  await ann.answer('Allow PinGig location?', "Don't allow");
  await ann.answer('Location needed');
  // An iPhone asks once. Android asks a second time, which was this one
  await ann.sees('Continue to payment');
  ann.device.locationAsked = os === 'ios' ? 'never' : 'once';
  await ann.tap('Continue to payment');
  await ann.answer('Allow PinGig location?', 'Allow');
  await ann.answer('Gig posted');
  expect(ann.device.questions.filter((q) => q === 'location')).toHaveLength(2);
});

test('iPhone: Location Services switched off for the whole phone while away: Nearby says that, not that PinGig is not allowed', async () => {
  const ann = await newcomer(phoneFor('Ann', undefined, 'ios'), somewhere());
  await ann.sees(/^No gigs within/);
  await ann.goTo('background');
  ann.device.locationOn = false;
  await ann.goTo('active');
  await ann.sees("PinGig can't see where you are. Turn on Location Services in Settings, under Privacy & Security.");
  // PinGig's own page in Settings has nothing to switch on
  expect(ann.hasButton('Open Settings')).toBe(false);

  await ann.goTo('background');
  ann.device.locationOn = true;
  await ann.goTo('active');
  await ann.sees(/^No gigs within/);
  expect(ann.reads(/can't see where you are/)).toBe(false);
});

test('iPhone: a map that never found them, and "Allow once" has run out: the button asks again', async () => {
  const ann = phoneFor('Ann', undefined, 'ios');
  ann.device.locationOn = false;
  await newcomer(ann, somewhere());
  await ann.tap('Map');
  await ann.answer('Turn on location');
  await ann.sees('Try again');
  await ann.goTo('background');
  Object.assign(ann.device, { locationOn: true, locationAllowed: false, locationAsked: 'never' });
  await ann.goTo('active');
  await ann.tap('Allow location');
  await ann.answer('Allow PinGig location?', 'Allow');
  await ann.sees('0 gigs within 2 km');
  await ann.doesNotSee('Allow location');
});

test('iPhone: "Allow once" has run out with the map open: allowing it again keeps the map as they left it', async () => {
  const ann = await newcomer(phoneFor('Ann', undefined, 'ios'), somewhere());
  await ann.tap('Map');
  await ann.sees('0 gigs within 2 km');
  await ann.goTo('background');
  Object.assign(ann.device, { locationAllowed: false, locationAsked: 'never' });
  await ann.goTo('active');
  const map = () => ann.elements().find((n) => n.props.testID === 'map');
  await ann.until(() => ann.hasButton('Allow location'), 'for the button');
  const before = map();
  expect(before).toBeDefined();
  await ann.tap('Allow location');
  await ann.answer('Allow PinGig location?', 'Allow');
  await ann.until(() => !ann.hasButton('Allow location'), 'for the location');
  // A new one would start over at their own place, at the first zoom
  expect(map() === before).toBe(true);
});
