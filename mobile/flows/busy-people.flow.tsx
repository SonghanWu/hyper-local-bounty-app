/** A few people with much going on at once: after each step both phones must say what the server does. */
import { database, phoneFor, ServerTrouble, stripeEvent, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  fillInGig,
  newcomer,
  openMyGig,
  openNearbyGig,
  PASSWORD,
  postGig,
  somewhere,
} from './support/people';

const TITLE_FIELD = 'What do you need done?';
const LABEL: Record<string, string> = {
  PENDING: 'Open',
  ACCEPTED: 'In progress',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
};

/** The counts and rows of both of My gigs' tabs, against the server. */
async function listsAreTrue(phone: Phone) {
  await phone.goHome();
  await phone.tap('My gigs');
  await phone.pullToRefresh();
  const gigs = await phone.myGigs();
  for (const [tab, role] of [['Posted', 'requester'], ['Helping', 'helper']] as const) {
    const mine = gigs.filter((gig) => gig[role]?.name === phone.owner);
    await phone.tap(`${tab} (${mine.length})`);
    for (const gig of mine) await phone.sees(gig.title);
  }
  await phone.goHome();
}

async function pageSays(phone: Phone, title: string, tab: 'Posted' | 'Helping', words: string) {
  await phone.goHome();
  await openMyGig(phone, title, tab);
  await phone.sees(words);
}

const serverSays = async (phone: Phone, title: string) =>
  (await phone.myGigs()).filter((gig) => gig.title === title).map((gig) => LABEL[gig.status]);

/** Bank details added, so that "Accept" goes straight through. */
async function payoutsReady(phone: Phone) {
  const { url } = await phone.call('post', '/payments/connect/onboard');
  const account = url.split('/').pop()!;
  await stripeEvent('account.updated', { id: account, payouts_enabled: true });
  return account;
}

async function people<const Names extends string[]>(...names: Names) {
  const spot = somewhere();
  const phones: Phone[] = [];
  for (const name of names) phones.push(await newcomer(phoneFor(name), spot));
  return phones as { [K in keyof Names]: Phone };
}

async function take(helper: Phone, title: string) {
  await helper.goHome();
  await openNearbyGig(helper, title);
  await accept(helper);
  await helper.goHome();
}

async function markDone(helper: Phone, title: string) {
  await helper.goHome();
  await openMyGig(helper, title, 'Helping');
  await helper.tap('Mark as done');
  await helper.answer('Work finished?', 'Mark as done');
  await helper.sees('Waiting for confirmation');
}

async function confirm(requester: Phone, title: string) {
  await requester.goHome();
  await openMyGig(requester, title);
  await requester.tap("Confirm it's done");
  await requester.answer('Is the work done?', 'Complete');
  await requester.answer('Gig completed');
}

async function cancel(phone: Phone, title: string, tab: 'Posted' | 'Helping' = 'Posted') {
  const [question, button, after] =
    tab === 'Posted'
      ? ['Cancel this gig?', 'Cancel gig', 'Gig cancelled']
      : ['Drop out of this gig?', 'Drop out', 'You dropped out'];
  await phone.goHome();
  await openMyGig(phone, title, tab);
  await phone.tap('Cancel gig');
  await phone.answer(question, button);
  return after;
}

test('A helper with three gigs at once: each is chatted about, one finished, one disputed, one dropped', async () => {
  const [ann, cat, bo] = await people('Ann', 'Cat', 'Bo');
  await postGig(ann, 'Wash the van', '20');
  await postGig(ann, 'Rake the leaves', '30');
  await postGig(cat, 'Walk the dog', '40');
  await payoutsReady(bo);
  const gigs = [[ann, 'Wash the van'], [ann, 'Rake the leaves'], [cat, 'Walk the dog']] as const;
  for (const [, title] of gigs) await take(bo, title);

  for (const [requester, title] of gigs) {
    await pageSays(bo, title, 'Helping', 'In progress');
    await bo.tap(`Chat with ${requester.owner}`);
    await chat(bo, `On my way: ${title}`);
    await bo.sees(`On my way: ${title}`);
    await pageSays(requester, title, 'Posted', 'In progress');
    await requester.tap('Chat with Bo');
    await requester.sees(`On my way: ${title}`);
    for (const [, other] of gigs.filter(([, other]) => other !== title)) {
      await requester.doesNotSee(`On my way: ${other}`);
    }
  }

  await markDone(bo, 'Wash the van');
  await confirm(ann, 'Wash the van');
  await markDone(bo, 'Rake the leaves');
  await pageSays(ann, 'Rake the leaves', 'Posted', 'Is the work done?');
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ann.sees('Problem reported');
  const after = await cancel(bo, 'Walk the dog', 'Helping');
  await bo.answer(after);

  for (const phone of [ann, cat, bo]) await listsAreTrue(phone);
  expect(await serverSays(bo, 'Walk the dog')).toEqual([]);
  expect(await serverSays(cat, 'Walk the dog')).toEqual(['Open']);
  await pageSays(cat, 'Walk the dog', 'Posted', 'Open');
  await cat.doesNotSee('Chat with Bo');
  await pageSays(bo, 'Rake the leaves', 'Helping', 'Problem reported');
  await bo.goHome();
  await bo.tap('Wallet');
  await bo.sees('Earned: Wash the van');
  await bo.sees('+$17.00');
  await bo.doesNotSee('Earned: Rake the leaves');
  await bo.doesNotSee('Earned: Walk the dog');
});

