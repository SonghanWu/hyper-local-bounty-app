/**
 * Whole gigs on Android, by people who behave like people: the back button at
 * every moment (also while a slow answer is on its way), walking off half way,
 * leaving the app and opening it again, one gig after another on the same phone.
 * After each, the phone still works and says what really happened.
 */
import { Network, phoneFor, ServerTrouble, type Phone } from './support';
import {
  accept,
  chat,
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
  somewhere,
} from './support/people';
import { paidGig, setUpPayouts } from './support/seed';
import { PIN } from './support/pin';

const TITLE_FIELD = 'What do you need done?';

let server: ServerTrouble;
let network: Network;
beforeEach(async () => {
  server = await ServerTrouble.start();
  network = await Network.start();
});
afterEach(() => {
  server.stop();
  network.stop();
});

const android = (name: string, via?: { url: string }) => phoneFor(name, via ?? server, 'android');

/** Ann posts and Ben helps, both on Android, both on connections that can be held up. */
async function annAndBen() {
  const spot = somewhere();
  const ann = await newcomer(android('Ann'), spot);
  const ben = await newcomer(android('Ben'), spot);
  return { ann, ben, spot };
}

/** A gig Ann posted and Ben took; both are back on their first tab. */
async function takenGig(ann: Phone, ben: Phone, title: string) {
  await setUpPayouts(ben);
  await postGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await ann.goHome();
  await ben.goHome();
}

/** Tap, and go on only once the server has done it and the answer is being kept back. */
async function tapAndHold(phone: Phone, route: RegExp, tap: () => Promise<unknown>) {
  const release = server.hold(route);
  const before = server.hits;
  await tap();
  for (let i = 0; i < 100 && server.hits === before; i++) await phone.rest();
  expect(server.hits).toBe(before + 1);
  for (let i = 0; i < 3; i++) await phone.rest();
  return release;
}

async function awhile(phone: Phone, seconds = 3) {
  for (let i = 0; i < seconds * 10; i++) await phone.rest();
}

const said = (phone: Phone) => phone.device.dialogs.map((d) => `${d.title}: ${d.message ?? ''}`);

/** Back pressed on the first screen: the app is left. Android then ends it. */
async function backOutOfTheApp(phone: Phone) {
  const before = phone.device.exits;
  await phone.back();
  expect(phone.device.exits).toBe(before + 1);
  await phone.closeApp();
}

async function reopen(phone: Phone) {
  await phone.openApp();
  await phone.sees('Gigs near you');
}

/** News that must be put away: back leaves it where it is. */
async function backCannotDismiss(phone: Phone, title: string) {
  await phone.dialogSays(title);
  const exits = phone.device.exits;
  await phone.back();
  expect(phone.device.dialogs.map((d) => d.title)).toContain(title);
  expect(phone.device.exits).toBe(exits);
}

/** Back says no to a question, and only to the question. Asked again with `buttons`. */
async function backSaysNo(phone: Phone, title: string, ...buttons: Parameters<Phone['tap']>[0][]) {
  await phone.dialogSays(title);
  const { exits } = phone.device;
  const depth = phone.depth();
  await phone.back();
  expect(said(phone)).toEqual([]);
  expect(phone.device.exits).toBe(exits);
  expect(phone.depth()).toBe(depth);
  for (const button of buttons) await phone.tap(button);
}

const titles = async (phone: Phone) => (await phone.myGigs()).map((g) => g.title).sort();

