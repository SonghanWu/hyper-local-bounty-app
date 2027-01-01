/** Tapped something that asks the server, and didn't wait: what the late answer does to what they are doing now. */
import { Network, phoneFor, ServerTrouble, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  fillInGig,
  finishPayoutSetup,
  newcomer,
  openMyGig,
  openNearbyGig,
  PASSWORD,
  postGig,
  somewhere,
} from './support/people';

const TITLE_FIELD = 'What do you need done?';

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

/** Ann posts and Bo helps, side by side, both on connections that can be held up. */
async function annAndBo() {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', server), spot);
  const bo = await newcomer(phoneFor('Bo', server), spot);
  return { ann, bo };
}

/** Bank details added, so that "Accept" goes straight through. */
async function payoutsReady(phone: Phone) {
  const { url } = await phone.call('post', '/payments/connect/onboard');
  phone.device.openedLinks.push(url);
  await finishPayoutSetup(phone);
}

/** A gig Ann posted and Bo took; both are back on their first tab. */
async function takenGig(ann: Phone, bo: Phone, title: string) {
  await postGig(ann, title);
  await openNearbyGig(bo, title);
  await accept(bo);
  await ann.goHome();
  await bo.goHome();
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

/** Long enough for whatever an answer sets off to show. */
async function awhile(phone: Phone, seconds = 3) {
  for (let i = 0; i < seconds * 10; i++) await phone.rest();
}

const said = (phone: Phone) => phone.device.dialogs.map((d) => `${d.title}: ${d.message ?? ''}`);

/** Anything said now about the gig they left has to say which gig it means. */
const unnamed = (phone: Phone, title: string) => said(phone).filter((words) => !words.includes(title));

test('"Accept", then off to read another gig: what comes back is not taken to be about that one', async () => {
  const { ann, bo } = await annAndBo();
  await postGig(ann, 'Mow the lawn');
  await postGig(ann, 'Paint the fence');
  await payoutsReady(bo);
  await openNearbyGig(bo, 'Mow the lawn');
  const release = await tapAndHold(bo, /\/accept$/, async () => {
    await bo.tap(/^Accept for \$/);
    await bo.answer('Accept this gig?', 'Accept');
  });
  await bo.goBack();
  await openNearbyGig(bo, 'Paint the fence');
  release();
  await awhile(bo);

  expect(bo.reads('Paint the fence')).toBe(true);
  expect(bo.hasButton(/^Accept for \$/)).toBe(true);
  expect(unnamed(bo, 'Mow the lawn')).toEqual([]);
  bo.putAway();
  await bo.goHome();
  await openMyGig(bo, 'Mow the lawn', 'Helping');
  await bo.sees('In progress');
});

test('"Accept" on a gig just cancelled, then a tapped notification about another: the refusal is not pinned on it', async () => {
  const { ann, bo } = await annAndBo();
  await postGig(ann, 'Rake leaves');
  await postGig(ann, 'Wash the car');
  const wash = (await ann.myGigs()).find((gig) => gig.title === 'Wash the car')!;
  const rake = (await ann.myGigs()).find((gig) => gig.title === 'Rake leaves')!;
  await payoutsReady(bo);
  await openNearbyGig(bo, 'Rake leaves');
  await ann.call('post', `/orders/${rake.id}/cancel`);
  const release = await tapAndHold(bo, /\/accept$/, async () => {
    await bo.tap(/^Accept for \$/);
    await bo.answer('Accept this gig?', 'Accept');
  });
  bo.device.tapNotification(wash.id);
  await bo.sees('Wash the car');
  const spinning = !bo.buttons().some((label) => /^Accept for \$/.test(label));
  release();
  await awhile(bo);

  expect(bo.reads('Wash the car')).toBe(true);
  expect({ spinning, saidAboutNoGigByName: unnamed(bo, 'Rake leaves') }).toEqual({
    spinning: false,
    saidAboutNoGigByName: [],
  });
});

test('"Pay", then back and reading another gig: no card sheet comes up over it', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  ann.device.card = 'cancel';
  for (const title of ['Fix the gate', 'Feed the cat']) {
    await fillInGig(ann, title);
    await ann.answer('Payment needed');
  }
  await openMyGig(ann, 'Fix the gate');
  ann.device.card = 'pay';
  const release = await tapAndHold(ann, /payment-sheet$/, () => ann.tap(/^Pay /));
  await ann.goBack();
  await openMyGig(ann, 'Feed the cat');
  const sheets = ann.device.sheetsShown;
  release();
  await awhile(ann);

  expect(ann.device.sheetsShown).toBe(sheets);
});

