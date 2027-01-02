/** Two people with their apps open while a deadline passes: late taps, lost signal, several gigs at once. */
import fs from 'fs';
import { database, mailsTo, Network, phoneFor, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  logIn,
  newcomer,
  openMyGig,
  openNearbyGig,
  postGig,
  somewhere,
} from './support/people';
import { happenedAt } from './support/time';

const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms);

const newToken = () => `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
/** Without the last line, which may be half written. */
const backendLog = () => fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8').split('\n').slice(0, -1);

/** Gig news the server has pushed to this device. */
const newsTo = (phone: Phone): string[] =>
  backendLog()
    .filter((line) => line.startsWith('FLOW push '))
    .map((line) => JSON.parse(line.slice('FLOW push '.length)))
    .filter((push) => push.to === phone.device.pushToken && push.data.type === 'ORDER_UPDATE')
    .map((push) => push.body);

/** Exactly these notifications, in any order, and no more after a few more sweeps. */
async function told(expected: Array<[Phone, string[]]>) {
  const all = () => expected.every(([phone, news]) => newsTo(phone).length >= news.length);
  for (let i = 0; i < 100 && !all(); i++) await expected[0][0].rest();
  await new Promise((resolve) => setTimeout(resolve, 2500));
  for (const [phone, news] of expected) {
    expect({ who: phone.owner, news: newsTo(phone).sort() }).toEqual({ who: phone.owner, news: [...news].sort() });
  }
}

const accepted = (gig: string) => `Ben accepted "${gig}".`;
const wantsToCancel = (gig: string) =>
  `The requester wants to cancel "${gig}". If you don't respond within 48 hours, it will be cancelled and refunded.`;
const refunded = (gig: string) => `"${gig}" has been cancelled and the reward refunded`;
const autoPaid = (gig: string) => `"${gig}" was completed automatically and the helper was paid`;
const youWerePaid = (gig: string) => `"${gig}" was completed automatically and you were paid`;
const confirmed = (gig: string) => `"${gig}" was confirmed and you were paid.`;
const finished = (gig: string) =>
  `Your helper finished "${gig}". Confirm it or report a problem within 72 hours, or the helper is paid automatically.`;

