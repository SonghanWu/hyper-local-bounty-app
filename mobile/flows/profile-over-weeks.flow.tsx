/**
 * The Profile tab used the way people use it over weeks: a new name in the
 * middle of a gig, settings changed on two phones or without signal, blocking
 * and unblocking again and again, and leaving while gigs are still open.
 */
import { Network, database, phoneFor, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  logIn,
  neighbours,
  newcomer,
  openMyGig,
  openNearbyGig,
  postGig,
  somewhere,
} from './support/people';
import { finishedGig, paidGig, setUpPayouts } from './support/seed';

async function rename(phone: Phone, name: string) {
  await phone.tap('Profile');
  await phone.type('Name', name);
  await phone.tap('Save changes');
  await phone.answer('Changes saved');
}

async function saveDistance(phone: Phone, distance: string) {
  await phone.tap('Profile');
  await phone.tap(distance);
  await phone.tap('Save changes');
  await phone.answer('Changes saved');
}

/** Which of the choices on screen is lit up. */
function chosen(phone: Phone) {
  const lit = phone
    .elements()
    .find((n) => n.props.accessibilityRole === 'radio' && n.props.accessibilityState?.checked);
  return lit?.findAll((t) => (t.type as string) === 'Text')[0]?.children.join('');
}

/** Leave the Profile tab and come back, then wait for what the server has. */
async function profileAgain(phone: Phone) {
  await phone.tap('My gigs');
  await phone.tap('Profile');
}

async function shows(phone: Phone, distance: string) {
  for (let i = 0; i < 100 && chosen(phone) !== distance; i++) await phone.rest();
  expect(chosen(phone)).toBe(distance);
}

const emailOf = (name: string, email: string) => ({ name, email });
const record = ({ email }: { email: string }) =>
  database('SELECT name, "notificationRadius" AS radius FROM users WHERE email = $1', [email])[0];

async function twoPhones(name: string) {
  const spot = somewhere();
  const who = emailOf(name, emailFor(name));
  const first = await newcomer(phoneFor(name), spot, who.email);
  const second = phoneFor(name);
  second.device.location = { ...spot };
  await second.openApp();
  await logIn(second, who.email);
  await second.sees('Gigs near you');
  return { first, second, who, spot };
}

test('a new name in the middle of a gig and a chat: the other person meets it everywhere, and the old one back again', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  await postGig(ann, 'Paint the fence');
  await openNearbyGig(ben, 'Paint the fence');
  await accept(ben);
  await openMyGig(ann, 'Paint the fence');
  await ann.tap('Chat with Ben');
  await chat(ann, 'The paint is by the door');
  await ann.sees('The paint is by the door');
  await ann.goBack();
  await ann.goBack();

  await ben.tap('Chat with Ann');
  await ben.sees('The paint is by the door');
  await rename(ann, 'Annabel');
  await openMyGig(ann, 'Paint the fence');
  await ann.tap('Chat with Ben');
  await chat(ann, 'Call me Annabel');
  // Into the chat that was open all along
  await ben.sees('Call me Annabel');
  await ben.sees('Annabel');
  await ann.goBack();
  await ann.goBack();
  await ben.goBack();
  await ben.goBack();
  await openMyGig(ben, 'Paint the fence', 'Helping');
  await ben.sees('Annabel');
  await ben.sees('Chat with Annabel');
  await ben.goBack();
  await ben.sees(/^For Annabel, posted /);

  await ben.tap('Paint the fence');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  await ben.goBack();

  await rename(ann, 'Ann');
  await ben.tap('Nearby');
  await ben.tap('My gigs');
  await ben.sees(/^For Ann, posted /);
  await ben.tap('Paint the fence');
  await ben.sees('Chat with Ann');
  expect(ben.reads('Annabel')).toBe(false);
});

test('two neighbours called Sam: blocking one leaves the other alone', async () => {
  const [ann, sam, other] = await neighbours('Ann', 'Sam', 'Toby');
  await rename(other, 'Sam');
  await postGig(sam, 'Sam one: rake leaves');
  await postGig(other, 'Sam two: fix a shelf');

  await openNearbyGig(ann, 'Sam one: rake leaves');
  await ann.tap('Report or block');
  await ann.answer('Options', 'Block user');
  await ann.answer('Block Sam?', 'Block');
  await ann.answer('Blocked');
  await ann.sees('Sam two: fix a shelf');
  await ann.doesNotSee('Sam one: rake leaves');
  await ann.tap('Map');
  await ann.sees('1 gig within 2 km');

  await ann.tap('Profile');
  await ann.sees('Blocked people');
  await ann.tap('Unblock Sam');
  await ann.answer('Unblock Sam?', 'Unblock');
  await ann.doesNotSee('Blocked people');
  await ann.tap('Map');
  await ann.sees('2 gigs within 2 km');
  await ann.tap('Nearby');
  await ann.sees('Sam one: rake leaves');
});