test('"Pay" is slow, so back and paying another gig: that one hears how its sheet ended', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  ann.device.card = 'cancel';
  for (const title of ['Fix the gate', 'Feed the cat']) {
    await fillInGig(ann, title);
    await ann.answer('Payment needed');
  }
  await openMyGig(ann, 'Fix the gate');
  const release = await tapAndHold(ann, /payment-sheet$/, () => ann.tap(/^Pay /));
  await ann.goBack();
  await openMyGig(ann, 'Feed the cat');
  ann.device.card = 'wait';
  const sheets = ann.device.sheetsShown;
  await ann.tap(/^Pay /);
  for (let i = 0; i < 20 && ann.device.sheetsShown === sheets; i++) await ann.rest();
  release();
  await awhile(ann);

  expect(ann.device.closeSheet).toBeDefined();
  ann.device.closeSheet!();
  ann.device.card = 'pay';
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.sees('Feed the cat');
});

test('"Pay" seems stuck, so back, in again and pay: the card is asked for once', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  ann.device.card = 'cancel';
  await fillInGig(ann, 'Fix the gate');
  await ann.answer('Payment needed');
  await openMyGig(ann, 'Fix the gate');
  ann.device.card = 'pay';
  const sheets = ann.device.sheetsShown;
  const release = await tapAndHold(ann, /payment-sheet$/, () => ann.tap(/^Pay /));
  await ann.goBack();
  await openMyGig(ann, 'Fix the gate');
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  release();
  await awhile(ann);

  expect(ann.device.sheetsShown).toBe(sheets + 1);
  expect(said(ann)).toEqual([]);
  await ann.sees('Open');
});

test('"Pay" fails after they have gone on: the pop-up says which gig it was', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  ann.device.card = 'cancel';
  for (const title of ['Fix the gate', 'Feed the cat']) {
    await fillInGig(ann, title);
    await ann.answer('Payment needed');
  }
  await openMyGig(ann, 'Fix the gate');
  let fail!: () => void;
  server.on(/payment-sheet$/, { status: 502, afterDoingIt: true, until: new Promise<void>((resolve) => (fail = resolve)) });
  await ann.tap(/^Pay /);
  await ann.goBack();
  await openMyGig(ann, 'Feed the cat');
  fail();

  expect((await ann.answer('Payment failed')).message).toContain('Fix the gate');
});

test('an old load of the wallet failing after a newer one has shown it says nothing', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  let fail!: () => void;
  server.on(/wallet\/balance$/, { status: 502, afterDoingIt: true, until: new Promise<void>((resolve) => (fail = resolve)) });
  const before = server.hits;
  await ann.tap('Wallet');
  await ann.until(() => server.hits > before, 'for the wallet to be asked');
  await ann.tap('Nearby');
  await ann.tap('Wallet');
  await ann.sees('No payments yet');
  fail();
  await awhile(ann);

  expect(said(ann)).toEqual([]);
});

test('posting is slow, the form closed and a chat opened: no card sheet over the chat, the words stay', async () => {
  const { ann, bo } = await annAndBo();
  await takenGig(ann, bo, 'Walk the dog');
  ann.device.card = 'pay';
  const sheets = ann.device.sheetsShown;
  const release = await tapAndHold(ann, /^POST \/orders$/, () => fillInGig(ann, 'Water plants'));
  await ann.tap('Close');
  await openMyGig(ann, 'Walk the dog');
  await ann.tap('Chat with Bo');
  await ann.type('Type a message', 'The lead is by the');
  release();
  await awhile(ann);

  expect(ann.reads('The lead is by the')).toBe(true);
  expect(ann.device.sheetsShown).toBe(sheets);
});

