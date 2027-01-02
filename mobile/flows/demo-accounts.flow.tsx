import { phoneFor, type Phone } from './support';
import { chat, logIn, logOut, newcomer, openMyGig, openNearbyGig, signUp, somewhere } from './support/people';
import { PIN } from './support/pin';
import { paidGig } from './support/seed';

/** Sign up one of the addresses the backend treats as a demo account. */
async function demoUser(name: string, address: string, location = somewhere()) {
  const phone = phoneFor(name);
  phone.device.location = { ...location };
  await phone.openApp();
  await signUp(phone, address);
  await phone.sees('Gigs near you');
  return phone;
}

/** Another tester picking up the same shared account. */
async function sameAccount(name: string, address: string, location = somewhere()) {
  const phone = phoneFor(name);
  phone.device.location = { ...location };
  await phone.openApp();
  await logIn(phone, address);
  await phone.sees('Gigs near you');
  return phone;
}

async function postFree(phone: Phone, title: string) {
  await phone.tap('Nearby');
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', title);
  await phone.type('Reward in dollars', '20');
  await phone.tap('Post gig');
  await phone.answer('Gig posted');
  expect(phone.device.sheetsShown).toBe(0);
}

async function acceptFree(phone: Phone) {
  await phone.tap(/^Accept for \$/);
  await phone.answer('Accept this gig?', 'Accept');
  // No bank details are asked for
  await phone.answer('Gig accepted');
  await phone.sees('In progress');
}

test('an app reviewer goes through everything with the two demo accounts', async () => {
  const spot = somewhere();
  const [first, second] = ['team+appreview@pin-gig.com', 'team+appreview2@pin-gig.com'];
  const rae = await demoUser('Rae', first, spot);
  const sam = await demoUser('Sam', second, spot);
  await logOut(rae);
  await logIn(rae, first);
  await rae.sees('Gigs near you');

  // Opened again, it is still a practice account
  await rae.closeApp();
  await rae.openApp();
  await rae.sees('Gigs near you');
  await postFree(rae, 'Review errand');
  await sam.tap('Map');
  await sam.sees('1 gig within 2 km');
  await sam.tap(PIN);
  await sam.sees('Review errand');
  await openMyGig(rae, 'Review errand');
  await openNearbyGig(sam, 'Review errand');
  await acceptFree(sam);
  await rae.answer('Gig updated');

  await rae.tap('Chat with Sam');
  await sam.tap('Chat with Rae');
  await chat(rae, 'Thanks for helping');
  await sam.sees('Thanks for helping');
  await rae.goBack();
  await sam.goBack();
  await sam.tap('Mark as done');
  await sam.answer('Work finished?', 'Mark as done');
  await rae.answer('Gig updated');
  await rae.tap("Confirm it's done");
  await rae.answer('Is the work done?', 'Complete');
  await rae.answer('Gig completed');
  await sam.answer('Gig updated');

  await sam.goBack();
  await sam.tap('Wallet');
  await sam.sees('Practice account: no real money is charged or paid');
  await sam.sees('Earned: Review errand');
  expect(sam.hasButton('Update payout details')).toBe(false);

  await sam.tap('Profile');
  await sam.type('Name', 'Sam Reviewer');
  await sam.tap('Save changes');
  await sam.answer('Changes saved');

  await rae.tap('Report or block');
  await rae.answer('Options', 'Report');
  await rae.answer('Why are you reporting this?', 'Spam');
  await rae.answer('Report sent');

  await sam.tap('Delete account');
  await sam.answer('Delete account?', 'Delete');
  await sam.answer('Account deleted');
  await sam.sees('New to PinGig?');
});

