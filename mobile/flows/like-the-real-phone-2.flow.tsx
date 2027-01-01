/**
 * More of what a real phone does, from the source of the libraries in
 * node_modules: notifications, links and the Android keyboard. See support/device.tsx.
 */
import { phoneFor, type Phone } from './support';
import { fillInGig, newcomer } from './support/people';

const android = (name: string) => phoneFor(name, undefined, 'android');
const restAWhile = async (phone: Phone) => {
  for (let i = 0; i < 10; i++) await phone.rest();
};

test('Android: an old notification tap is not opened again when the activity restarts', async () => {
  const ann = await newcomer(android('Ann'));
  await fillInGig(ann, 'Water my plants');
  await ann.answer('Gig posted');
  const [gig] = await ann.myGigs();
  await ann.goHome();

  ann.device.tapNotification(gig.id);
  await restAWhile(ann);
  expect(ann.canGoBack()).toBe(true);
  await ann.goHome();

  // Later they make the text bigger in Settings and come back
  await ann.restartActivity();
  await restAWhile(ann);

  // The gig page of the old tap is not on top
  expect(ann.canGoBack()).toBe(false);
});

test('Android: the profile makes room for the keyboard', async () => {
  const ann = android('Ann');
  await ann.openApp();
  // The sign-in form does, which shows that this way of looking works
  expect(await ann.openKeyboard()).toBe(true);

  await newcomer(ann);
  await ann.tap('Profile');
  await ann.tap('Change password');
  await restAWhile(ann);

  expect(await ann.openKeyboard()).toBe(true);
});

test('with no app to open a link, the app says so instead of doing nothing', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  ann.device.noBrowser = true;

  await ann.tap('Profile');
  await ann.tap('Terms of Use');
  await ann.answer('Could not open the link');

  await ann.tap('Wallet');
  await ann.tap('Set up payouts');
  await ann.answer('Could not open payout setup');
});