test('a new password saved, then straight on to a new gig: still logged in, the gig still typed', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  await ann.tap('Profile');
  await ann.tap('Change password');
  await ann.type('Current password', PASSWORD);
  await ann.type('New password', 'Rainy456day');
  await ann.type('Confirm new password', 'Rainy456day');
  const release = await tapAndHold(ann, /^PATCH \/users\/me$/, () => ann.tap('Save changes'));
  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  await ann.type(TITLE_FIELD, 'Half a thought');
  // The server hangs up on the old login at once; the app looks two seconds later
  await awhile(ann, 4);
  release();
  await awhile(ann);

  expect(said(ann)).not.toContainEqual(expect.stringContaining('Please log in again'));
  expect(ann.reads('Half a thought')).toBe(true);
});

test('"Delete account" is slow and they look around meanwhile: they are told it was deleted', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  await ann.tap('Profile');
  const release = await tapAndHold(ann, /^DELETE \/users\/me$/, async () => {
    await ann.tap('Delete account');
    await ann.answer('Delete account?', 'Delete');
  });
  await ann.tap('My gigs');
  await awhile(ann, 4);
  release();
  await awhile(ann);

  await ann.sees('New to PinGig?');
  expect(said(ann)).toEqual([expect.stringContaining('Account deleted')]);
});

test('a name saved, another tab, back and typing a new one: the late answer, or none, leaves it typed', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  await ann.tap('Profile');
  await ann.type('Name', 'Annie');
  let release = await tapAndHold(ann, /^PATCH \/users\/me$/, () => ann.tap('Save changes'));
  await ann.tap('Wallet');
  await ann.tap('Profile');
  await ann.type('Name', 'Annabel');
  release();
  await ann.answer('Changes saved');
  expect(ann.reads('Annabel')).toBe(true);

  release = await tapAndHold(ann, /^PATCH \/users\/me$/, () => ann.tap('Save changes'));
  await ann.tap('My gigs');
  await server.restart(300);
  await ann.answer('Could not save your changes');
  await ann.tap('Profile');
  await ann.sees('Annabel');
  await ann.tap('Save changes');
  await ann.answer('Changes saved');
  expect((await ann.call('get', '/users/me')).user.name).toBe('Annabel');
});

test('an edit whose answer is lost while another gig is being edited: the pop-up is not taken for that one', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  await postGig(ann, 'Sweep the path');
  await postGig(ann, 'Clear the gutter');
  await openMyGig(ann, 'Sweep the path');
  await ann.tap('Edit gig');
  await ann.type(TITLE_FIELD, 'Sweep both paths');
  await tapAndHold(ann, /^PUT \/orders\//, () => ann.tap('Save changes'));
  await ann.tap('Close');
  await ann.goBack();
  await openMyGig(ann, 'Clear the gutter');
  await ann.tap('Edit gig');
  await ann.type(TITLE_FIELD, 'Clear both gutters');
  await server.restart(300);
  await awhile(ann);

  expect(ann.reads('Clear both gutters')).toBe(true);
  expect(unnamed(ann, 'Sweep')).toEqual([]);
});

test('"Cancel gig", then back to another gig: nothing says that one was cancelled', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  await postGig(ann, 'Move a sofa');
  await postGig(ann, 'Hang a shelf');
  await openMyGig(ann, 'Move a sofa');
  const release = await tapAndHold(ann, /\/cancel$/, async () => {
    await ann.tap('Cancel gig');
    await ann.answer('Cancel this gig?', 'Cancel gig');
  });
  await ann.goBack();
  await openMyGig(ann, 'Hang a shelf');
  release();
  await awhile(ann);

  expect(ann.reads('Hang a shelf')).toBe(true);
  expect(ann.hasButton('Cancel gig')).toBe(true);
  expect(unnamed(ann, 'Move a sofa')).toEqual([]);
});