test('three gigs in a row on the same two phones, roles swapping, with the app backed out of between them', async () => {
  const { ann, ben } = await annAndBen();
  await setUpPayouts(ann);
  await setUpPayouts(ben);
  const rounds: Array<[Phone, Phone, string]> = [
    [ann, ben, 'Carry the piano'],
    [ben, ann, 'Feed the rabbits'],
    [ann, ben, 'Clean the shed'],
  ];
  for (const [requester, helper, title] of rounds) {
    await postGig(requester, title);
    await openNearbyGig(helper, title);
    await accept(helper);
    await helper.tap(`Chat with ${requester.owner}`);
    await chat(helper, `Coming for ${title}`);
    await helper.back();
    await helper.tap('Mark as done');
    await helper.answer('Work finished?', 'Mark as done');
    await helper.sees('Waiting for confirmation');
    await helper.back();
    await helper.sees('Gigs near you');

    await requester.goHome();
    await openMyGig(requester, title);
    await requester.tap(`Chat with ${helper.owner}`);
    await requester.sees(`Coming for ${title}`);
    await requester.back();
    await requester.tap("Confirm it's done");
    await backSaysNo(requester, 'Is the work done?', "Confirm it's done");
    await requester.answer('Is the work done?', 'Complete');
    await requester.answer('Gig completed');
    await requester.sees('Completed');
    for (const phone of [requester, helper]) {
      await phone.goHome();
      await backOutOfTheApp(phone);
      await reopen(phone);
    }
  }
  await ben.tap('Wallet');
  await ben.sees('Earned: Carry the piano');
  await ben.sees('Earned: Clean the shed');
  await ben.sees('Paid: Feed the rabbits');
  await ann.tap('Wallet');
  await ann.sees('Earned: Feed the rabbits');
  await ann.sees('Paid: Clean the shed');
});

test('back while the phone is still finding itself for a new gig: nothing is posted, the words wait, then one gig', async () => {
  const ann = await newcomer(android('Ann'));
  await ann.tap('Post a gig');
  await ann.type(TITLE_FIELD, 'Plant a tree');
  await ann.type('Reward in dollars', '20');
  ann.device.gpsMs = 3000;
  await ann.tap('Continue to payment');
  await ann.back();
  await awhile(ann, 5);
  expect(await ann.myGigs()).toEqual([]);
  expect(said(ann)).toEqual([]);
  expect(ann.device.sheetsShown).toBe(0);

  ann.device.gpsMs = 0;
  await ann.tap('Post a gig');
  await ann.sees('Plant a tree');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  expect(await titles(ann)).toEqual(['Plant a tree']);
  await ann.tap('Post a gig');
  await ann.doesNotSee('Plant a tree');
});

test('back closes the form while posting is slow: they are still told, the next form is empty and works', async () => {
  const ann = await newcomer(android('Ann'));
  const release = await tapAndHold(ann, /^POST \/orders$/, () => fillInGig(ann, 'Paint the gate'));
  await ann.back();
  await ann.doesNotSee(TITLE_FIELD);
  release();
  await ann.answer('Gig posted');
  await ann.tap('Post a gig');
  await ann.doesNotSee('Paint the gate');
  await ann.back();
  await postGig(ann, 'Paint the door');
  expect(await titles(ann)).toEqual(['Paint the door', 'Paint the gate']);
});

test('posting is slow, back twice leaves the app: opened again the gig is there once and can be paid once', async () => {
  const ann = await newcomer(android('Ann'));
  const release = await tapAndHold(ann, /^POST \/orders$/, () => fillInGig(ann, 'Sweep the yard'));
  await ann.back();
  await backOutOfTheApp(ann);
  release();
  await reopen(ann);
  await openMyGig(ann, 'Sweep the yard');
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.sees('Open');
  expect(ann.device.sheetsShown).toBe(1);
  expect(await titles(ann)).toEqual(['Sweep the yard']);
});

test('the payment sheet closed, back on "Payment needed", then back while paying is slow: one payment', async () => {
  const ann = await newcomer(android('Ann'));
  ann.device.card = 'cancel';
  await fillInGig(ann, 'Walk the goat');
  await backCannotDismiss(ann, 'Payment needed');
  await ann.answer('Payment needed');
  await openMyGig(ann, 'Walk the goat');
  ann.device.card = 'pay';
  const release = await tapAndHold(ann, /payment-sheet$/, () => ann.tap(/^Pay /));
  await ann.back();
  await ann.sees('Posted (1)');
  const sheets = ann.device.sheetsShown;
  release();
  await awhile(ann);
  expect(ann.device.sheetsShown).toBe(sheets);

  await openMyGig(ann, 'Walk the goat');
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.sees('Open');
  expect(ann.device.sheetsShown).toBe(sheets + 1);
  expect(ann.hasButton(/^Pay /)).toBe(false);
});