test('Four gigs posted back to back: one reworded, one cancelled open, one cancelled once taken and put up again', async () => {
  const [ann, bo] = await people('Ann', 'Bo');
  for (const title of ['Gig one', 'Gig two', 'Gig three', 'Gig four']) await postGig(ann, title);
  await payoutsReady(bo);
  await listsAreTrue(ann);

  await openMyGig(ann, 'Gig one');
  await ann.tap('Edit gig');
  await ann.type(TITLE_FIELD, 'Gig one, reworded');
  await ann.tap('Save changes');
  await ann.savedChanges();
  await ann.sees('Gig one, reworded');

  await ann.answer(await cancel(ann, 'Gig two'));
  await take(bo, 'Gig three');
  await ann.goHome();
  // Once taken, the helper has to agree
  await cancel(ann, 'Gig three');
  await ann.answer('Cancellation requested');
  await pageSays(bo, 'Gig three', 'Helping', 'In progress');
  await bo.tap('Agree to cancel');
  await bo.answer('Agree to cancel?', 'Agree');
  await bo.sees('Cancelled');
  await pageSays(ann, 'Gig three', 'Posted', 'Cancelled');

  // Paid and refunded, so the same is asked for in a new gig
  expect(ann.hasButton('Edit and reopen')).toBe(false);
  await ann.goHome();
  await postGig(ann, 'Gig three');

  await listsAreTrue(ann);
  await listsAreTrue(bo);
  expect(await serverSays(ann, 'Gig two')).toEqual(['Cancelled']);
  expect((await serverSays(ann, 'Gig three')).sort()).toEqual(['Cancelled', 'Open']);
  await bo.tap('Nearby');
  await bo.pullToRefresh();
  for (const title of ['Gig one, reworded', 'Gig three', 'Gig four']) await bo.sees(title);
  await bo.doesNotSee('Gig two');
});

test('Requester and helper in the same hour, with the same person: buttons and wallets keep to their gig', async () => {
  const [ann, bo] = await people('Ann', 'Bo');
  await payoutsReady(ann);
  await payoutsReady(bo);
  await postGig(ann, 'Hang a shelf', '20');
  await postGig(bo, 'Feed the cat', '50');
  await take(bo, 'Hang a shelf');
  await ann.goHome();
  await take(ann, 'Feed the cat');

  await pageSays(ann, 'Hang a shelf', 'Posted', 'In progress');
  expect(ann.hasButton('Mark as done')).toBe(false);
  await pageSays(ann, 'Feed the cat', 'Helping', 'In progress');
  expect(ann.hasButton('Mark as done')).toBe(true);
  await markDone(bo, 'Hang a shelf');
  await markDone(ann, 'Feed the cat');
  await confirm(ann, 'Hang a shelf');
  await confirm(bo, 'Feed the cat');

  for (const [phone, earned, paid, sum] of [
    [ann, 'Feed the cat', 'Hang a shelf', '+$42.50'],
    [bo, 'Hang a shelf', 'Feed the cat', '+$17.00'],
  ] as const) {
    await listsAreTrue(phone);
    await phone.tap('Wallet');
    await phone.sees(`Earned: ${earned}`);
    await phone.sees(`Paid: ${paid}`);
    await phone.sees(sum);
  }
});