test('several testers share accounts at once, far apart', async () => {
  const [poster, helper] = ['team+tester1@pin-gig.com', 'team+tester2@pin-gig.com'];
  const toronto = { latitude: 43.65, longitude: -79.38 };
  const tokyo = { latitude: 35.68, longitude: 139.69 };
  const one = await demoUser('Uma', poster, toronto);
  const two = await sameAccount('Uri', poster, tokyo);
  const three = await demoUser('Vic', helper, tokyo);

  await postFree(one, 'Shared errand');
  await openMyGig(two, 'Shared errand');
  await openNearbyGig(three, 'Shared errand');
  await acceptFree(three);
  await two.answer('Gig updated');
  await two.sees('Chat with Vic');

  await two.tap('Chat with Vic');
  await three.tap('Chat with Uma');
  await chat(two, 'This is the other tester');
  await three.sees('This is the other tester');

  await two.goBack();
  await two.goBack();
  await two.tap('Profile');
  await two.tap('Change password');
  await two.type('Current password', 'Sunny123day');
  await two.type('New password', 'Rainy456day');
  await two.type('Confirm new password', 'Rainy456day');
  await two.tap('Save changes');
  expect((await two.answer('Could not save your changes')).message).toMatch(/shared test account/);
  await two.tap('Delete account');
  await two.answer('Delete account?', 'Delete');
  expect((await two.answer('Could not delete account')).message).toMatch(/shared test account/);

  // One of them logging out leaves the others at work
  await logOut(two);
  await chat(three, 'Still there?');
  await openMyGig(one, 'Shared errand');
  await one.tap('Chat with Vic');
  await one.sees('Still there?');
});

test('the map does not call gigs on the other side of the world nearby', async () => {
  const far = await demoUser('Wes', 'team+tester3@pin-gig.com', { latitude: 51.5, longitude: -0.12 });
  const viewer = await demoUser('Xia', 'team+tester4@pin-gig.com', { latitude: -33.86, longitude: 151.2 });
  await postFree(far, 'London errand');
  await viewer.tap('Nearby');
  await viewer.pullToRefresh();
  await viewer.sees('London errand');
  // A testers' report called it a broken filter
  await viewer.sees('Test account: practice gigs are shown at any distance.');
  await viewer.tap('Map');
  await viewer.sees(/^\d+ gigs? at any distance \(test account\)$/);
  expect(viewer.lines().filter((line) => /within 2 km/.test(line) && /^[1-9]/.test(line))).toEqual([]);
});

test('a block on a shared account can be undone, as the app promises', async () => {
  const spot = somewhere();
  const yan = await demoUser('Yan', 'team+tester5@pin-gig.com', spot);
  const zed = await demoUser('Zed', 'team+tester6@pin-gig.com', spot);
  await postFree(zed, 'Please ignore');
  await openNearbyGig(yan, 'Please ignore');
  await yan.tap('Report or block');
  await yan.answer('Options', 'Block user');
  const asked = await yan.answer('Block Zed?', 'Block');
  expect(asked.message).toMatch(/You can unblock later/);
  await yan.answer('Blocked');
  // Whoever uses the account next sees why nothing from Zed shows up
  const next = await sameAccount('Yan', 'team+tester5@pin-gig.com', spot);
  await next.tap('Profile');
  await next.sees('Blocked people');
  await next.tap(/^Unblock /);
  await next.answer('Unblock Zed?', 'Unblock');
  await next.doesNotSee('Blocked people');
});

test('for everyone else the distance counts: the list and the map show the same gigs at each', async () => {
  const home = somewhere();
  const north = (km: number) => ({ ...home, latitude: home.latitude + km / 111.2 });
  const poster = await newcomer(phoneFor('Ben'), home);
  for (const km of [0.2, 0.75, 1.5, 4, 8, 13]) {
    poster.device.location = north(km);
    await paidGig(poster, `Errand ${km} km away`);
  }
  const ann = await newcomer(phoneFor('Ann'), home);
  const wanted = { '500 m': 1, '1 km': 2, '5 km': 4, '10 km': 5, '2 km': 3 };
  for (const [distance, count] of Object.entries(wanted)) {
    await ann.tap(distance);
    await ann.until(() => ann.lines().filter((line) => /^Errand/.test(line)).length === count, `${count} gigs at ${distance} in the list`);
    expect(ann.reads(/Test account/)).toBe(false);
  }
  await ann.tap('Map');
  for (const [distance, count] of Object.entries(wanted)) {
    await ann.tap(distance);
    await ann.sees(`${count} gig${count === 1 ? '' : 's'} within ${distance}`);
  }
}, 60_000);