const ACTIONS =
  /^(Confirm it's done|Report a problem|Mark as done|Cancel gig|Agree to cancel|Decline|Chat with .*|Accept for .*)$/;
const actions = (phone: Phone) => phone.buttons().filter((label) => ACTIONS.test(label)).sort();
/** The buttons for this gig, once the page has caught up. */
async function offers(phone: Phone, expected: string[]) {
  await phone.until(() => `${actions(phone)}` === `${expected}`, `to offer only ${expected}`);
}
const NOTICES =
  /^(Is the work done\?|Waiting for confirmation|Cancellation requested|Cancellation declined|Problem reported)$/;
const notices = (phone: Phone) => phone.lines().filter((line) => NOTICES.test(line));

/** The page of an ended gig: its status, nothing waiting, and only the chat where there is one. */
async function shows(phone: Phone, status: 'Completed' | 'Cancelled') {
  await phone.sees(status);
  await phone.doesNotSee('In progress');
  const other = phone.owner === 'Ann' ? 'Ben' : 'Ann';
  expect({ who: phone.owner, told: notices(phone), offered: actions(phone) }).toEqual({
    who: phone.owner,
    told: [],
    offered: status === 'Completed' ? [`Chat with ${other}`] : [],
  });
}

/** Where the money for this gig is, by the database and the backend's own log. */
function moneyOf(id: string) {
  const [row] = database(
    'SELECT status, "paymentStatus" AS paid, "stripeRefundId" AS refund, "stripeTransferId" AS transfer FROM orders WHERE id = $1',
    [id],
  );
  const payouts = backendLog().filter((line) => line.includes(`Stripe payout for order ${id}:`));
  return { status: row.status, paid: row.paid, refunded: !!row.refund, transferred: !!row.transfer, payouts: payouts.length };
}
const TO_HELPER = { status: 'COMPLETED', paid: 'PAID_OUT', refunded: false, transferred: true, payouts: 1 };
const TO_REQUESTER = { status: 'CANCELLED', paid: 'REFUNDED', refunded: true, transferred: false, payouts: 0 };
const STILL_HELD = { status: 'ACCEPTED', paid: 'PAID', refunded: false, transferred: false, payouts: 0 };

/** Every row of the wallet as "what | how much". */
async function wallet(phone: Phone, expected: string[]) {
  await phone.goHome();
  await phone.tap('Wallet');
  if (!expected.length) return phone.sees('No payments yet');
  for (const row of expected) await phone.sees(row.split(' | ')[0]);
  expect(walletRows(phone)).toEqual([...expected].sort());
}

function walletRows(phone: Phone) {
  const lines = phone.lines();
  return lines
    .flatMap((line, i) =>
      /^(Paid|Earned|Refunded)[^:]*:/.test(line) ? [`${line} | ${lines.slice(i).find((l) => /^[−+]\$/.test(l))}`] : [],
    )
    .sort();
}

/** A device that can get notifications, with a new account or signed in to someone's. */
async function device(name: string, spot = somewhere(), network?: Network, email?: string) {
  const phone = phoneFor(name, network);
  phone.device.pushToken = newToken();
  if (!email) return newcomer(phone, spot);
  phone.device.location = { ...spot };
  await phone.openApp();
  await logIn(phone, email);
  await phone.sees('Gigs near you');
  return phone;
}

async function pair({ annsNetwork, bensNetwork }: { annsNetwork?: Network; bensNetwork?: Network } = {}) {
  const spot = somewhere();
  const annsEmail = emailFor('Ann');
  const ann = phoneFor('Ann', annsNetwork);
  ann.device.pushToken = newToken();
  await newcomer(ann, spot, annsEmail);
  const ben = await device('Ben', spot, bensNetwork);
  return { ann, ben, spot, annsEmail };
}

/** The other person's news, whether or not they have a question open. */
const hear = (phone: Phone, open?: [string, string]) =>
  open ? phone.answerWithNews('Gig updated', ...open) : phone.answer('Gig updated');

/** A paid gig accepted by the helper; both are left on its page. */
async function underway(ann: Phone, ben: Phone, title: string) {
  await ann.goHome();
  await ben.goHome();
  await postGig(ann, title);
  const id = (await ann.myGigs()).find((gig) => gig.title === title)!.id as string;
  await openNearbyGig(ben, title);
  await openMyGig(ann, title);
  await accept(ben);
  await ann.answer('Gig updated');
  await ann.sees('Chat with Ben');
  return id;
}

async function markDone(ann: Phone, ben: Phone, annsQuestion?: [string, string]) {
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  await hear(ann, annsQuestion);
  await ann.sees('Is the work done?');
}

async function askToCancel(ann: Phone, ben: Phone, bensQuestion?: [string, string]) {
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await hear(ben, bensQuestion);
  await ben.sees('Cancellation requested');
}

test('48 hours pass with the helper’s "Agree" question open and the requester also on a tablet', async () => {
  const { ann, ben, spot, annsEmail } = await pair();
  const id = await underway(ann, ben, 'Wash the car');
  await askToCancel(ann, ben);
  const tablet = await device('Ann', spot, undefined, annsEmail);
  await openMyGig(tablet, 'Wash the car');
  await tablet.sees('Cancellation requested');
  await ben.tap('Agree to cancel');

  happenedAt(id, 'cancelRequestedAt', ago(48 * HOUR + 1000));
  for (const phone of [ann, tablet]) {
    expect((await phone.answer('Gig updated')).message).toBe(refunded('Wash the car'));
  }
  expect((await ben.answerWithNews('Gig updated', 'Agree to cancel?', 'Agree')).message).toBe(refunded('Wash the car'));
  await ben.answer('Could not cancel this gig');
  for (const phone of [ann, tablet, ben]) await shows(phone, 'Cancelled');

  expect(moneyOf(id)).toEqual(TO_REQUESTER);
  // The tablet was the last to sign in, so it gets Ann's notifications now
  await told([
    [ann, [accepted('Wash the car')]],
    [tablet, [refunded('Wash the car')]],
    [ben, [wantsToCancel('Wash the car'), refunded('Wash the car')]],
  ]);
  for (const phone of [ann, tablet]) await wallet(phone, ['Paid: Wash the car | −$20.00', 'Refunded: Wash the car | +$20.00']);
  await wallet(ben, []);
});

test('72 hours pass with "Confirm" open on one phone and "Drop out" on the other', async () => {
  const { ann, ben } = await pair();
  const id = await underway(ann, ben, 'Rake the leaves');
  await markDone(ann, ben);
  await ann.tap("Confirm it's done");
  await ben.tap('Cancel gig');

  happenedAt(id, 'doneAt', ago(72 * HOUR + 1000));
  expect((await ann.answerWithNews('Gig updated', 'Is the work done?', 'Complete')).message).toBe(autoPaid('Rake the leaves'));
  expect((await ann.answer('Could not complete this gig')).message).toBe('This gig is already completed.');
  expect((await ben.answerWithNews('Gig updated', 'Drop out of this gig?', 'Drop out')).message).toBe(youWerePaid('Rake the leaves'));
  expect((await ben.answer('Could not cancel this gig')).message).toBe('Cannot cancel a completed gig');
  await shows(ann, 'Completed');
  await shows(ben, 'Completed');

  expect(moneyOf(id)).toEqual(TO_HELPER);
  await told([
    [ann, [accepted('Rake the leaves'), finished('Rake the leaves'), autoPaid('Rake the leaves')]],
    [ben, [youWerePaid('Rake the leaves')]],
  ]);
  await wallet(ann, ['Paid: Rake the leaves | −$20.00']);
  await wallet(ben, ['Earned: Rake the leaves | +$17.00']);
});

test('asking to cancel and marking it done cross each other, both ways round', async () => {
  const { ann, ben, annsEmail } = await pair();
  // Done first: the requester's question was already open
  const first = await underway(ann, ben, 'Hang a picture');
  await ann.tap('Cancel gig');
  await markDone(ann, ben, ['Cancel this gig?', 'Cancel gig']);
  expect((await ann.answer('Could not cancel this gig')).message).toBe(
    'Your helper says the work is done. Confirm it or report a problem instead.',
  );
  await offers(ann, ['Chat with Ben', "Confirm it's done", 'Report a problem']);
  await offers(ben, ['Cancel gig', 'Chat with Ann']);
  expect(moneyOf(first)).toEqual(STILL_HELD);

  // Cancel first: the helper's question was already open
  const second = await underway(ann, ben, 'Move a sofa');
  await ben.tap('Mark as done');
  await askToCancel(ann, ben, ['Work finished?', 'Mark as done']);
  expect((await ben.answer('Could not mark this gig as done')).message).toBe('Answer the cancellation request first');
  await ben.sees('Agree to cancel');
  await offers(ben, ['Agree to cancel', 'Chat with Ann', 'Decline']);
  expect(notices(ben)).toEqual(['Cancellation requested']);
  await ben.tap('Agree to cancel');
  await ben.answer('Agree to cancel?', 'Agree');
  await ann.answer('Gig updated');
  await shows(ann, 'Cancelled');
  await shows(ben, 'Cancelled');

  // The first one's 72 hours still run out, and only pay for that one
  happenedAt(first, 'doneAt', ago(72 * HOUR + 1000));
  await told([
    [ann, [accepted('Hang a picture'), finished('Hang a picture'), accepted('Move a sofa'), refunded('Move a sofa'), autoPaid('Hang a picture')]],
    [ben, [wantsToCancel('Move a sofa'), youWerePaid('Hang a picture')]],
  ]);
  expect(moneyOf(first)).toEqual(TO_HELPER);
  expect(moneyOf(second)).toEqual(TO_REQUESTER);
  // Neither page is about the first gig any more
  expect(ann.device.dialogs).toEqual([]);
  expect(ben.device.dialogs).toEqual([]);
  expect(mailsTo(annsEmail)).toBe(3); // "finished", the refund Ben agreed to, and what silence then did with the money
  await wallet(ann, ['Paid: Hang a picture | −$20.00', 'Paid: Move a sofa | −$20.00', 'Refunded: Move a sofa | +$20.00']);
  await wallet(ben, ['Earned: Hang a picture | +$17.00']);
});

test('declined, asked again from a tablet that missed it all, then finished after the 48 hours', async () => {
  const network = await Network.start();
  try {
    const { ann, ben, spot, annsEmail } = await pair();
    const id = await underway(ann, ben, 'Prune the roses');
    const tablet = await device('Ann', spot, network, annsEmail);
    await openMyGig(tablet, 'Prune the roses');
    await tablet.tap('Cancel gig');
    network.cut();

    await askToCancel(ann, ben);
    await ben.tap('Decline');
    await ben.answer('Decline cancellation?', 'Decline');
    await ann.answer('Gig updated');
    await ann.sees('Cancellation declined');
    happenedAt(id, 'cancelRequestedAt', ago(72 * HOUR));

    network.restore();
    await tablet.sees('Cancellation declined');
    await tablet.answer('Cancel this gig?', 'Cancel gig');
    expect((await tablet.answer('Could not cancel this gig')).message).toBe(
      'Your helper declined this cancellation. Contact team@pin-gig.com and we will settle it.',
    );
    // The tablet is still looking up what became of the gig
    for (let i = 0; i < 50 && actions(tablet).length < 2; i++) await tablet.rest();
    for (const phone of [ann, tablet]) {
      await offers(phone, ['Chat with Ben', "Confirm it's done"]);
      expect(notices(phone)).toEqual(['Cancellation declined']);
    }
    await offers(ben, ['Cancel gig', 'Chat with Ann']);
    expect(moneyOf(id)).toEqual(STILL_HELD);

    // They sort it out, the work gets done and Ann pays after all
    await ann.tap('Chat with Ben');
    await ben.tap('Chat with Ann');
    await chat(ben, 'It is all pruned now');
    await ann.sees('It is all pruned now');
    await ann.goBack();
    await ben.goBack();
    await ann.tap("Confirm it's done");
    await ann.answer('Is the work done?', 'Complete');
    await ann.answer('Gig completed');
    expect((await ben.answer('Gig updated')).message).toBe(confirmed('Prune the roses'));
    // Ann's own tap isn't announced to her tablet, whose old button finds out
    await tablet.tap("Confirm it's done");
    await tablet.answer('Is the work done?', 'Complete');
    expect((await tablet.answer('Could not complete this gig')).message).toBe('This gig is already completed.');
    await shows(tablet, 'Completed');
    await shows(ann, 'Completed');
    await shows(ben, 'Completed');

    expect(moneyOf(id)).toEqual(TO_HELPER);
    await told([[ben, [wantsToCancel('Prune the roses'), confirmed('Prune the roses')]]]);
    await wallet(ann, ['Paid: Prune the roses | −$20.00']);
    await wallet(tablet, ['Paid: Prune the roses | −$20.00']);
    await wallet(ben, ['Earned: Prune the roses | +$17.00']);
  } finally {
    network.stop();
  }
});

test('a problem reported in the last minute holds the money past 72 hours, until they agree', async () => {
  const { ann, ben } = await pair();
  const id = await underway(ann, ben, 'Fix the tap');
  await markDone(ann, ben);
  happenedAt(id, 'doneAt', ago(72 * HOUR - 60_000));
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ann.sees('Problem reported');
  await ben.answer('Gig updated');
  await ben.sees('Problem reported');
  happenedAt(id, 'doneAt', ago(80 * HOUR));

  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ben, 'I tightened it just now');
  await ann.sees('I tightened it just now');
  await chat(ann, 'Great, I will confirm');
  await ben.sees('Great, I will confirm');
  await ann.goBack();
  await ben.goBack();
  await told([
    [ann, [accepted('Fix the tap'), finished('Fix the tap')]],
    [ben, [expect.stringContaining('reported a problem with "Fix the tap"')]],
  ]);
  expect(moneyOf(id)).toEqual(STILL_HELD);
  await offers(ann, ['Chat with Ben', "Confirm it's done"]);
  await offers(ben, ['Cancel gig', 'Chat with Ann']);
  expect(notices(ann)).toEqual(['Problem reported']);
  expect(notices(ben)).toEqual(['Problem reported']);

  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  expect((await ben.answer('Gig updated')).message).toBe(confirmed('Fix the tap'));
  await shows(ann, 'Completed');
  await shows(ben, 'Completed');
  expect(moneyOf(id)).toEqual(TO_HELPER);
  await wallet(ben, ['Earned: Fix the tap | +$17.00']);
});