test('the alert distance changed back and forth on two phones, with the app closed at once', async () => {
  const { first, second, who } = await twoPhones('Ann');
  await saveDistance(first, '500 m');
  // Swiped away the moment it says so
  await first.closeApp();
  await second.tap('Profile');
  await shows(second, '500 m');
  await saveDistance(second, '5 km');
  await first.openApp();
  await first.tap('Profile');
  await shows(first, '5 km');

  await saveDistance(first, '1 km');
  // The other phone still shows 5 km; only the name is saved from it
  await second.type('Name', 'Annie');
  await second.tap('Save changes');
  await second.answer('Changes saved');
  expect(record(who)).toEqual({ name: 'Annie', radius: 1000 });
  await shows(second, '1 km');
  await profileAgain(first);
  await first.sees('Annie');
  await shows(first, '1 km');

  // Chosen but never saved, then the app is closed: nothing has changed
  await first.tap('5 km');
  await first.closeApp();
  await first.openApp();
  await first.tap('Profile');
  await shows(first, '1 km');
  expect(record(who)).toEqual({ name: 'Annie', radius: 1000 });
});

test('changed without signal: it is not lost, and saving again later keeps it', async () => {
  const network = await Network.start();
  try {
    const who = emailOf('Ann', emailFor('Ann'));
    const ann = await newcomer(phoneFor('Ann', network), somewhere(), who.email);
    await ann.tap('Profile');
    await ann.tap('500 m');
    await ann.type('Name', 'Annie');
    network.cut();
    await ann.tap('Save changes');
    await ann.answer('Could not save your changes');
    await profileAgain(ann);
    await ann.sees('Annie');
    await shows(ann, '500 m');
    expect(record(who)).toEqual({ name: 'Ann', radius: 2000 });

    network.restore();
    await profileAgain(ann);
    await ann.sees('Annie');
    await shows(ann, '500 m');
    await ann.tap('Save changes');
    await ann.answer('Changes saved');
    expect(record(who)).toEqual({ name: 'Annie', radius: 500 });
  } finally {
    network.stop();
  }
});

test('Profile first opened without signal: once it loads, saving only the distance leaves the name alone', async () => {
  const network = await Network.start();
  try {
    const who = emailOf('Ann', emailFor('Ann'));
    const ann = await newcomer(phoneFor('Ann', network), somewhere(), who.email);
    network.cut();
    await ann.tap('Profile');
    await ann.answer("Couldn't load your profile");
    network.restore();
    await profileAgain(ann);
    await ann.sees(who.email);
    await ann.sees('Ann');
    await ann.tap('1 km');
    await ann.tap('Save changes');
    await ann.answer('Changes saved');
    expect(record(who)).toEqual({ name: 'Ann', radius: 1000 });
  } finally {
    network.stop();
  }
});

test('blocked and unblocked three times in the middle of a gig: the chat and the list follow each time', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Carry boxes');
  await openNearbyGig(ben, 'Carry boxes');
  await accept(ben);
  await openMyGig(ann, 'Carry boxes');
  await ben.tap('Chat with Ann');
  // Loaded after the block, it would open as closed
  await ben.type('Type a message', '');

  for (const round of [1, 2, 3]) {
    await ann.tap('Report or block');
    await ann.answer('Options', 'Block user');
    await ann.answer('Block Ben?', 'Block');
    await ann.answer('Blocked');
    // Blocking leaves the gig page; the gig itself stays
    await ann.sees(/^Posted \(1\)$/);
    await chat(ben, `Round ${round}: hello?`);
    await ben.answer('Message not sent');

    await ann.tap('Profile');
    await ann.tap('Unblock Ben');
    await ann.answer('Unblock Ben?', 'Unblock');
    await ann.doesNotSee('Blocked people');

    // What could not be sent is still in the field
    await ben.tap('send');
    await openMyGig(ann, 'Carry boxes');
    await ann.tap('Chat with Ben');
    await ann.sees(`Round ${round}: hello?`);
    expect(ann.lines().filter((line) => line === `Round ${round}: hello?`)).toHaveLength(1);
    await ann.goBack();
  }
});

