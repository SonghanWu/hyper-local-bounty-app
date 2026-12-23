import { phoneFor, type Phone } from './support';
import { accept, chat, emailFor, fillInGig, logIn, logOut, neighbours, newcomer, openMyGig, openNearbyGig, postGig, signUp, somewhere } from './support/people';

const PASSWORD = 'Sunny123day';

async function changePassword(phone: Phone, to: string) {
  await phone.tap('Profile');
  await phone.tap('Change password');
  await phone.type('Current password', PASSWORD);
  await phone.type('New password', to);
  await phone.type('Confirm new password', to);
  await phone.tap('Save changes');
  await phone.answer('Changes saved');
}

test('killed on the payment sheet: the gig waits, and is paid once', async () => {
  const [ann] = await neighbours('Ann');
  ann.device.card = 'cancel';
  await fillInGig(ann, 'Interrupted');
  await ann.closeApp();
  await ann.openApp();
  // Our simulated phone can't stop code that was waiting when the app was killed
  await ann.answer('Payment needed');
  await openMyGig(ann, 'Interrupted');
  ann.device.card = 'pay';
  await ann.tap(/^Pay /);
  await ann.sees('Open');
  expect(await ann.myGigs()).toHaveLength(1);
});

test('killed right after paying: the gig is paid when the app opens again', async () => {
  const [ann] = await neighbours('Ann');
  const paid = new Promise<void>((resolve) => {
    const pay = ann.device.onPaid;
    ann.device.onPaid = (secret) => (pay(secret), resolve());
  });
  await fillInGig(ann, 'Paid and gone');
  await paid;
  await ann.closeApp();
  await ann.openApp();
  await openMyGig(ann, 'Paid and gone');
  await ann.sees('Open');
  expect(ann.device.sheetsShown).toBe(1);
});

test('killed in the chat: all messages are there afterwards', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Chatty gig');
  await openNearbyGig(ben, 'Chatty gig');
  await accept(ben);
  await ben.tap('Chat with Ann');
  await chat(ben, 'First');
  await ben.sees('First');
  await ben.closeApp();
  await openMyGig(ann, 'Chatty gig');
  await ann.tap('Chat with Ben');
  await chat(ann, 'Second');
  await ann.sees('Second');
  await ben.openApp();
  await openMyGig(ben, 'Chatty gig', 'Helping');
  await ben.tap('Chat with Ann');
  await ben.sees('First');
  await ben.sees('Second');
});

describe('Notifications', () => {
  test('a tap opens the gig, whether or not the app was running', async () => {
    const [ann] = await neighbours('Ann');
    await postGig(ann, 'Tapped gig');
    const [{ id }] = await ann.myGigs();
    ann.device.tapNotification(id);
    await ann.sees('Requester');
    await ann.goBack();
    await ann.closeApp();
    ann.device.startedFrom = id;
    await ann.openApp();
    await ann.sees('Tapped gig');
    await ann.sees('Requester');
    await ann.goBack();
    await ann.sees('Gigs near you');
  });

  test('a tap after logging out shows the login screen, not the gig', async () => {
    const [ann] = await neighbours('Ann');
    await postGig(ann, 'Private gig');
    const [{ id }] = await ann.myGigs();
    await logOut(ann);
    ann.device.tapNotification(id);
    await ann.rest();
    await ann.sees('New to PinGig?');
    await ann.closeApp();
    ann.device.startedFrom = id;
    await ann.openApp();
    await ann.sees('New to PinGig?');
  });

  test('refusing them does not stop anything', async () => {
    const phone = phoneFor('Ann');
    phone.device.notificationsAllowed = false;
    await newcomer(phone);
    await postGig(phone, 'Quiet gig');
  });
});

test('location refused, then allowed in Settings', async () => {
  const phone = phoneFor('Ann');
  phone.device.locationAllowed = false;
  await newcomer(phone);
  await phone.sees('Turn on location');
  await phone.tap('Try again');
  await phone.sees('Turn on location');
  await phone.tap('Map');
  await phone.answer('Turn on location');
  await phone.tap('Nearby');
  phone.device.locationAllowed = true;
  await phone.tap('Try again');
  await phone.sees(/^No gigs within/);
  await postGig(phone, 'Located gig');
});

describe('Logins', () => {
  test('a new password logs out the other phone, and only that one', async () => {
    const email = emailFor('Ann');
    const location = somewhere();
    const mine = await newcomer(phoneFor('Ann'), location, email);
    const other = phoneFor('Thief');
    other.device.location = location;
    await other.openApp();
    await logIn(other, email);
    await other.sees('Gigs near you');
    // Logins are told apart by the second
    await new Promise((resolve) => setTimeout(resolve, 1100));

    await changePassword(mine, 'Rainy456day');
    await other.tap('My gigs');
    await other.answer('Please log in again');
    other.device.dialogs.length = 0;
    await other.sees('New to PinGig?');
    await logIn(other, email);
    await other.sees('Invalid credentials');

    await mine.tap('Nearby');
    await postGig(mine, 'Still here');
    await mine.closeApp();
    await mine.openApp();
    await openMyGig(mine, 'Still here');
  });
});

describe('Installing', () => {
  test('an update keeps the login of an older version', async () => {
    const [ann] = await neighbours('Ann');
    await postGig(ann, 'Old gig');
    await ann.closeApp();
    await ann.forgetInstallMark();
    await ann.openApp();
    await openMyGig(ann, 'Old gig');
  });

  test('a reinstalled app does not open as whoever used it before', async () => {
    const [ann] = await neighbours('Ann');
    await ann.reinstallApp();
    await ann.sees('New to PinGig?');
    await ann.closeApp();
    await ann.openApp();
    await ann.sees('New to PinGig?');
  });

  test('the next person on the same phone sees nothing of the last one', async () => {
    const [ann] = await neighbours('Ann');
    await postGig(ann, 'Secret gig');
    await logOut(ann);
    await signUp(ann, emailFor('Bea'));
    await ann.sees('Gigs near you');
    await ann.tap('My gigs');
    await ann.sees('Posted (0)');
    await ann.tap('Wallet');
    await ann.sees('No payments yet');
  });
});