test('"Drop out" is open when the requester asks to cancel: refunded once, not reopened', async () => {
  const { ann, ben } = await pair();
  const id = await underway(ann, ben, 'Fetch a parcel');
  await ben.tap('Cancel gig');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ben.answerWithNews('Gig updated', 'Drop out of this gig?', 'Drop out');
  expect((await ben.answer('Could not cancel this gig')).message).toMatch(/requester has just asked to cancel/);
  await ben.tap('Agree to cancel');
  await ben.answer('Agree to cancel?', 'Agree');
  expect((await ann.answer('Gig updated')).message).toBe(refunded('Fetch a parcel'));
  await shows(ann, 'Cancelled');
  await shows(ben, 'Cancelled');

  happenedAt(id, 'cancelRequestedAt', ago(48 * HOUR + 1000));
  await told([
    [ann, [accepted('Fetch a parcel'), refunded('Fetch a parcel')]],
    [ben, [wantsToCancel('Fetch a parcel')]],
  ]);
  expect(moneyOf(id)).toEqual(TO_REQUESTER);
  await wallet(ann, ['Paid: Fetch a parcel | −$20.00', 'Refunded: Fetch a parcel | +$20.00']);
  await wallet(ben, []);
});

test('the helper drops out after "Mark as done", just as the requester confirms', async () => {
  const { ann, ben } = await pair();
  const id = await underway(ann, ben, 'Clear the gutter');
  await markDone(ann, ben);
  await ann.tap("Confirm it's done");
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  await ann.answerWithNews('Gig updated', 'Is the work done?', 'Complete');
  expect((await ann.answer('Could not complete this gig')).message).toBe('Nobody has accepted this gig yet.');
  await ann.sees('Open');
  await ann.doesNotSee('Is the work done?');
  await offers(ann, ['Cancel gig']);

  // The old 72 hours mean nothing for an open gig, or for whoever takes it next
  await ben.goHome();
  await openNearbyGig(ben, 'Clear the gutter');
  await accept(ben);
  await ann.answer('Gig updated');
  await ann.sees('In progress');
  expect(notices(ann)).toEqual([]);
  await offers(ben, ['Cancel gig', 'Chat with Ann', 'Mark as done']);
  expect(database('SELECT "doneAt" FROM orders WHERE id = $1', [id])).toEqual([{ doneAt: null }]);
  expect(moneyOf(id)).toEqual(STILL_HELD);
});

