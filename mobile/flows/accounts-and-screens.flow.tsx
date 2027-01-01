import { mailedCode, phoneFor } from './support';
import {
  emailFor,
  fillInGig,
  logIn,
  logOut,
  neighbours,
  openMyGig,
  openNearbyGig,
  postGig,
  signUp,
  somewhere,
} from './support/people';
import { PIN } from './support/pin';

test('wandering between all tabs and gigs never gets stuck', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Water the plants');
  await openNearbyGig(ben, 'Water the plants');
  await ben.goBack();
  for (let i = 0; i < 6; i++) {
    await ben.tap('Map');
    await ben.sees('1 gig within 2 km');
    await ben.tap(PIN);
    await ben.tap('Water the plants');
    await ben.sees('Requester');
    await ben.goBack();
    await ben.tap('Close');
    await ben.tap('My gigs');
    await ben.tap(/^Helping \(/);
    await ben.tap('Find gigs');
    await ben.sees('Gigs near you');
    await ben.tap('Water the plants');
    await ben.goBack();
    await ben.tap('Wallet');
    await ben.sees('No payments yet');
    await ben.tap('Profile');
    await ben.sees('Log out');
    await ben.tap('Nearby');
    await ben.sees('Gigs near you');
  }
});

test('someone who skipped the code can still verify when they first post', async () => {
  const phone = phoneFor('Eve');
  phone.device.location = somewhere();
  const email = emailFor('Eve', 'example.com');
  await phone.openApp();
  await phone.tap('Create account');
  await phone.type('Name', 'Eve');
  await phone.type('Email', email);
  await phone.type('Password', 'short');
  await phone.type('Confirm password', 'short');
  await phone.tap('Create account');
  await phone.sees('Use at least 8 characters for your password.');
  await phone.type('Password', 'Sunny123day');
  await phone.type('Confirm password', 'Sunny123day');
  await phone.tap('Create account');
  await phone.tap("I'll do this later");

  await fillInGig(phone, 'My first gig');
  await phone.answer('Verify your email first', 'Send code');
  await phone.type('6-digit code', '000000');
  await phone.tap('Verify email');
  await phone.sees(/^That code is wrong/);
  await phone.type('6-digit code', await mailedCode(email));
  await phone.tap('Verify email');
  await phone.answer('Email verified');

  await postGig(phone, 'My first gig');
  await openMyGig(phone, 'My first gig');
  await phone.sees('Open');
});

test('two people share one phone, and closing the app keeps you logged in', async () => {
  const phone = phoneFor('Ann');
  phone.device.location = somewhere();
  const [ann, bob] = [emailFor('Ann'), emailFor('Bob')];
  await phone.openApp();
  await signUp(phone, ann);
  await postGig(phone, "Ann's gig");
  await logOut(phone);
  await signUp(phone, bob);
  await phone.sees("Ann's gig");
  await phone.tap('My gigs');
  await phone.sees("You haven't posted a gig yet");
  await phone.tap('Wallet');
  await phone.sees('No payments yet');

  await phone.closeApp();
  await phone.openApp();
  await phone.sees("Ann's gig");
  await logOut(phone);

  await logIn(phone, ann, 'Wrong123pass');
  await phone.sees('Wrong email, phone number or password.');
  await logIn(phone, ann);
  await openMyGig(phone, "Ann's gig");
  await phone.goBack();
  await phone.tap('Wallet');
  await phone.sees("Paid: Ann's gig");
});

test('editing a gig, then trying to leave with it still open', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Clean windows');
  await openMyGig(ann, 'Clean windows');
  for (const title of ['Clean 3 windows', 'Clean 4 windows']) {
    await ann.tap('Edit gig');
    await ann.type('What do you need done?', title);
    await ann.type('Details (optional)', '');
    await ann.tap('Save changes');
    // Not just in the form, which closes once it is saved
    await ann.sees('Open');
    await ann.sees(title);
  }
  await openNearbyGig(ben, 'Clean 4 windows');
  await ann.goBack();

  await ann.tap('Profile');
  await ann.tap('Delete account');
  await ann.answer('Delete account?', 'Delete');
  await ann.answer('Could not delete account');
  await openMyGig(ann, 'Clean 4 windows');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');
  await ann.goBack();
  await ann.tap('Profile');
  await ann.tap('Delete account');
  await ann.answer('Delete account?', 'Delete');
  await ann.answer('Account deleted');
  await ann.sees('New to PinGig?');
});

test('reporting and blocking someone hides their gigs', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Odd request');
  await postGig(ann, 'Another odd request');
  await openNearbyGig(ben, 'Odd request');
  await ben.tap('Report or block');
  await ben.answer('Options', 'Report');
  await ben.answer('Why are you reporting this?', 'Scam or fraud');
  await ben.answer('Report sent');
  await ben.tap('Report or block');
  await ben.answer('Options', 'Block user');
  await ben.answer('Block Ann?', 'Block');
  await ben.answer('Blocked');
  await ben.sees('Gigs near you');
  await ben.pullToRefresh();
  await ben.sees('No gigs within 1 km');
});

test('without location the app explains itself and recovers', async () => {
  const phone = phoneFor('Fay');
  phone.device.location = somewhere();
  phone.device.locationAllowed = false;
  await phone.openApp();
  await signUp(phone, emailFor('Fay'));
  await phone.sees('Turn on location');
  await phone.tap('Map');
  await phone.answer('Turn on location');
  await phone.tap('Nearby');
  phone.device.locationAllowed = true;
  await phone.tap('Try again');
  await postGig(phone, 'Now it works');
});

test('impatient tapping posts and pays for one gig only', async () => {
  const [ann] = await neighbours('Ann');
  for (let i = 1; i <= 3; i++) {
    await ann.tap('Post a gig', { times: 3 });
    await ann.type('What do you need done?', `Hurry ${i}`);
    await ann.type('Reward in dollars', '20');
    await ann.tap('Continue to payment', { times: 5 });
    await ann.answer('Gig posted');
    expect(ann.device.sheetsShown).toBe(i);
  }
  await ann.tap('My gigs');
  await ann.sees('Posted (3)');
});