test('reporting someone does not block them: the next gig between them goes as usual', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Sort the garage');
  await openNearbyGig(ben, 'Sort the garage');
  await ben.tap('Report or block');
  await ben.answer('Options', 'Report');
  await ben.answer('Why are you reporting this?', 'Spam');
  await ben.answer('Report sent');
  await ben.goBack();
  await ben.tap('Profile');
  await ben.sees('Log out');
  expect(ben.reads('Blocked people')).toBe(false);
  await openNearbyGig(ben, 'Sort the garage');
  await accept(ben);
  await ben.sees('Chat with Ann');
});

test('leaving with gigs in every state: refused until the last one is over, then the other person keeps the history', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  await setUpPayouts(ann);
  await finishedGig(ann, ben, 'Old finished job', 20);
  const open = await paidGig(ann, 'Still open');
  const taken = await paidGig(ann, 'Being worked on');
  const done = await paidGig(ann, 'Waiting to be confirmed');
  const disputed = await paidGig(ann, 'Argued about');
  const asked = await paidGig(ann, 'Asked to cancel');
  for (const id of [taken, done, disputed, asked]) await ben.call('post', `/orders/${id}/accept`);
  for (const id of [done, disputed]) await ben.call('post', `/orders/${id}/mark-done`);
  await ann.call('post', `/orders/${disputed}/dispute`);
  await ann.call('post', `/orders/${asked}/cancel`);

  const refused = async (phone: Phone, count: number) => {
    await phone.goHome();
    await phone.tap('Profile');
    await phone.tap('Delete account');
    await phone.answer('Delete account?', 'Delete');
    expect((await phone.answer('Could not delete account')).message).toBe(
      `You have ${count} open ${count === 1 ? 'gig' : 'gigs'}. Complete or cancel ${count === 1 ? 'it' : 'them'} before deleting your account.`,
    );
    await phone.sees('Save changes');
  };
  await refused(ann, 5);
  await refused(ben, 4);

  await ann.call('post', `/orders/${open}/cancel`);
  await ben.call('post', `/orders/${asked}/cancel-request/approve`);
  await ann.call('post', `/orders/${done}/complete`);
  await ann.call('post', `/orders/${disputed}/complete`);
  await refused(ann, 1);
  await refused(ben, 1);
  await ben.call('post', `/orders/${taken}/mark-done`);
  await ann.call('post', `/orders/${taken}/complete`);

  await ann.goHome();
  await ann.tap('Profile');
  await ann.tap('Delete account');
  await ann.answer('Delete account?', 'Delete');
  await ann.answer('Account deleted');
  await ann.sees('New to PinGig?');

  await ben.goHome();
  await ben.tap('My gigs');
  await ben.tap(/^Helping \(/);
  await ben.sees('Old finished job');
  await ben.sees(/^For Deleted user, posted /);
  await ben.tap('Old finished job');
  await ben.tap('Chat with Deleted user');
  await ben.sees('They deleted their account, so no message can be sent.');
  await ben.goBack();
  await ben.goBack();
  await ben.tap('Wallet');
  await ben.sees('Earned: Old finished job');
});

test('someone blocked deletes their account: the entry can still be cleared from the list', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ben, 'Borrow a drill');
  await openNearbyGig(ann, 'Borrow a drill');
  await ann.tap('Report or block');
  await ann.answer('Options', 'Block user');
  await ann.answer('Block Ben?', 'Block');
  await ann.answer('Blocked');

  await openMyGig(ben, 'Borrow a drill');
  await ben.tap('Cancel gig');
  await ben.answer('Cancel this gig?', 'Cancel gig');
  await ben.answer('Gig cancelled');
  await ben.goBack();
  await ben.tap('Profile');
  await ben.tap('Delete account');
  await ben.answer('Delete account?', 'Delete');
  await ben.answer('Account deleted');

  await ann.tap('Profile');
  await ann.tap('Unblock Deleted user');
  await ann.answer('Unblock Deleted user?', 'Unblock');
  await ann.doesNotSee('Blocked people');
});