test('phones without signal across both deadlines come back to the truth', async () => {
  const [annsNetwork, bensNetwork] = [await Network.start(), await Network.start()];
  try {
    const { ann, ben } = await pair({ annsNetwork, bensNetwork });
    // The helper is in the chat of a gig that is cancelled while they are gone
    const dog = await underway(ann, ben, 'Walk the dog');
    await askToCancel(ann, ben);
    await ben.tap('Chat with Ann');
    // Open before the signal goes, or it opens later as the chat of a cancelled gig
    await ben.type('Type a message', 'Still');
    bensNetwork.cut();
    await ben.goTo('background');
    happenedAt(dog, 'cancelRequestedAt', ago(48 * HOUR + 1000));
    await ann.answer('Gig updated');
    await shows(ann, 'Cancelled');
    bensNetwork.restore();
    await ben.goTo('active');
    await ben.sees('This gig was cancelled, so nobody can write here anymore.');
    expect(ben.hasButton('send')).toBe(false);
    await ben.goBack();
    await shows(ben, 'Cancelled');

    // The requester is gone with "Report a problem?" open
    await ben.isLive();
    const bike = await underway(ann, ben, 'Oil the bike');
    await markDone(ann, ben);
    await ann.tap('Report a problem');
    annsNetwork.cut();
    await ann.goTo('background');
    happenedAt(bike, 'doneAt', ago(72 * HOUR + 1000));
    expect((await ben.answer('Gig updated')).message).toBe(youWerePaid('Oil the bike'));
    await shows(ben, 'Completed');
    annsNetwork.restore();
    await ann.goTo('active');
    await ann.sees('Completed');
    await ann.answer('Report a problem?', 'Report problem');
    await ann.answer('Could not report the problem');
    await shows(ann, 'Completed');

    expect(moneyOf(dog)).toEqual(TO_REQUESTER);
    expect(moneyOf(bike)).toEqual(TO_HELPER);
    await told([
      [ann, [accepted('Walk the dog'), refunded('Walk the dog'), accepted('Oil the bike'), finished('Oil the bike'), autoPaid('Oil the bike')]],
      [ben, [wantsToCancel('Walk the dog'), refunded('Walk the dog'), youWerePaid('Oil the bike')]],
    ]);
    await wallet(ann, ['Paid: Walk the dog | −$20.00', 'Refunded: Walk the dog | +$20.00', 'Paid: Oil the bike | −$20.00']);
    await wallet(ben, ['Earned: Oil the bike | +$17.00']);
  } finally {
    annsNetwork.stop();
    bensNetwork.stop();
  }
});