test('Two gigs with one title stay two gigs', async () => {
  const [ann, bo] = await people('Ann', 'Bo');
  await postGig(ann, 'Carry a box', '20');
  await postGig(ann, 'Carry a box', '30');
  await payoutsReady(bo);
  await bo.tap('Nearby');
  await bo.pullToRefresh();
  await bo.tap(/\$30/);
  await accept(bo);
  await listsAreTrue(ann);
  await listsAreTrue(bo);

  expect((await serverSays(ann, 'Carry a box')).sort()).toEqual(['In progress', 'Open']);
  const rewards = (await bo.myGigs()).map((gig) => Number(gig.rewardAmount));
  expect(rewards).toEqual([30]);
  await openMyGig(bo, 'Carry a box', 'Helping');
  await bo.sees('$30');
  await bo.sees('In progress');
});

test("A helper's message is tapped while the next gig is half written: nothing typed is lost", async () => {
  const [ann, bo] = await people('Ann', 'Bo');
  await postGig(ann, 'Fix the gate');
  await payoutsReady(bo);
  await take(bo, 'Fix the gate');
  await openMyGig(bo, 'Fix the gate', 'Helping');
  await bo.tap('Chat with Ann');
  await chat(bo, 'Which gate?');
  await bo.sees('Which gate?');

  await ann.goHome();
  await ann.tap('Post a gig');
  await ann.type(TITLE_FIELD, 'Half written');
  await ann.type('Reward in dollars', '35');
  const id = (await ann.myGigs())[0].id;
  ann.device.tapNotification({ orderId: id, type: 'NEW_MESSAGE' });
  for (let i = 0; i < 8; i++) await ann.rest();
  await ann.tap('Close');
  await ann.tap('Chat with Bo');
  await ann.sees('Which gate?');
  await ann.goHome();
  await ann.tap('Post a gig');
  await ann.sees('Half written');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  await listsAreTrue(ann);
  expect(await serverSays(ann, 'Half written')).toEqual(['Open']);
  expect(Number((await ann.myGigs()).find((gig) => gig.title === 'Half written')!.rewardAmount)).toBe(35);
});

test('Stripe stops letting money be sent: the Wallet and "Accept" say the same', async () => {
  const [ann, bo] = await people('Ann', 'Bo');
  await postGig(ann, 'Clear the gutter');
  const account = await payoutsReady(bo);
  await bo.tap('Wallet');
  await bo.sees('Ready to receive payments');

  const off = { id: account, payouts_enabled: true, capabilities: { transfers: 'inactive' } };
  await stripeEvent('account.updated', off);
  await bo.pullToRefresh();
  await bo.sees('Payouts on hold at Stripe');
  await bo.doesNotSee('Ready to receive payments');
  await openNearbyGig(bo, 'Clear the gutter');
  await bo.tap(/^Accept for \$/);
  await bo.answer('Accept this gig?', 'Accept');
  await bo.answer('Payouts on hold at Stripe', 'Not now');
  expect(await serverSays(ann, 'Clear the gutter')).toEqual(['Open']);

  await stripeEvent('account.updated', { ...off, capabilities: { transfers: 'active' } });
  await accept(bo);
  await listsAreTrue(bo);
  expect(await serverSays(ann, 'Clear the gutter')).toEqual(['In progress']);
});

test('Posting with an unverified email, answered after they have gone to the Wallet: the words say which gig', async () => {
  const server = await ServerTrouble.start();
  try {
    const eve = phoneFor('Eve', server);
    eve.device.location = somewhere();
    await eve.openApp();
    await eve.tap('Create account');
    await eve.type('Name', 'Eve');
    await eve.type('Email', emailFor('Eve', 'example.org'));
    await eve.type('Password', PASSWORD);
    await eve.type('Confirm password', PASSWORD);
    await eve.tap('Create account');
    await eve.tap("I'll do this later");
    await eve.sees('Gigs near you');
    const release = server.hold(/\/orders$/);
    const before = server.hits;
    await fillInGig(eve, 'Water the plants');
    for (let i = 0; i < 100 && server.hits === before; i++) await eve.rest();
    await eve.tap('Close');
    await eve.tap('Wallet');
    release();

    const said = await eve.answer('Verify your email first', 'Go to Nearby');
    expect(said.message).toBe(
      `About "Water the plants": it isn't posted yet. Verify your email address, then post it again.`,
    );
    await eve.sees('Gigs near you');
    expect((await eve.call('get', '/orders/my-orders')).orders).toEqual([]);
  } finally {
    await server.stop();
  }
});