test('"Mark as done", then writing in the chat: the words and the chat stay, and the page is right afterwards', async () => {
  const { ann, bo } = await annAndBo();
  await takenGig(ann, bo, 'Carry boxes');
  await openMyGig(bo, 'Carry boxes', 'Helping');
  const release = await tapAndHold(bo, /mark-done$/, async () => {
    await bo.tap('Mark as done');
    await bo.answer('Work finished?', 'Mark as done');
  });
  await bo.tap('Chat with Ann');
  await bo.type('Type a message', 'All boxes are in the');
  release();
  await awhile(bo);

  expect(bo.reads('All boxes are in the')).toBe(true);
  expect(said(bo)).toEqual([]);
  await bo.goBack();
  await bo.sees('Waiting for confirmation');
  expect(bo.hasButton('Mark as done')).toBe(false);
});

test('"Confirm", then away and into the gig again: completed once, and nothing left to press', async () => {
  const { ann, bo } = await annAndBo();
  await takenGig(ann, bo, 'Trim the hedge');
  const [gig] = await bo.myGigs();
  await bo.call('post', `/orders/${gig.id}/mark-done`);
  ann.putAway();
  await openMyGig(ann, 'Trim the hedge');
  const release = await tapAndHold(ann, /\/complete$/, async () => {
    await ann.tap("Confirm it's done");
    await ann.answer('Is the work done?', 'Complete');
  });
  ann.putAway();
  await ann.goBack();
  await openMyGig(ann, 'Trim the hedge');
  await ann.sees('Completed');
  expect(ann.hasButton("Confirm it's done")).toBe(false);
  release();
  await ann.answer('Gig completed');
  await awhile(ann);

  expect(said(ann)).toEqual([]);
  await ann.goHome();
  await ann.tap('Wallet');
  await ann.sees('Paid: Trim the hedge');
});

test('"Report problem", "Agree to cancel", then a new gig half typed: the form is left alone and both took effect', async () => {
  const { ann, bo } = await annAndBo();
  await takenGig(ann, bo, 'Fix the tap');
  await takenGig(ann, bo, 'Fix the light');
  const tap = (await bo.myGigs()).find((gig) => gig.title === 'Fix the tap')!;
  const light = (await bo.myGigs()).find((gig) => gig.title === 'Fix the light')!;
  await bo.call('post', `/orders/${tap.id}/mark-done`);
  await ann.call('post', `/orders/${light.id}/cancel`);
  ann.putAway();
  bo.putAway();

  await openMyGig(ann, 'Fix the tap');
  const report = await tapAndHold(ann, /dispute$/, async () => {
    await ann.tap('Report a problem');
    await ann.answer('Report a problem?', 'Report problem');
  });
  await ann.goBack();
  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  await ann.type(TITLE_FIELD, 'Fix the door');

  await openMyGig(bo, 'Fix the light', 'Helping');
  const agree = await tapAndHold(bo, /approve$/, async () => {
    await bo.tap('Agree to cancel');
    await bo.answer('Agree to cancel?', 'Agree');
  });
  await bo.goBack();
  await bo.tap('Nearby');
  await bo.tap('Post a gig');
  await bo.type(TITLE_FIELD, 'My own errand');
  ann.putAway();
  bo.putAway();
  report();
  agree();
  await awhile(ann);

  expect(ann.reads('Fix the door')).toBe(true);
  expect(bo.reads('My own errand')).toBe(true);
  expect([...said(ann), ...said(bo)]).toEqual([]);
  await ann.tap('Close');
  await openMyGig(ann, 'Fix the tap');
  await ann.sees('Problem reported');
  await bo.tap('Close');
  await openMyGig(bo, 'Fix the light', 'Helping');
  await bo.sees('Cancelled');
});

test('"Set up payouts" is slow and they start a new gig: the browser does not open over the form', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  await ann.tap('Wallet');
  const release = await tapAndHold(ann, /connect\/onboard$/, () => ann.tap('Set up payouts'));
  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  await ann.type(TITLE_FIELD, 'Shovel snow');
  release();
  await awhile(ann);

  expect(ann.reads('Shovel snow')).toBe(true);
  expect(ann.device.openedLinks).toEqual([]);
});