test('"Accept" is slow and they back out to the list: told which gig, and it is theirs', async () => {
  const { ann, ben } = await annAndBen();
  await setUpPayouts(ben);
  await postGig(ann, 'Wash the van');
  await openNearbyGig(ben, 'Wash the van');
  const release = await tapAndHold(ben, /\/accept$/, async () => {
    await ben.tap(/^Accept for \$/);
    await backSaysNo(ben, 'Accept this gig?', /^Accept for \$/);
    await ben.answer('Accept this gig?', 'Accept');
  });
  await ben.back();
  await ben.sees('Gigs near you');
  release();
  const told = await ben.answer('Gig accepted');
  expect(told.message).toContain('Wash the van');
  await openMyGig(ben, 'Wash the van', 'Helping');
  await ben.sees('In progress');
  expect(ben.hasButton('Mark as done')).toBe(true);
});

test('"Accept" is slow and they leave the app altogether: opened again, the gig is theirs and can be finished', async () => {
  const { ann, ben } = await annAndBen();
  await setUpPayouts(ben);
  await postGig(ann, 'Bring up coal');
  await openNearbyGig(ben, 'Bring up coal');
  const release = await tapAndHold(ben, /\/accept$/, async () => {
    await ben.tap(/^Accept for \$/);
    await ben.answer('Accept this gig?', 'Accept');
  });
  await ben.back();
  await backOutOfTheApp(ben);
  release();
  await reopen(ben);
  expect(said(ben)).toEqual([]);
  await openMyGig(ben, 'Bring up coal', 'Helping');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
});

test('"Set up payouts first": back says not now, the browser trip is left and taken again, then accepted', async () => {
  const { ann, ben } = await annAndBen();
  await postGig(ann, 'Fix the swing');
  await openNearbyGig(ben, 'Fix the swing');
  await ben.tap(/^Accept for \$/);
  await ben.answer('Accept this gig?', 'Accept');
  await backSaysNo(ben, 'Set up payouts first');
  await ben.back();
  await ben.sees('Gigs near you');

  await openNearbyGig(ben, 'Fix the swing');
  await ben.tap(/^Accept for \$/);
  await ben.answer('Accept this gig?', 'Accept');
  await ben.answer('Set up payouts first', 'Set up payouts');
  await ben.goTo('background');
  await finishPayoutSetup(ben);
  await ben.goTo('active');
  await ben.sees('Requester');
  await accept(ben);
  await ben.back();
  await ben.sees('Gigs near you');
});

test('a message with no signal, back out of the chat at once: told which gig, and the words are kept there only', async () => {
  const spot = somewhere();
  const ann = await newcomer(android('Ann'), spot);
  const ben = await newcomer(android('Ben', network), spot);
  await takenGig(ann, ben, 'Buy milk');
  await takenGig(ann, ben, 'Buy bread');
  await openMyGig(ben, 'Buy milk', 'Helping');
  await ben.tap('Chat with Ann');
  await chat(ben, 'Hello first');
  await ben.sees('Hello first');
  network.cut();
  await chat(ben, 'Which milk?');
  await ben.back();
  await ben.back();
  await ben.sees('Helping (2)');
  const told = await ben.answer('Message not sent');
  expect(told.message).toContain('Buy milk');
  network.restore();

  await openMyGig(ben, 'Buy bread', 'Helping');
  await ben.tap('Chat with Ann');
  await awhile(ben, 1);
  expect(ben.reads('Which milk?')).toBe(false);
  await ben.back();
  await ben.back();
  await openMyGig(ben, 'Buy milk', 'Helping');
  await ben.tap('Chat with Ann');
  await ben.sees('Which milk?');
  await ben.tap('send');
  await openMyGig(ann, 'Buy milk');
  await ann.tap('Chat with Ben');
  await ann.sees('Which milk?');
});

