/**
 * The app is swiped away, or killed by the system, at the worst moment of an
 * action and opened again seconds, an hour or a day later. After that: is it
 * clear what happened, can they go on, and is anything done twice or lost?
 */
import { database, mailedCode, Network, phoneFor, sentToHelper, ServerTrouble, stripeEvent, type Phone } from './support';
import { Faulty } from './support/faults';
import {
  accept,
  chat,
  chatIsLive,
  emailFor,
  fillInGig,
  finishPayoutSetup,
  logIn,
  logOut,
  newcomer,
  openMyGig,
  openNearbyGig,
  PASSWORD,
  postGig,
  signUp,
  somewhere,
} from './support/people';
import { paidGig, setUpPayouts } from './support/seed';
import { phoneClock } from './support/time';

const TITLE_FIELD = 'What do you need done?';
const BOTH = ['ios', 'android'] as const;
type Os = (typeof BOTH)[number];

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

/** Ann posts and Bo helps, side by side, both on connections that can be held up. */
async function annAndBo(os: Os = 'ios') {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', server, os), spot);
  const bo = await newcomer(phoneFor('Bo', server, os), spot);
  return { ann, bo };
}

/** Tap, let the server do it, and swipe the app away before the answer is seen. */
async function killedBeforeTheAnswer(phone: Phone, route: RegExp, tap: () => Promise<unknown>) {
  const release = server.hold(route);
  const before = server.hits;
  await tap();
  for (let i = 0; i < 100 && server.hits === before; i++) await phone.rest();
  expect(server.hits).toBe(before + 1);
  for (let i = 0; i < 4; i++) await phone.rest();
  await phone.closeApp();
  release();
}

/**
 * The process is gone, with everything it held in memory: a new copy of the app
 * with only what the phone had stored. (closeApp alone keeps module state.)
 */
async function killed(phone: Phone, os: Os = 'ios', network: { url: string } = server) {
  await phone.closeApp();
  const next = phoneFor(phone.owner, network, os);
  next.device.location = phone.device.location;
  for (const [key, value] of phone.device.keychain) next.device.keychain.set(key, value);
  for (const key of await phone.device.storage.getAllKeys()) {
    await next.device.storage.setItem(key, await phone.device.storage.getItem(key));
  }
  return next;
}

/** Opened again this much later. */
async function reopen(phone: Phone, hoursLater = 0) {
  if (hoursLater) phoneClock(hoursLater);
  await phone.openApp();
  await phone.sees('Gigs near you');
}

async function awhile(phone: Phone, seconds = 2) {
  for (let i = 0; i < seconds * 10; i++) await phone.rest();
}

async function takenGig(ann: Phone, bo: Phone, title: string) {
  await setUpPayouts(bo);
  const id = await paidGig(ann, title);
  await bo.call('post', `/orders/${id}/accept`);
  ann.putAway();
  bo.putAway();
  return id;
}

const order = (id: string) => database('SELECT * FROM orders WHERE id = $1', [id])[0];
const count = (gigs: Array<Record<string, any>>, title: string) => gigs.filter((g) => g.title === title).length;
const said = (phone: Phone) => phone.device.dialogs.map((d) => `${d.title}: ${d.message ?? ''}`);

// ── Posting and paying ──────────────────────────────────────────────

test.each(BOTH)('%s: killed while posting, then the same words typed again: one gig, not two', async (os) => {
  const ann = await newcomer(phoneFor('Ann', server, os));
  ann.device.card = 'pay';
  await killedBeforeTheAnswer(ann, /^POST \/orders$/, () => fillInGig(ann, 'Carry a wardrobe'));
  expect(count(await ann.myGigs(), 'Carry a wardrobe')).toBe(1);

  // An hour later: the app says nothing about it and the form is empty, so they type it again
  await reopen(ann, 1);
  await postGig(ann, 'Carry a wardrobe');

  expect(count(await ann.myGigs(), 'Carry a wardrobe')).toBe(1);
});

