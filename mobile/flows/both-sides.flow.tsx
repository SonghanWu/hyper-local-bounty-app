/** Two people who each work for the other: the roles and the gigs never get mixed up. */
import fs from 'fs';
import { phoneFor, type Phone } from './support';
import {
  accept,
  chat,
  finishPayoutSetup,
  neighbours,
  newcomer,
  openMyGig,
  openNearbyGig,
  postGig,
  somewhere,
} from './support/people';
import { finishedGig, paidGig, setUpPayouts } from './support/seed';
import { happenedAt } from './support/time';
import { PIN } from './support/pin';

const newToken = () => `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;

/** Gig news the server has pushed to this phone. */
const newsTo = (token: string): string[] =>
  fs
    .readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('FLOW push '))
    .map((line) => JSON.parse(line.slice('FLOW push '.length)))
    .filter((push) => push.to === token && push.data.type === 'ORDER_UPDATE')
    .map((push) => push.body);

const ACTIONS =
  /^(Confirm it's done|Report a problem|Mark as done|Cancel gig|Edit gig|Edit and reopen|Agree to cancel|Decline|Chat with .*|Accept for .*|Pay .*)$/;
const actions = (phone: Phone) => phone.buttons().filter((label) => ACTIONS.test(label)).sort();
const NOTICES = /^(Is the work done\?|Waiting for confirmation|Cancellation requested|Problem reported|Payment on hold)$/;
const notices = (phone: Phone) => phone.lines().filter((line) => NOTICES.test(line));

/** Whatever is open, over to one of their own gigs. */
async function visit(phone: Phone, title: string, tab: 'Posted' | 'Helping') {
  await phone.goHome();
  await openMyGig(phone, title, tab);
  await phone.sees(title);
}

async function tabCounts(phone: Phone, posted: number, helping: number) {
  await phone.goHome();
  await phone.tap('My gigs');
  await phone.sees(`Posted (${posted})`);
  await phone.sees(`Helping (${helping})`);
}

/** Every row of the wallet as "what | how much", in any order. */
async function wallet(phone: Phone, expected: string[]) {
  await phone.goHome();
  await phone.tap('Wallet');
  for (const row of expected) await phone.sees(row.split(' | ')[0]);
  const lines = phone.lines();
  const rows = lines.flatMap((line, i) =>
    /^(Paid|Earned|Refunded)[^:]*:/.test(line) ? [`${line} | ${lines.slice(i).find((l) => /^[−+]\$/.test(l))}`] : [],
  );
  expect(rows.sort()).toEqual([...expected].sort());
}

/** Both on the same spot, both able to be paid. */
async function pair() {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ann);
  await setUpPayouts(ben);
  return [ann, ben] as const;
}

/** Each takes the other's gig. */
async function swap(ann: Phone, ben: Phone, annsGig: string, bensGig: string) {
  await postGig(ann, annsGig);
  await postGig(ben, bensGig, '30');
  await openNearbyGig(ben, annsGig);
  await accept(ben);
  await openNearbyGig(ann, bensGig);
  await accept(ann);
}

test('one gig each way: buttons, chats, lists and money follow the gig, however they jump between them', async () => {
  const [ann, ben] = await pair();
  await swap(ann, ben, 'Walk Ann’s dog', 'Fix Ben’s bike');

  await visit(ann, 'Walk Ann’s dog', 'Posted');
  expect(actions(ann)).toEqual(['Cancel gig', 'Chat with Ben', "Confirm it's done"]);
  await ann.tap('Chat with Ben');
  await chat(ann, 'The leash is on the hook');
  await ann.sees('The leash is on the hook');
  await visit(ann, 'Fix Ben’s bike', 'Helping');
  expect(actions(ann)).toEqual(['Cancel gig', 'Chat with Ben', 'Mark as done']);
  await ann.tap('Chat with Ben');
  await chat(ann, 'Which tyre is flat?');
  await ann.sees('Which tyre is flat?');
  expect(ann.reads('The leash is on the hook')).toBe(false);

  await visit(ben, 'Fix Ben’s bike', 'Posted');
  await ben.tap('Chat with Ann');
  await ben.sees('Which tyre is flat?');
  expect(ben.reads('The leash is on the hook')).toBe(false);
  await ben.type('Type a message', 'The back one, I think');
  await visit(ben, 'Walk Ann’s dog', 'Helping');
  await ben.tap('Chat with Ann');
  await ben.sees('The leash is on the hook');
  expect(ben.reads('Which tyre is flat?')).toBe(false);
  expect(ben.reads('The back one, I think')).toBe(false);
  await ben.goBack();
  await ben.goBack();
  // The list is still on the side he was looking at
  await ben.sees(/^For Ann, posted /);
  expect(ben.reads('Ann is your helper')).toBe(false);
  await ben.tap(/^Posted \(/);
  await ben.sees('Ann is your helper');
  expect(ben.reads(/^For Ann/)).toBe(false);
  await ben.tap('Fix Ben’s bike');
  await ben.tap('Chat with Ann');
  await ben.sees('The back one, I think');
  await ben.tap('send');
  await ann.sees('The back one, I think');

  // Ben finishes Ann's dog while Ann is still in the chat about the bike
  await visit(ben, 'Walk Ann’s dog', 'Helping');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  for (let i = 0; i < 5; i++) await ann.rest();
  expect(ann.device.dialogs).toEqual([]);
  await ann.goBack();
  await ann.sees('In progress');
  expect(notices(ann)).toEqual([]);
  await visit(ann, 'Walk Ann’s dog', 'Posted');
  expect(notices(ann)).toEqual(['Is the work done?']);
  expect(actions(ann)).toEqual(['Chat with Ben', "Confirm it's done", 'Report a problem']);
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ben.answer('Gig updated');

  await visit(ann, 'Fix Ben’s bike', 'Helping');
  expect(notices(ann)).toEqual([]);
  expect(actions(ann)).toEqual(['Cancel gig', 'Chat with Ben', 'Mark as done']);
  await wallet(ann, ['Paid: Walk Ann’s dog | −$20.00']);
  await wallet(ben, ['Paid: Fix Ben’s bike | −$30.00', 'Earned: Walk Ann’s dog | +$17.00']);
});

test('old notifications about one gig, tapped from the chat of the other, open the right one in the right role', async () => {
  const location = somewhere();
  const phones: Phone[] = [];
  for (const name of ['Ann', 'Ben']) {
    const phone = phoneFor(name);
    phone.device.pushToken = newToken();
    phones.push(await newcomer(phone, location));
  }
  const [ann, ben] = phones;
  await setUpPayouts(ann);
  await setUpPayouts(ben);
  await swap(ann, ben, 'Ann’s errand', 'Ben’s errand');
  const idOf = async (title: string) => (await ann.myGigs()).find((gig) => gig.title === title)!.id as string;
  const [annsGig, bensGig] = [await idOf('Ann’s errand'), await idOf('Ben’s errand')];

  await visit(ben, 'Ben’s errand', 'Posted');
  await ben.tap('Cancel gig');
  await ben.answer('Cancel this gig?', 'Cancel gig');
  await ben.answer('Cancellation requested');
  for (let i = 0; i < 100 && newsTo(ann.device.pushToken!).length < 2; i++) await ann.rest();
  expect(newsTo(ann.device.pushToken!)).toEqual([
    'Ben accepted "Ann’s errand".',
    expect.stringMatching(/^The requester wants to cancel "Ben’s errand"/),
  ]);
  expect(newsTo(ben.device.pushToken!)).toEqual(['Ann accepted "Ben’s errand".']);

  await visit(ann, 'Ann’s errand', 'Posted');
  await ann.tap('Chat with Ben');
  await ann.type('Type a message', 'For your errand at mine');
  ann.device.tapNotification(bensGig);
  await ann.sees('Cancellation requested');
  await ann.sees('Ben’s errand');
  expect(ann.reads('Ann’s errand')).toBe(false);
  expect(actions(ann)).toEqual(['Agree to cancel', 'Chat with Ben', 'Decline']);
  await ann.tap('Chat with Ben');
  await ann.type('Type a message', 'Why cancel yours?');
  expect(ann.reads('For your errand at mine')).toBe(false);
  ann.device.tapNotification(annsGig);
  await ann.sees('Ann’s errand');
  await ann.doesNotSee('Cancellation requested');
  expect(actions(ann)).toEqual(['Cancel gig', 'Chat with Ben', "Confirm it's done"]);
  await ann.tap('Chat with Ben');
  await ann.sees('For your errand at mine');
  expect(ann.reads('Why cancel yours?')).toBe(false);
  await ann.goBack();

  // Back leads to the list it all started from, on the same side of it
  await ann.goBack();
  await ann.sees('Posted (1)');
  await ann.sees('Ben is your helper');

  ann.device.tapNotification(bensGig);
  await ann.tap('Decline');
  await ann.answer('Decline cancellation?', 'Decline');
  await ann.sees('Cancellation declined');
  expect((await ben.answer('Gig updated')).message).toMatch(/declined to cancel "Ben’s errand"/);
  // His other gig with her has nothing of that
  await visit(ben, 'Ann’s errand', 'Helping');
  expect(ben.reads('Cancellation declined')).toBe(false);
  expect(actions(ben)).toEqual(['Cancel gig', 'Chat with Ann', 'Mark as done']);
  ben.device.tapNotification(bensGig);
  await ben.sees('Cancellation declined');
  expect(actions(ben)).toEqual(['Chat with Ann', "Confirm it's done"]);
});

test('seven gigs at every stage between the two: each page, list and wallet keeps its own', async () => {
  const [ann, ben] = await pair();
  const mow = await paidGig(ann, 'Mow the lawn', 30);
  await ben.call('post', `/orders/${mow}/accept`);
  await finishedGig(ann, ben, 'Bins out', 20);
  await paidGig(ann, 'Nobody yet', 12);
  await ann.call('post', '/orders', { title: 'Not paid for', rewardAmount: 15, ...ann.device.location });
  const shelf = await paidGig(ben, 'Put up a shelf', 40);
  await ann.call('post', `/orders/${shelf}/accept`);
  await ann.call('post', `/orders/${shelf}/mark-done`);
  await finishedGig(ben, ann, 'Feed the fish', 10);
  const paint = await paidGig(ben, 'Paint the door', 25);
  await ann.call('post', `/orders/${paint}/accept`);
  await ben.call('post', `/orders/${paint}/cancel`);
  await ann.call('post', `/orders/${paint}/cancel-request/approve`);

  await tabCounts(ann, 4, 3);
  await tabCounts(ben, 3, 2);

  const pages: Array<[Phone, string, 'Posted' | 'Helping', string[], string[]]> = [
    [ann, 'Mow the lawn', 'Posted', ['Cancel gig', 'Chat with Ben', "Confirm it's done"], []],
    [ben, 'Mow the lawn', 'Helping', ['Cancel gig', 'Chat with Ann', 'Mark as done'], []],
    [ann, 'Put up a shelf', 'Helping', ['Cancel gig', 'Chat with Ben'], ['Waiting for confirmation']],
    [ben, 'Put up a shelf', 'Posted', ['Chat with Ann', "Confirm it's done", 'Report a problem'], ['Is the work done?']],
    [ann, 'Nobody yet', 'Posted', ['Cancel gig', 'Edit gig'], []],
    [ann, 'Not paid for', 'Posted', ['Cancel gig', 'Edit gig', 'Pay $15.00 to publish'], []],
    [ann, 'Feed the fish', 'Helping', ['Chat with Ben'], []],
    [ben, 'Bins out', 'Helping', ['Chat with Ann'], []],
    [ann, 'Paint the door', 'Helping', [], []],
    [ben, 'Paint the door', 'Posted', [], []],
  ];
  // There and back again, so a page seen before can't pass itself off as the next
  for (const [phone, title, tab, offered, told] of [...pages, ...[...pages].reverse()]) {
    await visit(phone, title, tab);
    expect({ title, who: phone.owner, offered: actions(phone), told: notices(phone) }).toEqual({
      title,
      who: phone.owner,
      offered: [...offered].sort(),
      told,
    });
  }

  await wallet(ann, [
    'Paid: Mow the lawn | −$30.00',
    'Paid: Bins out | −$20.00',
    'Paid: Nobody yet | −$12.00',
    'Earned: Feed the fish | +$8.50',
  ]);
  await wallet(ben, [
    'Paid: Put up a shelf | −$40.00',
    'Paid: Feed the fish | −$10.00',
    'Paid: Paint the door | −$25.00',
    'Refunded: Paint the door | +$25.00',
    'Earned: Bins out | +$17.00',
  ]);
  // A row leads to its own gig
  await ben.tap('Earned: Bins out');
  await ben.sees('Bins out');
  expect(actions(ben)).toEqual(['Chat with Ann']);
  await ben.goBack();
  await ben.tap('Paid: Feed the fish');
  await ben.sees('Feed the fish');
  await ben.sees('Completed');
});

test('two weeks on, a deadline runs out each way at once: one pays, one refunds, neither crosses over', async () => {
  const [ann, ben] = await pair();
  const windows = await paidGig(ann, 'Clean the windows', 20);
  await ben.call('post', `/orders/${windows}/accept`);
  await ben.call('post', `/orders/${windows}/mark-done`);
  const parcel = await paidGig(ben, 'Collect a parcel', 30);
  await ann.call('post', `/orders/${parcel}/accept`);
  await ben.call('post', `/orders/${parcel}/cancel`);
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);
  for (const id of [windows, parcel]) {
    happenedAt(id, 'createdAt', daysAgo(14));
    happenedAt(id, 'acceptedAt', daysAgo(13));
  }

  await visit(ann, 'Clean the windows', 'Posted');
  await ann.sees('Is the work done?');
  await visit(ben, 'Collect a parcel', 'Posted');
  await ben.sees('Cancellation requested');
  happenedAt(windows, 'doneAt', daysAgo(3.1));
  happenedAt(parcel, 'cancelRequestedAt', daysAgo(2.1));

  expect((await ann.answer('Gig updated')).message).toMatch(/"Clean the windows" was completed automatically/);
  expect((await ben.answer('Gig updated')).message).toMatch(/"Collect a parcel" has been cancelled/);
  await ann.sees('Completed');
  await ben.sees('Cancelled');
  // Neither is looking at the other gig, so neither hears of it on this page
  expect(ann.device.dialogs).toEqual([]);
  expect(ben.device.dialogs).toEqual([]);
  expect(notices(ann)).toEqual([]);
  expect(notices(ben)).toEqual([]);

  await visit(ann, 'Collect a parcel', 'Helping');
  await ann.sees('Cancelled');
  expect(actions(ann)).toEqual([]);
  await visit(ben, 'Clean the windows', 'Helping');
  await ben.sees('Completed');
  expect(actions(ben)).toEqual(['Chat with Ann']);
  await wallet(ann, ['Paid: Clean the windows | −$20.00']);
  await wallet(ben, [
    'Paid: Collect a parcel | −$30.00',
    'Refunded: Collect a parcel | +$30.00',
    'Earned: Clean the windows | +$17.00',
  ]);
});

test('a requester who only later sets up payouts to help: nothing of their own gigs is disturbed', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ben, 'Ben needs a hand', '30');
  await postGig(ann, 'Ann needs a hand');
  await openNearbyGig(ann, 'Ben needs a hand');
  await accept(ann);

  await openNearbyGig(ben, 'Ann needs a hand');
  const tryToAccept = async () => {
    await ben.tap('Accept for $20');
    await ben.answer('Accept this gig?', 'Accept');
    await ben.answer('Set up payouts first', 'Not now');
    await ben.sees('Open');
    expect(ben.hasButton('Mark as done')).toBe(false);
  };
  await tryToAccept();
  await tabCounts(ben, 1, 0);
  await wallet(ben, ['Paid: Ben needs a hand | −$30.00']);
  await ben.sees('Not set up yet');
  await ben.tap('Set up payouts');
  for (let i = 0; i < 100 && !ben.device.openedLinks.length; i++) await ben.rest();
  await ben.leaveAndReturn();
  await ben.sees('Setup not finished');
  await openNearbyGig(ben, 'Ann needs a hand');
  await tryToAccept();

  // Days later, with Ann's work on his gig done in the meantime
  await visit(ann, 'Ben needs a hand', 'Helping');
  await ann.tap('Mark as done');
  await ann.answer('Work finished?', 'Mark as done');
  await ann.sees('Waiting for confirmation');
  await visit(ben, 'Ben needs a hand', 'Posted');
  await ben.tap("Confirm it's done");
  await ben.answer('Is the work done?', 'Complete');
  await ben.answer('Gig completed');

  await ben.goHome();
  await ben.tap('Wallet');
  ben.device.openedLinks.length = 0;
  await ben.tap('Set up payouts');
  await finishPayoutSetup(ben);
  await ben.leaveAndReturn();
  await ben.sees('Ready to receive payments');
  await openNearbyGig(ben, 'Ann needs a hand');
  await accept(ben);
  expect(actions(ben)).toEqual(['Cancel gig', 'Chat with Ann', 'Mark as done']);
  await tabCounts(ben, 1, 1);
  await wallet(ben, ['Paid: Ben needs a hand | −$30.00']);
  await wallet(ann, ['Paid: Ann needs a hand | −$20.00', 'Earned: Ben needs a hand | +$25.50']);
});

test('blocked while each is working for the other: both gigs finish and are paid, and no words pass', async () => {
  const [ann, ben] = await pair();
  await swap(ann, ben, 'Hang Ann’s mirror', 'Mend Ben’s gate');
  await visit(ann, 'Hang Ann’s mirror', 'Posted');
  await ann.tap('Report or block');
  await ann.answer('Options', 'Block user');
  await ann.answer('Block Ben?', 'Block');
  await ann.answer('Blocked');

  for (const [phone, title, tab] of [
    [ben, 'Hang Ann’s mirror', 'Helping'],
    [ben, 'Mend Ben’s gate', 'Posted'],
    [ann, 'Mend Ben’s gate', 'Helping'],
  ] as const) {
    await visit(phone, title, tab);
    await phone.tap(/^Chat with/);
    await chat(phone, `About ${title}`);
    expect((await phone.answer('Message not sent')).message).toBe('You cannot message this user');
  }
  await tabCounts(ann, 1, 1);
  await tabCounts(ben, 1, 1);

  for (const [helper, requester, title] of [
    [ben, ann, 'Hang Ann’s mirror'],
    [ann, ben, 'Mend Ben’s gate'],
  ] as const) {
    await visit(helper, title, 'Helping');
    await helper.tap('Mark as done');
    await helper.answer('Work finished?', 'Mark as done');
    await helper.sees('Waiting for confirmation');
    await visit(requester, title, 'Posted');
    await requester.tap("Confirm it's done");
    await requester.answer('Is the work done?', 'Complete');
    await requester.answer('Gig completed');
  }
  await wallet(ann, ['Paid: Hang Ann’s mirror | −$20.00', 'Earned: Mend Ben’s gate | +$25.50']);
  await wallet(ben, ['Paid: Mend Ben’s gate | −$30.00', 'Earned: Hang Ann’s mirror | +$17.00']);
});

test('deleting the account while both a requester and a helper: refused until both are done, then the other keeps the record', async () => {
  const [ann, ben] = await pair();
  await swap(ann, ben, 'Ann’s shopping', 'Ben’s laundry');
  const askToDelete = async () => {
    await ben.goHome();
    await ben.tap('Profile');
    await ben.tap('Delete account');
    await ben.answer('Delete account?', 'Delete');
  };
  await askToDelete();
  expect((await ben.answer('Could not delete account')).message).toMatch(/^You have 2 open gig/);

  await visit(ann, 'Ben’s laundry', 'Helping');
  await ann.tap('Mark as done');
  await ann.answer('Work finished?', 'Mark as done');
  await ann.sees('Waiting for confirmation');
  await visit(ben, 'Ben’s laundry', 'Posted');
  await ben.tap("Confirm it's done");
  await ben.answer('Is the work done?', 'Complete');
  await ben.answer('Gig completed');
  await askToDelete();
  expect((await ben.answer('Could not delete account')).message).toMatch(/^You have 1 open gig/);
  await visit(ben, 'Ann’s shopping', 'Helping');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  await visit(ann, 'Ann’s shopping', 'Posted');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await askToDelete();
  await ben.answer('Account deleted');

  await tabCounts(ann, 1, 1);
  await ann.sees('Deleted user is your helper');
  expect(ann.reads(/\bBen is your helper/)).toBe(false);
  await ann.tap(/^Helping \(/);
  await ann.sees(/^For Deleted user, posted /);
  await ann.tap('Ben’s laundry');
  await ann.tap('Chat with Deleted user');
  await chat(ann, 'Your socks are folded');
  expect((await ann.answer('Message not sent')).message).toMatch(/deleted their account/);
  await wallet(ann, ['Paid: Ann’s shopping | −$20.00', 'Earned: Ben’s laundry | +$25.50']);
});

test('a helper who agreed to cancel is not told on the cancelled gig that they receive money', async () => {
  const [ann, ben] = await pair();
  await swap(ann, ben, 'Ann’s flowers', 'Ben’s keys');
  await visit(ben, 'Ann’s flowers', 'Helping');
  await ben.sees("The helper receives $17.00 after PinGig's 15% fee.");
  await visit(ann, 'Ann’s flowers', 'Posted');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ben.answer('Gig updated');
  await ben.tap('Agree to cancel');
  expect((await ben.answer('Agree to cancel?', 'Agree')).message).toMatch(/you will not be paid/);
  await ben.sees('Cancelled');
  expect(ben.lines().filter((line) => line.startsWith('The helper receives'))).toEqual([]);
});

test('a cancelled gig is not listed as having a helper', async () => {
  const [ann, ben] = await pair();
  await swap(ann, ben, 'Ann’s curtains', 'Ben’s boxes');
  await visit(ann, 'Ann’s curtains', 'Posted');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await visit(ben, 'Ann’s curtains', 'Helping');
  await ben.tap('Agree to cancel');
  await ben.answer('Agree to cancel?', 'Agree');
  await ben.sees('Cancelled');
  await tabCounts(ann, 1, 1);
  await ann.sees('Cancelled');
  expect(ann.reads('Ben is your helper')).toBe(false);
});

test('from the map and the list, neither is ever offered their own gig, or one they already took', async () => {
  const [ann, ben] = await pair();
  await postGig(ann, 'Ann’s piano');
  await postGig(ben, 'Ben’s ladder', '30');
  for (const [phone, theirs, own, reward] of [
    [ann, 'Ben’s ladder', 'Ann’s piano', 30],
    [ben, 'Ann’s piano', 'Ben’s ladder', 20],
  ] as const) {
    await phone.goHome();
    await phone.tap('Map');
    await phone.sees(/^\d gigs? within/);
    await phone.tap(PIN);
    await phone.sees(theirs);
    expect(phone.reads(own)).toBe(false);
    await phone.tap(theirs);
    await phone.sees('Requester');
    expect(actions(phone)).toEqual([`Accept for $${reward}`]);
    await accept(phone);
    await phone.goBack();
    await phone.sees(/^0 gigs within/);
    await phone.doesNotSee(theirs);
    await phone.tap('Nearby');
    await phone.pullToRefresh();
    await phone.sees(/^No gigs within/);
    await tabCounts(phone, 1, 1);
    await phone.sees(own);
    expect(phone.reads(theirs)).toBe(false);
    await phone.tap(/^Helping \(/);
    await phone.sees(theirs);
    expect(phone.reads(own)).toBe(false);
  }
});