test('two deadlines pass while one looks at the wallet and the other at their gigs', async () => {
  const { ann, ben } = await pair();
  const paid = await underway(ann, ben, 'Water the plants');
  await markDone(ann, ben);
  const back = await underway(ann, ben, 'Feed the cat');
  await askToCancel(ann, ben);
  const open = await underway(ann, ben, 'Sort the bins');
  await ann.goHome();
  await ann.tap('Wallet');
  await ann.sees('Paid: Sort the bins');
  await ben.goHome();
  await ben.tap('My gigs');
  await ben.tap(/^Helping \(/);
  await ben.sees('Helping (3)');
  const before = ben.lines();

  happenedAt(paid, 'doneAt', ago(72 * HOUR + 1000));
  happenedAt(back, 'cancelRequestedAt', ago(48 * HOUR + 1000));
  // Neither screen is pulled or reopened
  await ann.sees('Refunded: Feed the cat');
  await ben.sees('Completed');
  await ben.sees('Cancelled');
  await ben.sees('Helping (3)');
  expect(before).not.toContain('Completed');
  expect(ann.device.dialogs).toEqual([]);
  expect(ben.device.dialogs).toEqual([]);
  expect(walletRows(ann)).toEqual(
    [
      'Paid: Water the plants | −$20.00',
      'Paid: Feed the cat | −$20.00',
      'Refunded: Feed the cat | +$20.00',
      'Paid: Sort the bins | −$20.00',
    ].sort(),
  );
  await wallet(ben, ['Earned: Water the plants | +$17.00']);

  expect(moneyOf(paid)).toEqual(TO_HELPER);
  expect(moneyOf(back)).toEqual(TO_REQUESTER);
  expect(moneyOf(open)).toEqual(STILL_HELD);
  await told([
    [ann, [accepted('Water the plants'), finished('Water the plants'), accepted('Feed the cat'), accepted('Sort the bins'), autoPaid('Water the plants'), refunded('Feed the cat')]],
    [ben, [wantsToCancel('Feed the cat'), youWerePaid('Water the plants'), refunded('Feed the cat')]],
  ]);
  await openMyGig(ben, 'Sort the bins', 'Helping');
  expect(notices(ben)).toEqual([]);
  await offers(ben, ['Cancel gig', 'Chat with Ann', 'Mark as done']);
});
