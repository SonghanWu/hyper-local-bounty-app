/**
 * A second reading of the app's code, as three people would meet it: a requester
 * nobody has answered yet, a helper who does this every day, and two who
 * disagree. Each test says what should happen.
 */
import { database, Network, phoneFor, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  fillInGig,
  logIn,
  neighbours,
  newcomer,
  openMyGig,
  openNearbyGig,
  PASSWORD,
  postGig,
  somewhere,
} from './support/people';
import { happenedAt } from './support/time';

async function rest(phone: Phone, times = 8) {
  for (let i = 0; i < times; i++) await phone.rest();
}
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const page = (phone: Phone) => phone.lines().join('\n');
const gigId = async (phone: Phone, title: string): Promise<string> =>
  (await phone.myGigs()).find((gig) => gig.title === title)!.id;

/** Ann posts and Ben takes it; both are left looking at the gig's page. */
async function takenGig(title: string) {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await openMyGig(ann, title);
  return [ann, ben];
}

async function markDone(ann: Phone, ben: Phone) {
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.answer('Gig updated');
}

async function reportProblem(ann: Phone, ben: Phone) {
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ben.answer('Gig updated');
  await ben.sees('Problem reported');
}

// ── A requester nobody has answered yet ────────────────────────────────

test('cancelling a paid gig that nobody took says, before or after, that the money comes back', async () => {
  const [ann] = await neighbours('Ann');
  await postGig(ann, 'Water my plants');
  await openMyGig(ann, 'Water my plants');
  await ann.tap('Cancel gig');
  const asked = await ann.answer('Cancel this gig?', 'Cancel gig');
  const told = await ann.answer('Gig cancelled');
  await ann.sees('Cancelled');
  // The server refunds it in full (refundOrder), and nothing here says so
  expect([asked.message, told.message, page(ann)].join('\n')).toMatch(/refund|money back|returned to your card/i);
});

test('walking away from a gig nobody has taken: its requester is not told to cancel because they "can\'t make it"', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  await postGig(ann, 'Collect a parcel');
  await ann.tap('Nearby');
  await ann.toggle('Share my location');
  await rest(ann);
  await ann.walkTo({ latitude: spot.latitude + 0.01, longitude: spot.longitude });
  await rest(ann);
  expect(ann.device.dialogs.map((d) => d.message).join('\n')).not.toMatch(/can't make it|to cancel/i);
});