test('Android: killed while posting, they look under My gigs first: it is there to pay, once', async () => {
  const os = 'android' as Os;
  const ann = await newcomer(phoneFor('Ann', server, os));
  await killedBeforeTheAnswer(ann, /^POST \/orders$/, () => fillInGig(ann, 'Paint a gate'));
  await reopen(ann, 24);
  await openMyGig(ann, 'Paint a gate');
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.sees('Open');
  expect(ann.hasButton(/^Pay /)).toBe(false);
  expect(ann.device.sheetsShown).toBe(1);
  expect((await ann.myGigs()).map((g) => g.paymentStatus)).toEqual(['PAID']);
});

test('the post request never left the phone: nothing is there, and typing it again posts it', async () => {
  const network = await Network.start();
  const ann = await newcomer(phoneFor('Ann', network));
  await ann.tap('Post a gig');
  await ann.type(TITLE_FIELD, 'Sweep the yard');
  await ann.type('Reward in dollars', '20');
  network.cut();
  await ann.tap('Continue to payment');
  await ann.closeApp();
  network.restore();
  await reopen(ann, 1);
  await ann.tap('My gigs');
  await ann.sees('Posted (0)');
  await postGig(ann, 'Sweep the yard');
  expect(count(await ann.myGigs(), 'Sweep the yard')).toBe(1);
  network.stop();
});

test.each(BOTH)('%s: killed with the payment sheet open, back a day later: pays once', async (os) => {
  const ann = await newcomer(phoneFor('Ann', server, os));
  ann.device.card = 'wait';
  await fillInGig(ann, 'Walk two dogs');
  for (let i = 0; i < 100 && !ann.device.sheetsShown; i++) await ann.rest();
  expect(ann.device.sheetsShown).toBe(1);
  await ann.closeApp();

  await reopen(ann, 26);
  expect((await ann.answer('Payment needed')).message).toContain('"Walk two dogs" is saved but hidden until you pay');
  await openMyGig(ann, 'Walk two dogs');
  await ann.sees('Pay $20.00 to publish');
  ann.device.card = 'pay';
  await ann.tap('Pay $20.00 to publish');
  await ann.answer('Payment received');
  await ann.sees('Open');
  const gigs = await ann.myGigs();
  expect(gigs.map((g) => g.paymentStatus)).toEqual(['PAID']);
  await ann.goBack();
  await ann.tap('Wallet');
  await ann.sees('Paid: Walk two dogs');
  expect(ann.lines().filter((l) => l === 'Paid: Walk two dogs')).toHaveLength(1);
});

test('paid, killed before the app or the server heard; Stripe reports it while the app is closed', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  let secret = '';
  ann.device.onPaid = (s) => (secret = s);
  await fillInGig(ann, 'Mend a fence');
  for (let i = 0; i < 100 && !secret; i++) await ann.rest();
  await ann.closeApp();
  const [{ id }] = await ann.myGigs();
  await stripeEvent('payment_intent.succeeded', {
    id: secret.replace('_secret_fake', ''),
    latest_charge: `ch_${id}`,
    metadata: { orderId: id },
  });

  await reopen(ann, 1);
  expect((await ann.answer('Gig posted')).message).toContain('Payment received for "Mend a fence"');
  await openMyGig(ann, 'Mend a fence');
  await ann.sees('Open');
  expect(ann.hasButton(/^Pay /)).toBe(false);
  expect(ann.device.sheetsShown).toBe(1);
});

// ── A gig under way ─────────────────────────────────────────────────

test('Android: killed while accepting: it is theirs on reopening, and the requester sees it', async () => {
  const os = 'android' as Os;
  const { ann, bo } = await annAndBo(os);
  await setUpPayouts(bo);
  await postGig(ann, 'Fetch a parcel');
  await openNearbyGig(bo, 'Fetch a parcel');
  await killedBeforeTheAnswer(bo, /\/accept$/, async () => {
    await bo.tap(/^Accept for \$/);
    await bo.answer('Accept this gig?', 'Accept');
  });

  await reopen(bo, 1);
  await openMyGig(bo, 'Fetch a parcel', 'Helping');
  await bo.sees('In progress');
  expect(bo.hasButton(/^Accept for/)).toBe(false);
  expect(bo.hasButton('Mark as done')).toBe(true);
  await openMyGig(ann, 'Fetch a parcel');
  await ann.sees('Chat with Bo');
});

