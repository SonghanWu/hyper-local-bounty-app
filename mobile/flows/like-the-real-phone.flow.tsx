/**
 * Things a real phone does that the stand-ins used to leave out. Each comes from
 * the source of the library in node_modules; see support/device.tsx.
 */
import { Network, phoneFor, type Phone } from './support';
import { fillInGig, newcomer } from './support/people';

const android = (name: string) => phoneFor(name, undefined, 'android');
const restAWhile = async (phone: Phone) => {
  for (let i = 0; i < 10; i++) await phone.rest();
};

test('Android: looking at another tab and back does not ask for location over and over', async () => {
  const ann = await newcomer(android('Ann'));
  await restAWhile(ann);
  ann.device.locationRequests = 0;

  await ann.tap('My gigs');
  await ann.tap('Nearby');
  await restAWhile(ann);

  // Once or twice for coming back to the tab. Each request pauses and resumes the app
  expect(ann.device.locationRequests).toBeLessThanOrEqual(2);
});

test('Android with location switched off: it asks when they look for gigs, and "No thanks" is not asked again at once', async () => {
  const ann = await newcomer(android('Ann'));
  await restAWhile(ann);
  ann.device.locationOn = false;
  const asked = () => ann.device.dialogs.map((dialog) => dialog.title);

  // Coming back to the app is no reason to ask
  await ann.leaveAndReturn();
  await restAWhile(ann);
  expect(asked()).toEqual([]);

  await ann.pullToRefresh();
  await ann.answer('Turn on device location?', 'No thanks');
  await restAWhile(ann);
  expect(asked()).toEqual([]);
});

test('Android with GPS but without Google\'s better accuracy: one "No thanks", and gigs are posted and the location shared all the same', async () => {
  const ann = await newcomer(android('Ann'));
  await ann.closeApp();
  ann.device.betterAccuracy = false;
  await ann.openApp();
  await ann.answer('Turn on device location?', 'No thanks');
  await ann.sees('Gigs near you');

  await fillInGig(ann, 'Carry a shelf');
  await ann.answer('Gig posted');
  await ann.pullToRefresh();
  await ann.toggle('Share my location');
  await ann.until(() => ann.isOn('Share my location'), 'to share');
  await restAWhile(ann);
  expect(ann.device.dialogs).toEqual([]);

  await ann.closeApp();
  await ann.openApp();
  await ann.answer('Turn on device location?', 'Turn on');
  await restAWhile(ann);
  expect(ann.device.dialogs).toEqual([]);
});

test('Android with location switched off: a signal that comes and goes is no reason to ask again', async () => {
  const network = await Network.start();
  try {
    const ann = await newcomer(phoneFor('Ann', network, 'android'));
    await ann.closeApp();
    ann.device.locationOn = false;
    await ann.openApp();
    await ann.answer('Turn on device location?', 'No thanks');
    for (let i = 0; i < 2; i++) {
      await ann.isLive();
      network.cut();
      await ann.isCutOff();
      network.restore();
    }
    await ann.isLive();
    await restAWhile(ann);
    expect(ann.device.dialogs.map((dialog) => dialog.title)).toEqual([]);
  } finally {
    network.stop();
  }
});

test('Android with location refused: a signal that comes and goes does not ask for it again', async () => {
  const network = await Network.start();
  try {
    const ann = await newcomer(phoneFor('Ann', network, 'android'));
    await ann.closeApp();
    ann.device.locationAllowed = false;
    await ann.openApp();
    await restAWhile(ann);
    ann.device.locationRequests = 0;
    for (let i = 0; i < 2; i++) {
      await ann.isLive();
      network.cut();
      await ann.isCutOff();
      network.restore();
    }
    await ann.isLive();
    await restAWhile(ann);
    expect(ann.device.locationRequests).toBe(0);
  } finally {
    network.stop();
  }
});

test('iPhone: a payment that comes back by pingig://stripe-redirect finishes', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  ann.device.card = 'redirect';
  await fillInGig(ann, 'Water my plants');
  await ann.answer('Gig posted');
});
