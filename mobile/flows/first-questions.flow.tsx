/** The system's own permission questions, from first start on, as Android 13+ and iPhones put them. */
import { phoneFor } from './support';
import { emailFor, logIn, newcomer, somewhere } from './support/people';

const OFF = 'Notifications are turned off. Allow them in Settings.';
const android = process.env.FLOW_OS === 'android';

test('asked once for each, and called turned off only once refused', async () => {
  const spot = somewhere();
  const email = emailFor('Ada');
  const maker = await newcomer(phoneFor('Ada'), spot, email);
  await maker.closeApp();

  const ada = phoneFor('Ada');
  Object.assign(ada.device, {
    location: { ...spot },
    pushToken: 'ExponentPushToken[firstquestions]',
    notificationsAllowed: false,
    notificationsAsked: 'never',
    locationAllowed: false,
    locationAsked: 'never',
  });
  await ada.openApp();
  await logIn(ada, email);
  await ada.until(() => ada.device.dialogs.length > 0, 'the first question');
  await ada.rest();
  await ada.doesNotSee(OFF);
  await ada.answer('Allow PinGig notifications?', "Don't allow");
  await ada.answer('Allow PinGig location?', 'Allow');
  await ada.sees(OFF);
  await ada.rest();
  expect(ada.device.questions).toEqual(['notifications', 'location']);
  expect(ada.device.dialogs).toEqual([]);

  // The next start: Android may ask once more, an iPhone never does
  await ada.closeApp();
  ada.device.questions.length = 0;
  await ada.openApp();
  if (android) {
    await ada.answer('Allow PinGig notifications?', 'Allow');
  }
  await ada.sees('Alerts for new gigs');
  await ada.rest();
  expect(ada.device.questions).toEqual(android ? ['notifications'] : []);
  if (!android) return ada.sees(OFF);
  await ada.doesNotSee(OFF);

  // Turned off in Settings: Android could ask again, but the answer was no
  Object.assign(ada.device, { notificationsAllowed: false, notificationsAsked: 'once' });
  ada.device.appState('background');
  ada.device.appState('active');
  await ada.sees(OFF);
  expect(ada.device.dialogs).toEqual([]);
});