test('asked to add bank details on accepting, killed in the browser: details done, Accept goes through', async () => {
  const { ann, bo } = await annAndBo();
  await postGig(ann, 'Water a garden');
  await openNearbyGig(bo, 'Water a garden');
  await bo.tap(/^Accept for \$/);
  await bo.answer('Accept this gig?', 'Accept');
  await bo.answer('Set up payouts first', 'Set up payouts');
  for (let i = 0; i < 50 && !bo.device.openedLinks.length; i++) await bo.rest();
  await bo.closeApp();
  await finishPayoutSetup(bo);

  await reopen(bo, 1);
  await openNearbyGig(bo, 'Water a garden');
  await accept(bo);
  expect((await bo.myGigs()).map((g) => g.status)).toEqual(['ACCEPTED']);
});

test('iPhone: killed while marking done: waiting for confirmation a day later, no second button', async () => {
  const os = 'ios' as Os;
  const { ann, bo } = await annAndBo(os);
  const id = await takenGig(ann, bo, 'Stack firewood');
  await openMyGig(bo, 'Stack firewood', 'Helping');
  await killedBeforeTheAnswer(bo, /mark-done$/, async () => {
    await bo.tap('Mark as done');
    await bo.answer('Work finished?', 'Mark as done');
  });
  const done = order(id).doneAt;
  expect(done).toBeTruthy();

  await reopen(bo, 24);
  await openMyGig(bo, 'Stack firewood', 'Helping');
  await bo.sees('Waiting for confirmation');
  expect(bo.hasButton('Mark as done')).toBe(false);
  expect(order(id).doneAt).toBe(done);
});

test('Mark as done tapped with no signal and the app swiped away: not done, and it can be done afterwards', async () => {
  const network = await Network.start();
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const bo = await newcomer(phoneFor('Bo', network), spot);
  const id = await takenGig(ann, bo, 'Clear a shed');
  await openMyGig(bo, 'Clear a shed', 'Helping');
  network.cut();
  await bo.tap('Mark as done');
  await bo.answer('Work finished?', 'Mark as done');
  await bo.closeApp();
  network.restore();

  await reopen(bo, 1);
  await openMyGig(bo, 'Clear a shed', 'Helping');
  await bo.sees('In progress');
  await bo.tap('Mark as done');
  await bo.answer('Work finished?', 'Mark as done');
  await bo.sees('Waiting for confirmation');
  expect(order(id).doneAt).toBeTruthy();
  network.stop();
});

test.each(BOTH)('%s: killed while confirming: completed and paid out once', async (os) => {
  const { ann, bo } = await annAndBo(os);
  const id = await takenGig(ann, bo, 'Hang curtains');
  await bo.call('post', `/orders/${id}/mark-done`);
  await openMyGig(ann, 'Hang curtains');
  await killedBeforeTheAnswer(ann, /\/complete$/, async () => {
    await ann.tap("Confirm it's done");
    await ann.answer('Is the work done?', 'Complete');
  });

  await reopen(ann, 1);
  await openMyGig(ann, 'Hang curtains');
  await ann.sees('Completed');
  expect(ann.hasButton("Confirm it's done")).toBe(false);
  expect(ann.hasButton('Report a problem')).toBe(false);
  expect(await sentToHelper(id)).toBe('$17.00');
  bo.putAway();
  await bo.goHome();
  await bo.tap('Wallet');
  await bo.sees('Earned: Hang curtains');
  expect(bo.lines().filter((l) => l === 'Earned: Hang curtains')).toHaveLength(1);
});