test('"Block", then on to editing another gig: the late "Blocked" does not close what they are typing', async () => {
  const { ann, bo } = await annAndBo();
  await takenGig(ann, bo, 'Assemble a desk');
  await postGig(ann, 'Assemble a chair');
  await openMyGig(ann, 'Assemble a desk');
  const release = await tapAndHold(ann, /\/block$/, async () => {
    await ann.tap('Report or block');
    await ann.answer('Options', 'Block user');
    await ann.answer('Block Bo?', 'Block');
  });
  await ann.goBack();
  await openMyGig(ann, 'Assemble a chair');
  await ann.tap('Edit gig');
  await ann.type(TITLE_FIELD, 'Assemble two chairs');
  release();
  await ann.answer('Blocked');
  await awhile(ann);

  expect(ann.reads('Assemble two chairs')).toBe(true);
});

test('a report sent and a message refused late, both while in another chat: each says what it is about', async () => {
  const network = await Network.start();
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', server), spot);
  const bo = await newcomer(phoneFor('Bo', network), spot);
  await takenGig(ann, bo, 'Bake a cake');
  await takenGig(ann, bo, 'Buy candles');

  await openMyGig(bo, 'Bake a cake', 'Helping');
  const release = await tapAndHold(ann, /^POST \/reports$/, async () => {
    await openMyGig(ann, 'Bake a cake');
    await ann.tap('Report or block');
    await ann.answer('Options', 'Report');
    await ann.answer('Why are you reporting this?', 'Harassment');
  });
  await ann.goHome();
  await openMyGig(ann, 'Buy candles');
  await ann.tap('Chat with Bo');
  await ann.type('Type a message', 'Six candles');
  release();
  await ann.answer('Report sent');
  expect(ann.reads('Six candles')).toBe(true);

  await bo.tap('Chat with Ann');
  await chat(bo, 'Ready at noon');
  await bo.sees('Ready at noon');
  network.delayMs = 1500;
  const [cake] = (await ann.myGigs()).filter((gig) => gig.title === 'Bake a cake');
  await ann.call('post', `/users/${cake.helperId}/block`);
  await chat(bo, 'Or at one');
  await bo.goBack();
  await bo.goHome();
  await openMyGig(bo, 'Buy candles', 'Helping');
  const refusal = await bo.answer('Message not sent');
  expect(refusal.message).toContain('Bake a cake');
  network.stop();
});

test('the distance changed and a pull to refresh before the answers: the list is the last one asked for, no spinner left', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const bo = await newcomer(phoneFor('Bo', server), { ...spot, latitude: spot.latitude + 0.03 });
  await postGig(ann, 'Far errand');

  const release = await tapAndHold(bo, /orders\/nearby.*radius=5000/, () => bo.tap('5 km'));
  await bo.tap('500 m');
  await bo.sees('No gigs within 500 m');
  release();
  await awhile(bo, 2);
  expect(bo.reads('Far errand')).toBe(false);
  expect(bo.reads('No gigs within 500 m')).toBe(true);

  await tapAndHold(bo, /orders\/nearby/, () => bo.pullToRefresh());
  await bo.tap('Post a gig');
  await bo.type(TITLE_FIELD, 'Mind the baby');
  await server.restart(300);
  await awhile(bo);
  expect(bo.reads('Mind the baby')).toBe(true);
  expect(said(bo)).toEqual([]);
  await bo.tap('Close');
  await bo.tap('5 km');
  await bo.sees('Far errand');
});

test('"Send a new code", skipped before the answer, and a gig started: the form is left alone', async () => {
  const ann = phoneFor('Ann', server);
  ann.device.location = somewhere();
  await ann.openApp();
  const email = emailFor('Ann', 'example.com');
  await ann.tap('Create account');
  await ann.type('Name', 'Ann');
  await ann.type('Email', email);
  await ann.type('Password', PASSWORD);
  await ann.type('Confirm password', PASSWORD);
  await ann.tap('Create account');
  await ann.sees('Check your email');
  const release = await tapAndHold(ann, /resend-verification$/, () => ann.tap('Send a new code'));
  await ann.tap("I'll do this later");
  await ann.tap('Post a gig');
  await ann.type(TITLE_FIELD, 'Lift a crate');
  release();
  await awhile(ann);

  expect(ann.reads('Lift a crate')).toBe(true);
  expect(ann.reads('Check your email')).toBe(false);
});