test('a half-written message survives back, another chat, and leaving the app for a while', async () => {
  const { ann, ben } = await annAndBen();
  await takenGig(ann, ben, 'Mind the cat');
  await takenGig(ann, ben, 'Mind the dog');
  await openMyGig(ben, 'Mind the cat', 'Helping');
  await ben.tap('Chat with Ann');
  await ben.type('Type a message', 'Where is the food');
  await ben.back();
  await ben.back();
  await ben.tap('Mind the dog');
  await ben.tap('Chat with Ann');
  await awhile(ben, 1);
  expect(ben.reads('Where is the food')).toBe(false);
  await ben.type('Type a message', 'Where is the lead');
  await ben.goTo('background');
  await ben.goTo('active');
  await ben.sees('Where is the lead');
  await ben.back();
  await ben.back();
  await ben.tap('Mind the cat');
  await ben.tap('Chat with Ann');
  await ben.sees('Where is the food');
});

test('report: back through each page of reasons sends nothing; then sent, slow, after they have left the gig', async () => {
  const { ann, ben } = await annAndBen();
  await postGig(ann, 'Sell me nothing');
  await openNearbyGig(ben, 'Sell me nothing');
  for (const deep of [0, 1, 2]) {
    await ben.tap('Report or block');
    await ben.answer('Options', 'Report');
    for (let page = 0; page < deep; page++) await ben.answer('Why are you reporting this?', 'More…');
    await ben.back();
    await awhile(ben, 1);
    expect(said(ben)).toEqual([]);
    await ben.sees('Requester');
  }

  await ben.tap('Report or block');
  await ben.answer('Options', 'Report');
  const release = await tapAndHold(ben, /^POST \/reports/, () => ben.answer('Why are you reporting this?', 'Harassment'));
  await ben.back();
  await ben.sees('Gigs near you');
  release();
  await ben.answer('Report sent');
  await ben.sees('Sell me nothing');
});

test('"Block" is slow and they back out: the list loses the gig and no extra screen is popped', async () => {
  const { ann, ben } = await annAndBen();
  await postGig(ann, 'Hold a ladder');
  await openNearbyGig(ben, 'Hold a ladder');
  const release = await tapAndHold(ben, /\/block$/, async () => {
    await ben.tap('Report or block');
    await backSaysNo(ben, 'Options', 'Report or block');
    await ben.answer('Options', 'Block user');
    await backSaysNo(ben, 'Block Ann?', 'Report or block');
    await ben.answer('Options', 'Block user');
    await ben.answer('Block Ann?', 'Block');
  });
  await ben.back();
  await ben.tap('Profile');
  const exits = ben.device.exits;
  release();
  await ben.answer('Blocked');
  await ben.sees('Unblock');
  await ben.back();
  await ben.sees('Gigs near you');
  await ben.pullToRefresh();
  await ben.doesNotSee('Hold a ladder');
  expect(ben.device.exits).toBe(exits);
});

test('"Mark as done" is slow, back to the list and out of the app: it happened once and both sides agree', async () => {
  const { ann, ben } = await annAndBen();
  await takenGig(ann, ben, 'Mow twice');
  await openMyGig(ben, 'Mow twice', 'Helping');
  const release = await tapAndHold(ben, /mark-done$/, async () => {
    await ben.tap('Mark as done');
    await backSaysNo(ben, 'Work finished?', 'Mark as done');
    await ben.answer('Work finished?', 'Mark as done');
  });
  await ben.back();
  await ben.back();
  await backOutOfTheApp(ben);
  release();
  await reopen(ben);
  expect(said(ben)).toEqual([]);
  await openMyGig(ben, 'Mow twice', 'Helping');
  await ben.sees('Waiting for confirmation');
  expect(ben.hasButton('Mark as done')).toBe(false);
  await ann.goHome();
  await openMyGig(ann, 'Mow twice');
  await ann.sees('Is the work done?');
});

