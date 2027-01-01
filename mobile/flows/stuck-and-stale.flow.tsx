/**
 * A phone that never finds itself, a card left open on the map, a code that was
 * never mailed, paying twice and a refund that comes while the Wallet is open.
 */
import { mailedCode, phoneFor, stripeEvent } from './support';
import { emailFor, newcomer, openMyGig, postGig, somewhere, PASSWORD } from './support/people';
import { finishedGig, setUpPayouts } from './support/seed';
import { PIN } from './support/pin';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('the map stops waiting for a phone that never answers, and the tabs keep working', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  await postGig(ann, 'Carry boxes');

  const ben = await newcomer(phoneFor('Ben'), location);
  await ben.closeApp();
  ben.device.gpsMs = Infinity;
  ben.device.lastKnown = null;
  await ben.openApp();
  await ben.tap('Map');
  await ben.sees('Getting your location');
  await ben.tap('Nearby');
  await ben.sees('Gigs near you');
  await ben.tap('Map');

  await wait(21_000);
  await ben.sees("Can't find your location");
  await ben.doesNotSee('Getting your location');
  await ben.tap('Nearby');
  // Nothing is wrong with their settings, so it doesn't send them there
  await ben.sees("Can't find your location");
  await ben.doesNotSee('Turn on location');
  await ben.tap('Map');

  // The phone has found itself by now
  ben.device.gpsMs = 0;
  await ben.tap('Try again');
  await ben.sees(/^1 gig within/);
});

test('a gig posted at the pin of the open card shows in it', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  await postGig(ann, 'First at this door');
  const ben = await newcomer(phoneFor('Ben'), location);
  await ben.tap('Map');
  await ben.sees(/^1 gig within/);
  await ben.tap(PIN);
  await ben.sees('First at this door');

  await postGig(ann, 'Second at this door');
  await wait(10_500);
  await ben.sees(/^2 gigs within/);
  await ben.sees('Second at this door');
  await ben.sees('First at this door');
});

test('sign-up says so when the code could not be mailed, and sends a new one', async () => {
  const cat = phoneFor('Cat');
  cat.device.location = somewhere();
  await cat.openApp();
  const email = emailFor('unlucky', 'example.org');
  await cat.tap('Create account');
  await cat.type('Name', 'Cat');
  await cat.type('Email', email);
  await cat.type('Password', PASSWORD);
  await cat.type('Confirm password', PASSWORD);
  await cat.tap('Create account');
  await cat.sees(/We couldn't send a code to/);
  await cat.doesNotSee(/We sent a 6-digit code/);

  await cat.tap('Send a new code');
  await cat.answer('Code sent');
  await cat.type('6-digit code', await mailedCode(email));
  await cat.tap('Verify email');
  await cat.answer('Email verified');
});

test('paying for a gig that is paid already is not called a failed payment', async () => {
  const dan = await newcomer(phoneFor('Dan'), somewhere());
  dan.device.card = 'cancel';
  await dan.tap('Post a gig');
  await dan.type('What do you need done?', 'Paid elsewhere');
  await dan.type('Reward in dollars', '20');
  await dan.tap('Continue to payment');
  await dan.answer('Payment needed');
  await openMyGig(dan, 'Paid elsewhere');
  const [gig] = await dan.myGigs();
  await stripeEvent('payment_intent.succeeded', { id: gig.paymentIntentId, latest_charge: `ch_${gig.id}`, metadata: { orderId: gig.id } });

  dan.device.card = 'pay';
  await dan.tap(/^Pay /);
  expect((await dan.answer('Nothing to pay')).message).toMatch('already paid');
  await dan.sees('Open');
});

test('a refund of a gig already paid out reaches the open Wallet', async () => {
  const location = somewhere();
  const eve = await newcomer(phoneFor('Eve'), location);
  const fay = await newcomer(phoneFor('Fay'), location);
  await setUpPayouts(fay);
  const id = await finishedGig(eve, fay, 'Refunded later', 20);
  await eve.goHome();
  await eve.tap('Wallet');
  await eve.sees('Paid: Refunded later');
  eve.putAway();

  const gig = (await eve.myGigs()).find((g) => g.id === id)!;
  await stripeEvent('charge.refunded', { payment_intent: gig.paymentIntentId, refunded: true });
  await eve.sees('Refunded: Refunded later');
});

test('the map recovers: refused then allowed, switched off midway, and hurried tab switching', async () => {
  const location = somewhere();
  const gus = await newcomer(phoneFor('Gus'), location);
  await postGig(gus, 'Mow the lawn');

  const hal = await newcomer(phoneFor('Hal'), location);
  await hal.closeApp();
  hal.device.locationAllowed = false;
  await hal.openApp();
  await hal.tap('Map');
  await hal.answer('Turn on location');
  await hal.sees('Turn on location to see gigs');
  await hal.goTo('background');
  hal.device.locationAllowed = true;
  await hal.goTo('active');
  await hal.sees(/^1 gig within/);

  // Switched off with the map open, then an app start without any position
  hal.device.locationOn = false;
  await hal.leaveAndReturn();
  await hal.sees(/^1 gig within/);
  await hal.closeApp();
  // Android asks to switch it on, once by each screen that needs it; an iPhone only says it can't find them
  const declines = () => hal.device.os === 'android' && hal.answer('Turn on device location?', 'No thanks');
  await hal.openApp();
  await declines();
  await hal.tap('Map');
  await declines();
  if (hal.device.os === 'ios') {
    await hal.answer('Turn on location');
    await hal.sees('Turn on location to see gigs');
  } else await hal.sees("Can't find your location");
  hal.device.locationOn = true;
  await hal.tap('Try again');
  await hal.sees(/^1 gig within/);

  hal.device.gpsMs = 1500;
  for (let i = 0; i < 6; i++) {
    await hal.tap('Nearby');
    await hal.tap('Map');
    await hal.tap('Nearby');
    await hal.tap('Post a gig');
    await hal.tap('Close');
    await hal.tap('Map');
  }
  await hal.sees(/^1 gig within/);
});