test('notifications refused: after posting, something says how to find out that a helper accepted', async () => {
  const ann = phoneFor('Ann');
  ann.device.notificationsAllowed = false;
  await newcomer(ann);
  await fillInGig(ann, 'Assemble a shelf');
  const posted = await ann.answer('Gig posted');
  await openMyGig(ann, 'Assemble a shelf');
  // Accepting sends a push only, no mail (orders.service.ts acceptOrder)
  expect(`${posted.message}\n${page(ann)}`).toMatch(/notification|check (back|My gigs)|we'?ll (tell|email|let)/i);
});

test('pulling to refresh "My gigs" without a signal says that the list could not be refreshed', async () => {
  const network = await Network.start();
  try {
    const spot = somewhere();
    const ann = await newcomer(phoneFor('Ann', network), spot);
    const ben = await newcomer(phoneFor('Ben'), spot);
    await postGig(ann, 'Move a sofa');
    await openNearbyGig(ben, 'Move a sofa');
    await ann.tap('My gigs');
    await ann.sees('Open');
    network.cut();
    await accept(ben);
    await ann.pullToRefresh();
    await rest(ann, 20);
    // Still "Open", as if they had just checked and nobody had taken it
    expect(ann.reads('Open')).toBe(true);
    expect(`${page(ann)}\n${ann.device.dialogs.map((d) => `${d.title} ${d.message}`)}`).toMatch(
      /couldn't|can't|offline|connection/i,
    );
  } finally {
    network.stop();
  }
});

// ── A helper who does this every day, and whoever waits for them ───────

test('My gigs tells a requester which gig is waiting for their answer before the helper is paid by itself', async () => {
  const [ann, ben] = await takenGig('Wash the car');
  await ann.goBack();
  await ann.tap('My gigs');
  await ann.sees('In progress');
  const before = page(ann);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.pullToRefresh();
  await rest(ann);
  // 72 hours from now the money goes, and the list reads as it did before
  expect(page(ann)).not.toBe(before);
});

test('My gigs tells a helper which gig has a cancellation to answer within 48 hours', async () => {
  const [ann, ben] = await takenGig('Hang a mirror');
  await ben.goHome();
  await ben.tap('My gigs');
  await ben.tap(/^Helping \(/);
  await ben.sees('In progress');
  const before = page(ben);
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ben.pullToRefresh();
  await rest(ben);
  expect(page(ben)).not.toBe(before);
});

// ── Two who disagree ───────────────────────────────────────────────────

/** Whether the page gives the moment something happened (or ends), or how long is left. */
function saysWhen(phone: Phone, happened: Date) {
  // The deadline is one or two whole days later, so it reads the same time of day
  const clock = happened.toLocaleString('en-US', { hour: 'numeric', minute: '2-digit' });
  return page(phone).includes(clock) || /\b\d+ (hours?|h|minutes?) (left|ago)\b|\bin \d+ hours?\b/.test(page(phone));
}

test('a cancellation asked 40 hours ago: the helper can tell from the page how long they have to answer', async () => {
  const [ann, ben] = await takenGig('Clear the gutter');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ben.answer('Gig updated');
  const asked = new Date(Date.now() - 40 * 3_600_000);
  happenedAt(await gigId(ann, 'Clear the gutter'), 'cancelRequestedAt', asked);
  await ben.leaveAndReturn();
  await ben.sees('Cancellation requested');
  await rest(ben);
  expect(saysWhen(ben, asked)).toBe(true);
});

test('a problem reported 20 hours ago: the helper can tell from the page how long they have to explain', async () => {
  const [ann, ben] = await takenGig('Fix a fence panel');
  await markDone(ann, ben);
  await reportProblem(ann, ben);
  const reported = new Date(Date.now() - 20 * 3_600_000);
  database('UPDATE orders SET "disputedAt" = $1 WHERE id = $2', [reported, await gigId(ann, 'Fix a fence panel')]);
  await ben.leaveAndReturn();
  await rest(ben);
  expect(saysWhen(ben, reported)).toBe(true);
});

/** A reported problem that the reviewer decides for the requester while Ben's app is closed. */
async function lostWhileAway(title: string) {
  const [ann, ben] = await takenGig(title);
  await ben.tap(/^Chat with/);
  await chat(ben, 'The gate was locked, I waited an hour');
  await ben.goBack();
  await markDone(ann, ben);
  await ben.closeApp();
  await ann.tap(/^Chat with/);
  await chat(ann, 'Nothing was done [fake:refund]');
  await ann.goBack();
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  for (let i = 0; i < 40; i++) {
    if ((await ann.myGigs()).find((gig) => gig.title === title)!.status === 'CANCELLED') break;
    await sleep(500);
  }
  expect((await ann.myGigs()).find((gig) => gig.title === title)!.status).toBe('CANCELLED');
  ben.device.dialogs.length = 0;
  await ben.openApp();
  await openMyGig(ben, title, 'Helping');
  await ben.sees('Cancelled');
  return [ann, ben];
}

test('a dispute decided while the helper was away: the gig page says who decided it and where to object', async () => {
  const [, ben] = await lostWhileAway('Trim a hedge');
  // The pop-up and mail give 7 days to write to team@pin-gig.com; the page only says "Cancelled"
  expect(page(ben)).toMatch(/PinGig|reviewed|team@pin-gig\.com/);
});

test('a dispute decided against the helper: they can still read what was said, to object within 7 days', async () => {
  const [, ben] = await lostWhileAway('Sweep a yard');
  // The server still hands these messages out (chat.service.ts getMessages)
  const history = await ben.call('get', `/chat/${await gigId(ben, 'Sweep a yard')}/messages`);
  expect(history.messages.length).toBeGreaterThan(1);
  expect(ben.hasButton(/^Chat with/)).toBe(true);
});

test('paid by itself after 72 hours: the requester, coming back later, is not left to think somebody confirmed', async () => {
  const [ann, ben] = await takenGig('Deliver a cake');
  await markDone(ann, ben);
  await ann.goBack();
  await ann.closeApp();
  happenedAt(await gigId(ben, 'Deliver a cake'), 'doneAt', new Date(Date.now() - 73 * 3_600_000));
  await ben.sees('Completed');
  ann.device.dialogs.length = 0;
  await ann.openApp();
  await openMyGig(ann, 'Deliver a cake');
  await ann.sees('Completed');
  // They never tapped anything, and no mail is sent for this (payUnansweredOrders)
  expect(page(ann)).toMatch(/automatically/i);
});

test('blocking the helper in the middle of a gig: the question says the gig and its payment go on', async () => {
  const [ann] = await takenGig('Paint a railing');
  await ann.tap('Report or block');
  await ann.answer('Options', 'Block user');
  const asked = await ann.answer('Block Ben?', 'Cancel');
  // Blocking ends no gig: the helper can still mark it done and be paid after 72 hours
  expect(asked.message).toMatch(/this gig|goes on|still|cancel/i);
});

// ── Both again, a week later ───────────────────────────────────────────

test('alerts switched off stay off when the login ends and the same person logs in again', async () => {
  const email = emailFor('sam');
  const spot = somewhere();
  const sam = await newcomer(phoneFor('Sam'), spot, email);
  const alerts = () =>
    sam.elements().find((n) => n.props.accessibilityLabel === 'Alerts for new gigs' && n.props.onChange)!.props.value;
  await sam.toggle('Alerts for new gigs');
  expect(alerts()).toBe(false);

  // A new password on the tablet ends this phone's login, as a week going by does
  const tablet = phoneFor('Sam');
  tablet.device.location = { ...spot };
  await tablet.openApp();
  await logIn(tablet, email);
  await tablet.tap('Profile');
  await tablet.tap('Change password');
  await tablet.type('Current password', PASSWORD);
  await tablet.type('New password', 'Rainy456day');
  await tablet.type('Confirm new password', 'Rainy456day');
  await tablet.tap('Save changes');
  await tablet.answer('Changes saved');

  await sam.leaveAndReturn();
  await sam.answer('Please log in again');
  await logIn(sam, email, 'Rainy456day');
  await sam.sees('Alerts for new gigs');
  await rest(sam);
  expect(alerts()).toBe(false);
});