test('Android: killed while reporting a problem: both see it on hold, and it cannot be reported again', async () => {
  const os = 'android' as Os;
  const { ann, bo } = await annAndBo(os);
  const id = await takenGig(ann, bo, 'Wash windows');
  await bo.call('post', `/orders/${id}/mark-done`);
  await openMyGig(ann, 'Wash windows');
  await killedBeforeTheAnswer(ann, /dispute$/, async () => {
    await ann.tap('Report a problem');
    await ann.answer('Report a problem?', 'Report problem');
  });

  // Soon after: the judge of these tests steps in within seconds
  await reopen(ann);
  await openMyGig(ann, 'Wash windows');
  expect(order(id).disputedAt).toBeTruthy();
  expect(ann.hasButton('Report a problem')).toBe(false);
  await ann.sees(/Problem reported|Completed|Cancelled/);
});

test('killed while cancelling a paid gig: cancelled and refunded once, and it says so a day later', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  const id = await paidGig(ann, 'Move a desk');
  await openMyGig(ann, 'Move a desk');
  await killedBeforeTheAnswer(ann, /\/cancel$/, async () => {
    await ann.tap('Cancel gig');
    await ann.answer('Cancel this gig?', 'Cancel gig');
  });

  await reopen(ann, 24);
  await openMyGig(ann, 'Move a desk');
  await ann.sees('Cancelled');
  expect(ann.hasButton('Cancel gig')).toBe(false);
  expect(order(id).paymentStatus).toBe('REFUNDED');
  await ann.goBack();
  await ann.tap('Wallet');
  await ann.sees('Refunded: Move a desk');
  expect(ann.lines().filter((l) => l === 'Refunded: Move a desk')).toHaveLength(1);
});

test('killed while asking to cancel an accepted gig, and while the helper agrees: once each', async () => {
  const { ann, bo } = await annAndBo();
  const id = await takenGig(ann, bo, 'Rake a lawn');
  await openMyGig(ann, 'Rake a lawn');
  await killedBeforeTheAnswer(ann, /\/cancel$/, async () => {
    await ann.tap('Cancel gig');
    await ann.answer('Cancel this gig?', 'Cancel gig');
  });
  await reopen(ann, 1);
  await openMyGig(ann, 'Rake a lawn');
  await ann.sees('Cancellation requested');
  expect(ann.hasButton('Cancel gig')).toBe(false);

  bo.putAway();
  await openMyGig(bo, 'Rake a lawn', 'Helping');
  await killedBeforeTheAnswer(bo, /approve$/, async () => {
    await bo.tap('Agree to cancel');
    await bo.answer('Agree to cancel?', 'Agree');
  });
  await reopen(bo, 1);
  await openMyGig(bo, 'Rake a lawn', 'Helping');
  await bo.sees('Cancelled');
  expect(bo.hasButton('Agree to cancel')).toBe(false);
  expect(order(id).paymentStatus).toBe('REFUNDED');
});