test('"Confirm" is slow and they back out of the app: paid once, both wallets say so', async () => {
  const { ann, ben } = await annAndBen();
  await takenGig(ann, ben, 'Stack wood');
  const [gig] = await ben.myGigs();
  await ben.call('post', `/orders/${gig.id}/mark-done`);
  ann.putAway();
  await openMyGig(ann, 'Stack wood');
  const release = await tapAndHold(ann, /\/complete$/, async () => {
    await ann.tap("Confirm it's done");
    await ann.answer('Is the work done?', 'Complete');
  });
  await ann.back();
  await ann.back();
  await backOutOfTheApp(ann);
  release();
  await reopen(ann);
  expect(said(ann)).toEqual([]);
  await ann.tap('Wallet');
  await ann.sees('Paid: Stack wood');
  await ben.goHome();
  await ben.tap('Wallet');
  await ben.sees('Earned: Stack wood');
});

test('cancelling a taken gig: back never answers for them, on either phone, and the second ask ends it', async () => {
  const { ann, ben } = await annAndBen();
  await takenGig(ann, ben, 'Move a bed');
  await openMyGig(ann, 'Move a bed');
  await ann.tap('Cancel gig');
  await backSaysNo(ann, 'Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancel this gig?', 'Keep it');
  await ann.tap('Cancel gig');
  const release = await tapAndHold(ann, /\/cancel$/, () => ann.answer('Cancel this gig?', 'Cancel gig'));
  await ann.back();
  release();
  const told = await ann.answer('Cancellation requested');
  expect(told.message).toContain('Move a bed');

  await ben.goHome();
  await openMyGig(ben, 'Move a bed', 'Helping');
  await ben.tap('Agree to cancel');
  await backSaysNo(ben, 'Agree to cancel?', 'Agree to cancel');
  await ben.answer('Agree to cancel?', 'Back');
  await ben.sees('Cancellation requested');
  await ben.tap('Agree to cancel');
  await ben.answer('Agree to cancel?', 'Agree');
  await ben.sees('Cancelled');
  await ben.back();
  await ben.sees('Helping (1)');
  await openMyGig(ann, 'Move a bed');
  await ann.sees('Cancelled');
});