test('killed while saving an edit: the new words are there once, on the server and on screen', async () => {
  const ann = await newcomer(phoneFor('Ann', server, 'android'));
  await paidGig(ann, 'Fix a bike');
  await openMyGig(ann, 'Fix a bike');
  await ann.tap('Edit gig');
  await ann.type(TITLE_FIELD, 'Fix two bikes');
  await killedBeforeTheAnswer(ann, /^PUT \/orders\//, () => ann.tap('Save changes'));

  await reopen(ann, 1);
  await openMyGig(ann, 'Fix two bikes');
  expect((await ann.myGigs()).map((g) => g.title)).toEqual(['Fix two bikes']);
});

// ── Chat ────────────────────────────────────────────────────────────

test('iPhone: sent with no signal, swiped away before it left: not gone without a word', async () => {
  const os = 'ios' as Os;
  const network = await Network.start();
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const bo = await newcomer(phoneFor('Bo', network, os), spot);
  const id = await takenGig(ann, bo, 'Deliver a cake');
  await openMyGig(bo, 'Deliver a cake', 'Helping');
  await bo.tap('Chat with Ann');
  await chat(bo, 'Hello');
  await bo.sees('Hello');
  network.cut();
  await chat(bo, 'The gate code is 4411');
  await awhile(bo, 1);
  // It looks sent: the field is empty and nothing was said
  await bo.closeApp();
  network.restore();

  await reopen(bo, 1);
  await openMyGig(bo, 'Deliver a cake', 'Helping');
  await bo.tap('Chat with Ann');
  await bo.sees('Hello');
  await awhile(bo, 3);
  const inChat = database('SELECT 1 FROM chat_messages WHERE "orderId" = $1 AND message = $2', [id, 'The gate code is 4411']);
  // Either it went out, or it is still here to send
  expect(inChat.length === 1 || bo.reads('The gate code is 4411')).toBe(true);
  network.stop();
});

test('the server got the message but the phone never heard, then it was killed: it is there once', async () => {
  const link = await Faulty.start();
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const bo = await newcomer(phoneFor('Bo', link), spot);
  const id = await takenGig(ann, bo, 'Lend a ladder');
  await openMyGig(bo, 'Lend a ladder', 'Helping');
  await bo.tap('Chat with Ann');
  await chat(bo, 'Coming');
  await bo.sees('Coming');
  link.deafen();
  await chat(bo, 'Ladder is in the car');
  const stored = () => database('SELECT 1 FROM chat_messages WHERE "orderId" = $1 AND message = $2', [id, 'Ladder is in the car']).length;
  for (let i = 0; i < 30 && !stored(); i++) await bo.rest();
  await bo.closeApp();

  await reopen(bo, 1);
  await openMyGig(bo, 'Lend a ladder', 'Helping');
  await bo.tap('Chat with Ann');
  await bo.sees('Ladder is in the car');
  expect(stored()).toBe(1);
  expect(bo.lines().filter((l) => l === 'Ladder is in the car')).toHaveLength(1);
  link.stop();
});

test.each(BOTH)('%s: words in the chat field when the phone closes the app twice are still there, and go out once', async (os) => {
  const network = await Network.start();
  const email = emailFor('Bo');
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  let bo = await newcomer(phoneFor('Bo', network, os), spot, email);
  const id = await takenGig(ann, bo, 'Deliver a cake');
  const field = () => bo.elements().find((n) => n.props.placeholder === 'Type a message')?.props.value;
  const openChat = async () => {
    await openMyGig(bo, 'Deliver a cake', 'Helping');
    await bo.tap('Chat with Ann');
    await bo.until(() => field() !== undefined, 'the chat');
  };
  const killedAgain = async () => {
    await bo.goTo('background');
    bo = await killed(bo, os, network);
    await bo.openApp();
  };
  await openChat();
  await chatIsLive(bo);
  await bo.type('Type a message', 'Which door is it, the one');
  await killedAgain();
  await bo.sees('Gigs near you');
  await openChat();
  await bo.until(() => field() === 'Which door is it, the one', 'what was typed');

  // Not sent, back in the field, and closed again before they see to it
  await chatIsLive(bo, 'Hi again');
  await bo.type('Type a message', 'Which door is it?');
  network.cut();
  await bo.tap('send');
  await bo.answer('Message not sent');
  expect(field()).toBe('Which door is it?');
  await killedAgain();
  await bo.sees('Gigs near you');
  bo.putAway();
  // And their login has ended by the next time
  bo = await killed(bo, os, network);
  bo.device.keychain.set('token', 'no-longer-good');
  network.restore();
  await bo.openApp();
  await bo.sees('Log in');
  bo.putAway();
  await killedAgain();
  await logIn(bo, email);
  await openChat();
  await bo.until(() => field() === 'Which door is it?', 'what was typed');
  await bo.tap('send');
  await bo.until(() => field() === '', 'an empty field');
  const inChat = () => database('SELECT message FROM chat_messages WHERE "orderId" = $1', [id]).map(({ message }) => message).filter((message) => !['Hello', 'Hi again'].includes(message));
  for (let i = 0; i < 50 && !inChat().length; i++) await bo.rest();

  // Sent: nothing of it comes back
  await killedAgain();
  await bo.sees('Gigs near you');
  await openChat();
  await bo.sees('Which door is it?');
  await awhile(bo, 1);
  expect(field()).toBe('');
  expect(inChat()).toEqual(['Which door is it?']);
  network.stop();
});

test('a message that arrived without the phone knowing, then the app closed twice: in the chat once, and not in the field', async () => {
  const link = await Network.start();
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  let bo = await newcomer(phoneFor('Bo', link), spot);
  const id = await takenGig(ann, bo, 'Lend a ladder');
  const field = () => bo.elements().find((n) => n.props.placeholder === 'Type a message')?.props.value;
  await openMyGig(bo, 'Lend a ladder', 'Helping');
  await bo.tap('Chat with Ann');
  await chatIsLive(bo);
  link.swallows = 'down';
  await chat(bo, 'Ladder is in the car');
  // The phone waits 10 seconds for the answer
  const since = Date.now();
  while (Date.now() - since < 25000 && field() !== 'Ladder is in the car') await bo.rest();
  expect(field()).toBe('Ladder is in the car');
  bo = await killed(bo);
  link.stop();
  await reopen(bo);
  await awhile(bo, 1);
  bo = await killed(bo);
  await reopen(bo);
  await openMyGig(bo, 'Lend a ladder', 'Helping');
  await bo.tap('Chat with Ann');
  await bo.sees('Ladder is in the car');
  await bo.until(() => field() === '', 'an empty field');
  expect(database('SELECT 1 FROM chat_messages WHERE "orderId" = $1 AND message = $2', [id, 'Ladder is in the car'])).toHaveLength(1);
});

// ── Forms and accounts ──────────────────────────────────────────────

test.each(BOTH)('%s: the phone closes the app over a half-written gig: nothing was posted, and the words are still there', async (os) => {
  const ann = await newcomer(phoneFor('Ann', server, os));
  await ann.tap('Post a gig');
  await ann.type(TITLE_FIELD, 'Carry my aunt\'s old piano');
  await ann.type('Details (optional)', 'Third floor, no lift');
  await ann.goTo('background');
  await ann.closeApp();
  await reopen(ann, 24);
  expect(await ann.myGigs()).toEqual([]);
  await ann.tap('Post a gig');
  await ann.sees('Carry my aunt\'s old piano');
  expect(ann.typedIn('Details (optional)')).toBe('Third floor, no lift');
  await ann.type('Reward in dollars', '30');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  expect((await ann.myGigs()).map((g) => g.title)).toEqual(['Carry my aunt\'s old piano']);

  // Posted, so the next one starts from nothing, also after another start
  await ann.closeApp();
  await reopen(ann, 1);
  await ann.tap('Post a gig');
  await ann.sees(/your current location/);
  expect(ann.typedIn(TITLE_FIELD)).toBe('');
});

test('posting failed and the phone closed the app: the words are there if the gig is not, and gone if it is', async () => {
  const network = await Network.start();
  let ann = await newcomer(phoneFor('Ann', network));
  const inTheForm = async () => {
    await ann.tap('Post a gig');
    await ann.sees(/your current location/);
    return ann.typedIn(TITLE_FIELD);
  };
  await ann.tap('Post a gig');
  await ann.type(TITLE_FIELD, 'Sweep the yard');
  await ann.type('Reward in dollars', '20');
  network.cut();
  await ann.tap('Continue to payment');
  await ann.answer('Could not post your gig');
  ann = await killed(ann, 'ios', server);
  network.stop();
  await reopen(ann);
  await awhile(ann, 1);
  expect(await inTheForm()).toBe('Sweep the yard');
  // This time it arrives, and the answer doesn't
  await killedBeforeTheAnswer(ann, /^POST \/orders$/, () => ann.tap('Continue to payment'));
  ann = await killed(ann);
  await reopen(ann);
  await awhile(ann, 1);
  expect(await inTheForm()).toBe('');
  expect(count(await ann.myGigs(), 'Sweep the yard')).toBe(1);
});

test('a half-written gig and the app closed: for whoever wrote it, not for the next person on the phone', async () => {
  const email = emailFor('Ann');
  const phone = await newcomer(phoneFor('Ann', server), undefined, email);
  const write = async (title: string) => {
    await phone.tap('Nearby');
    await phone.tap('Post a gig');
    await phone.type(TITLE_FIELD, title);
    await phone.tap('Close');
  };
  const inTheForm = async () => {
    await phone.tap('Nearby');
    await phone.tap('Post a gig');
    await phone.sees(/your current location/);
    const title = phone.typedIn(TITLE_FIELD);
    await phone.tap('Close');
    return title;
  };
  // The login ends while the app is closed
  await write('Find my ring');
  await phone.closeApp();
  phone.device.keychain.set('token', 'no-longer-good');
  await phone.openApp();
  await phone.sees('Log in');
  phone.putAway();
  await phone.closeApp();
  await phone.openApp();
  await logIn(phone, email);
  expect(await inTheForm()).toBe('Find my ring');

  // Logged out by themselves
  await logOut(phone);
  await logIn(phone, email);
  expect(await inTheForm()).toBe('');

  // Someone else logs in after it ended
  await write('Find my ring');
  await phone.closeApp();
  phone.device.keychain.set('token', 'no-longer-good');
  await phone.openApp();
  await phone.sees('Log in');
  phone.putAway();
  await signUp(phone, emailFor('Bob'));
  expect(await inTheForm()).toBe('');
});

async function fillInAccount(phone: Phone, email: string) {
  await phone.tap('Create account');
  await phone.type('Name', phone.owner);
  await phone.type('Email', email);
  await phone.type('Password', PASSWORD);
  await phone.type('Confirm password', PASSWORD);
}

test('iPhone: killed between signing up and the code: still in, and the code is asked for when needed', async () => {
  const os = 'ios' as Os;
  const email = emailFor('Cy', 'example.com');
  const cy = phoneFor('Cy', server, os);
  cy.device.location = somewhere();
  await cy.openApp();
  await fillInAccount(cy, email);
  await cy.tap('Create account');
  await cy.sees('Check your email');
  await cy.closeApp();

  await reopen(cy, 1);
  cy.device.card = 'pay';
  await fillInGig(cy, 'Feed a rabbit');
  await cy.answer('Verify your email first', 'Send code');
  await cy.sees('Check your email');
  await cy.type('6-digit code', await mailedCode(email));
  await cy.tap('Verify email');
  await cy.answer('Email verified');
  await cy.tap('Post a gig');
  await cy.tap('Continue to payment');
  await cy.answer('Gig posted');
  expect(count(await cy.myGigs(), 'Feed a rabbit')).toBe(1);
});

test('killed before the sign-up answer: signing up again, or logging in, gets them into one account', async () => {
  const email = emailFor('Di', 'example.com');
  const di = phoneFor('Di', server);
  di.device.location = somewhere();
  await di.openApp();
  await fillInAccount(di, email);
  await killedBeforeTheAnswer(di, /\/auth\/register$/, () => di.tap('Create account'));

  phoneClock(1);
  await di.openApp();
  await di.sees('New to PinGig?');
  await fillInAccount(di, email);
  await di.tap('Create account');
  await di.sees(/Check your email|Gigs near you/);
  expect(database('SELECT 1 FROM users WHERE email = $1', [email])).toHaveLength(1);
});

test('killed while changing the password: asked to log in again, and the new one works', async () => {
  const email = emailFor('Eve');
  const eve = await newcomer(phoneFor('Eve', server), somewhere(), email);
  await eve.tap('Profile');
  await eve.tap('Change password');
  await eve.type('Current password', PASSWORD);
  await eve.type('New password', 'Rainy456day');
  await eve.type('Confirm new password', 'Rainy456day');
  await killedBeforeTheAnswer(eve, /^PATCH \/users\/me$/, () => eve.tap('Save changes'));

  const later = await killed(eve);
  phoneClock(1);
  await later.openApp();
  await later.sees('New to PinGig?');
  later.putAway();
  await logIn(later, email, 'Rainy456day');
  await later.sees('Gigs near you');
});

test('Android: killed while deleting the account: opens signed out, and the account is gone', async () => {
  const os = 'android' as Os;
  const email = emailFor('Fay');
  const fay = await newcomer(phoneFor('Fay', server, os), somewhere(), email);
  await fay.tap('Profile');
  await killedBeforeTheAnswer(fay, /^DELETE \/users\/me$/, async () => {
    await fay.tap('Delete account');
    await fay.answer('Delete account?', 'Delete');
  });

  const later = await killed(fay, os);
  phoneClock(24);
  await later.openApp();
  await later.sees('New to PinGig?');
  later.putAway();
  await logIn(later, email);
  await later.sees('Wrong email, phone number or password.');
  await fillInAccount(later, email);
  await later.tap('Create account');
  await later.sees(/Check your email/);
});

test('Android: killed with Stripe open: half done it can be continued, done it shows as ready', async () => {
  const os = 'android' as Os;
  const gus = await newcomer(phoneFor('Gus', server, os));
  await gus.tap('Wallet');
  await gus.tap('Set up payouts');
  for (let i = 0; i < 50 && !gus.device.openedLinks.length; i++) await gus.rest();
  await gus.closeApp();

  await reopen(gus, 1);
  await gus.tap('Wallet');
  await gus.sees('Setup not finished');
  gus.device.openedLinks.length = 0;
  await gus.tap('Set up payouts');
  for (let i = 0; i < 50 && !gus.device.openedLinks.length; i++) await gus.rest();
  await gus.closeApp();
  await finishPayoutSetup(gus);

  await reopen(gus, 2);
  await gus.tap('Wallet');
  await gus.sees('Ready to receive payments');
});

// ── A tapped notification is the first thing ────────────────────────

/** The app was not running: the tap starts it. */
async function startedByTap(phone: Phone, orderId: string, hoursLater = 0) {
  await phone.closeApp();
  if (hoursLater) phoneClock(hoursLater);
  phone.device.startedFrom = orderId;
  await phone.openApp();
}

test.each(BOTH)('%s: a tap on "done" starts the app: the gig is there to confirm, and back leads home', async (os) => {
  const { ann, bo } = await annAndBo(os);
  const id = await takenGig(ann, bo, 'Trim a tree');
  await bo.call('post', `/orders/${id}/mark-done`);
  await startedByTap(ann, id, 24);
  await ann.sees('Is the work done?');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ann.goBack();
  await ann.sees('Gigs near you');
});

test('a tap starts the app, with no signal: said plainly, and the gig opens once it is back', async () => {
  const network = await Network.start();
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', network), spot);
  const bo = await newcomer(phoneFor('Bo'), spot);
  const id = await takenGig(ann, bo, 'Bleed a radiator');
  await bo.call('post', `/orders/${id}/mark-done`);
  await ann.closeApp();
  network.cut();
  ann.device.startedFrom = id;
  await ann.openApp();
  await ann.sees("Couldn't load this gig");
  network.restore();
  // By itself: the page kept asking
  await ann.sees('Is the work done?');
  network.stop();
});

test('a tap starts the app days after the password was changed elsewhere: log in, no gig of the old login', async () => {
  const email = emailFor('Hal');
  const hal = await newcomer(phoneFor('Hal', server), somewhere(), email);
  const id = await paidGig(hal, 'Sharpen a saw');
  await hal.closeApp();
  database(`UPDATE users SET "sessionsValidFrom" = now() + interval '1 hour' WHERE email = $1`, [email]);
  hal.device.startedFrom = id;
  phoneClock(72);
  await hal.openApp();
  await hal.sees('New to PinGig?');
  await awhile(hal, 1);
  expect(hal.reads('Sharpen a saw')).toBe(false);
  hal.putAway();
  await logIn(hal, email);
  await hal.sees('Gigs near you');
});

test('a tap on news of a chat message starts the app: the chat can be reached and shows it', async () => {
  const { ann, bo } = await annAndBo();
  const id = await takenGig(ann, bo, 'Borrow a drill');
  await openMyGig(bo, 'Borrow a drill', 'Helping');
  await bo.tap('Chat with Ann');
  await ann.closeApp();
  await chat(bo, 'Which bit do you need?');
  await bo.sees('Which bit do you need?');
  ann.device.startedFrom = id;
  await ann.openApp();
  await ann.sees('Requester');
  await ann.tap('Chat with Bo');
  await ann.sees('Which bit do you need?');
});