test('an edit saved on a slow day: back closes the form and the page; reopened it says the new words and edits again', async () => {
  const ann = await newcomer(android('Ann'));
  await postGig(ann, 'Old words');
  await openMyGig(ann, 'Old words');
  await ann.tap('Edit gig');
  await ann.type(TITLE_FIELD, 'New words');
  const release = await tapAndHold(ann, /^PUT \/orders\//, () => ann.tap('Save changes'));
  await ann.back();
  await ann.back();
  await ann.sees('Posted (1)');
  release();
  await awhile(ann);
  expect(said(ann)).toEqual([]);
  await openMyGig(ann, 'New words');
  await ann.tap('Edit gig');
  await ann.sees('New words');
  await ann.type(TITLE_FIELD, 'Newest words');
  await ann.tap('Save changes');
  await ann.savedChanges();
  await ann.sees('Newest words');
  await ann.doesNotSee(TITLE_FIELD);
});

test('back during "Create account" on a slow connection: they end up in the account or are told, not left guessing', async () => {
  const bo = android('Bo');
  bo.device.location = somewhere();
  await bo.openApp();
  await bo.tap('Create account');
  const email = emailFor('Bo');
  await bo.type('Name', 'Bo');
  await bo.type('Email', email);
  await bo.type('Password', PASSWORD);
  await bo.type('Confirm password', PASSWORD);
  const release = await tapAndHold(bo, /^POST \/auth\/register$/, () => bo.tap('Create account'));
  await bo.back();
  await bo.sees('New to PinGig?');
  release();
  await awhile(bo);

  const stillAtTheDoor = bo.reads('New to PinGig?');
  expect({ stillAtTheDoor, said: said(bo) }).not.toEqual({ stillAtTheDoor: true, said: [] });
});

test('a slow login, back pressed: the app is left, and opening it again is logged in and works', async () => {
  const email = emailFor('Cy');
  const cy = await newcomer(android('Cy'), somewhere(), email);
  await logOut(cy);
  await cy.back();
  expect(cy.device.exits).toBe(1);
  await cy.closeApp();
  await cy.openApp();
  const release = await tapAndHold(cy, /^POST \/auth\/login$/, () => logIn(cy, email));
  await backOutOfTheApp(cy);
  release();
  await cy.openApp();
  // Either still to be done, or done: never half
  if (cy.hasButton('Log in')) await logIn(cy, email);
  await cy.sees('Gigs near you');
  await postGig(cy, 'After a slow login');
});

test('forgot password, back while the code is being sent: the login screen stays usable', async () => {
  const email = emailFor('Di');
  const di = await newcomer(android('Di'), somewhere(), email);
  await logOut(di);
  await di.tap('Forgot password?');
  await di.type('Email', email);
  const release = await tapAndHold(di, /forgot-password$/, () => di.tap('Send code'));
  await di.back();
  await di.sees('New to PinGig?');
  release();
  await awhile(di);
  expect(said(di)).toEqual([]);
  await logIn(di, email);
  await di.sees('Gigs near you');
});

test('log out: back cannot answer it; afterwards back leaves, and the same person finds everything again', async () => {
  const email = emailFor('Ed');
  const ed = await newcomer(android('Ed'), somewhere(), email);
  await postGig(ed, 'Keep this one');
  await ed.tap('Profile');
  await ed.tap('Log out');
  await backSaysNo(ed, 'Log out?', 'Log out');
  await ed.answer('Log out?', 'Log out');
  await ed.sees('New to PinGig?');
  await backOutOfTheApp(ed);
  await ed.openApp();
  await ed.sees('New to PinGig?');
  await logIn(ed, email);
  await ed.sees('Gigs near you');
  await openMyGig(ed, 'Keep this one');
  await ed.back();
  await ed.back();
  await ed.sees('Gigs near you');
});

test('"Delete account" is slow and they press back: told it is deleted, and nothing of it is behind them', async () => {
  const flo = await newcomer(android('Flo'));
  await flo.tap('Profile');
  const release = await tapAndHold(flo, /^DELETE \/users\/me$/, async () => {
    await flo.tap('Delete account');
    await backSaysNo(flo, 'Delete account?', 'Delete account');
    await flo.answer('Delete account?', 'Delete');
  });
  await flo.back();
  await flo.sees('Gigs near you');
  release();
  await flo.answer('Account deleted');
  await flo.sees('New to PinGig?');
  await backOutOfTheApp(flo);
  await flo.openApp();
  await flo.sees('New to PinGig?');
});

test('the map: a pin opened, the gig read and accepted, back to the map, then back to the list and out', async () => {
  const { ann, ben } = await annAndBen();
  await setUpPayouts(ben);
  await paidGig(ann, 'Found on the map');
  await ben.tap('Map');
  await ben.sees(/^1 gig within/);
  await ben.tap(PIN);
  await ben.tap('Found on the map');
  await ben.sees('Requester');
  await accept(ben);
  await ben.back();
  await ben.sees(/^0 gigs within|^No gigs within/);
  expect(ben.reads('Found on the map')).toBe(false);
  await ben.back();
  await ben.sees('Gigs near you');
  await backOutOfTheApp(ben);
  await reopen(ben);
  await openMyGig(ben, 'Found on the map', 'Helping');
  await ben.sees('In progress');
});

test('"Set up payouts" on a slow day, back to the list and into a new gig: no browser over the words, later it opens', async () => {
  const gus = await newcomer(android('Gus'));
  await gus.tap('Wallet');
  const release = await tapAndHold(gus, /connect\/onboard$/, () => gus.tap('Set up payouts'));
  await gus.back();
  await gus.tap('Post a gig');
  await gus.type(TITLE_FIELD, 'Before the bank');
  release();
  await awhile(gus);
  expect(gus.device.openedLinks).toEqual([]);
  await gus.sees('Before the bank');
  await gus.back();
  await gus.tap('Wallet');
  await gus.tap(/^(Set up payouts|Update payout details)$/);
  await finishPayoutSetup(gus);
  await gus.leaveAndReturn();
  await gus.sees('Ready to receive payments');
});
