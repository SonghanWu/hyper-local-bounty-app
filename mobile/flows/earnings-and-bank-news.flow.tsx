/**
 * Money over months, and the bank's news while both people are looking: what
 * the gig page, the chat, the pop-ups and the wallet say at each moment.
 */
import { database, stripeEvent, type Phone } from './support';
import { accept, chat, neighbours, openMyGig, openNearbyGig } from './support/people';
import { finishedGig, paidGig, setUpPayouts } from './support/seed';

async function pair() {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  return [ann, ben] as const;
}

const paymentOf = async (ann: Phone, id: string) => (await ann.myGigs()).find((g) => g.id === id)!.paymentIntentId;

/** Both on the gig's page: Ann's as requester, Ben's as helper. */
async function bothOnPage(ann: Phone, ben: Phone, title: string) {
  const id = await paidGig(ann, title, 40);
  await ben.call('post', `/orders/${id}/accept`);
  await openMyGig(ann, title);
  await openMyGig(ben, title, 'Helping');
  return { id, payment: await paymentOf(ann, id) };
}

const moneyButtons = ['Cancel gig', "Confirm it's done", 'Mark as done', 'Report a problem', 'Agree to cancel', /^Pay /, 'Edit gig', 'Edit and reopen'];
const offered = (phone: Phone) => moneyButtons.filter((label) => phone.hasButton(label)).map(String);

/** The wallet as [line, amount] pairs, newest first. */
async function wallet(phone: Phone, someLine: string) {
  await phone.goHome();
  await phone.tap('Wallet');
  await phone.sees(someLine);
  // A long wallet is drawn as one scrolls
  for (let y = 350; y <= 2_800; y += 350) await phone.scrollTo(y);
  const rows: Array<[string, number]> = [];
  let title = '';
  for (const line of phone.lines()) {
    if (/^(Paid|Refunded|Earned|Taken|On hold)\b/.test(line)) title = line;
    const amount = line.match(/^([+−])\$(\d+)\.(\d\d)$/);
    if (amount) rows.push([title, (amount[1] === '+' ? 1 : -1) * (Number(amount[2]) * 100 + Number(amount[3]))]);
  }
  return rows;
}
const total = (rows: Array<[string, number]>) => rows.reduce((sum, [, cents]) => sum + cents, 0);

async function chargeback(ann: Phone, id: string, status?: 'won' | 'lost') {
  const object = { id: `dp_${id}`, payment_intent: await paymentOf(ann, id), ...(status ? { status } : {}) };
  await stripeEvent(status ? 'charge.dispute.closed' : 'charge.dispute.created', object);
}

test('thirty-two gigs over two months, with cents: both wallets add up to the cent', async () => {
  const [ann, ben] = await pair();
  // $10.01, $13.38, $16.75 …: cents that round both ways after the 15% fee
  const rewards = Array.from({ length: 32 }, (_, i) => 1001 + i * 337);
  for (const [i, cents] of rewards.entries()) {
    const id = await finishedGig(ann, ben, `Job ${i + 1}`, cents / 100);
    // The first half a month and more ago
    if (i < 16) {
      database(
        `UPDATE orders SET "createdAt" = "createdAt" - interval '40 days', "completedAt" = "completedAt" - interval '40 days' WHERE id = $1`,
        [id],
      );
    }
  }
  const net = (cents: number) => cents - Math.round((cents * 15) / 100);
  const earned = await wallet(ben, 'Earned: Job 32');
  expect(earned).toHaveLength(32);
  for (const [i, cents] of rewards.entries()) expect(earned).toContainEqual([`Earned: Job ${i + 1}`, net(cents)]);
  expect(total(earned)).toBe(rewards.reduce((sum, c) => sum + net(c), 0));
  // Newest first, so the old half is underneath
  expect(earned.slice(16).every(([line]) => Number(line.split(' ')[2]) <= 16)).toBe(true);

  const paid = await wallet(ann, 'Paid: Job 32');
  expect(paid).toHaveLength(32);
  expect(total(paid)).toBe(-rewards.reduce((sum, c) => sum + c, 0));
});

test('a returned payout and a payout account Stripe restricts: the earnings stay, the wallet says they are on hold', async () => {
  const [ann, ben] = await pair();
  await finishedGig(ann, ben, 'Small job', 11.11);
  const before = await wallet(ben, 'Earned: Small job');
  expect(before).toEqual([['Earned: Small job', 944]]);

  const { stripeAccountId: account } = (await ben.call('get', '/users/me')).user;
  await fetch(`${process.env.FLOW_URL}/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'payout.failed', account, data: { object: { id: `po_${account}`, amount: 944 } } }),
  });
  await ben.pullToRefresh();
  expect(await wallet(ben, 'Earned: Small job')).toEqual(before);

  await stripeEvent('account.updated', { id: account, payouts_enabled: false, requirements: { currently_due: ['external_account'] } });
  await ben.goHome();
  await ben.tap('Wallet');
  await ben.sees('Payouts on hold at Stripe');
  expect(ben.hasButton('Set up payouts')).toBe(false);
  // What Stripe asks for is filled in on its setup form, not on the dashboard
  ben.device.openedLinks.length = 0;
  await ben.tap('Open Stripe');
  for (let i = 0; i < 100 && !ben.device.openedLinks.length; i++) await ben.rest();
  expect(ben.device.openedLinks[0]).toContain('/setup/');

  const next = await paidGig(ann, 'Next job', 30);
  await ben.goHome();
  await openNearbyGig(ben, 'Next job');
  await ben.tap(/^Accept for \$/);
  await ben.answer('Accept this gig?', 'Accept');
  ben.device.openedLinks.length = 0;
  await ben.answer('Payouts on hold at Stripe', 'Open Stripe');
  for (let i = 0; i < 100 && !ben.device.openedLinks.length; i++) await ben.rest();
  await stripeEvent('account.updated', { id: account, payouts_enabled: true });
  await accept(ben);
  expect((await ann.myGigs()).find((g) => g.id === next)!.status).toBe('ACCEPTED');
  expect(await wallet(ben, 'Earned: Small job')).toEqual(before);
});

test('everything is filled in and Stripe checks it, then says no: neither sounds like something left to do', async () => {
  const [ann, ben] = await pair();
  const { stripeAccountId: account } = (await ben.call('get', '/users/me')).user;
  await paidGig(ann, 'While they check', 30);
  const tryIt = async () => {
    await ben.goHome();
    await openNearbyGig(ben, 'While they check');
    await ben.tap(/^Accept for \$/);
    await ben.answer('Accept this gig?', 'Accept');
  };
  const news = async (requirements: object, title: string, words: RegExp) => {
    await stripeEvent('account.updated', { id: account, payouts_enabled: false, requirements });
    await ben.goHome();
    await ben.tap('Wallet');
    await ben.sees(title);
    await ben.sees(words);
    await ben.tap('Nearby');
    await tryIt();
    const said = await ben.answer(title);
    expect(said.message).toMatch(words);
    expect(said.buttons?.map(({ text }) => text)).toEqual(['OK']);
  };
  const checking = { disabled_reason: 'requirements.pending_verification', pending_verification: ['individual.id_number'] };
  await news(checking, 'Stripe is checking your details', /a few minutes, or a few days/);
  await news({ disabled_reason: 'rejected.other' }, "Stripe can't pay out to you", /team@pin-gig\.com/);
  await stripeEvent('account.updated', { id: account, payouts_enabled: true });
  await ben.goHome();
  await openNearbyGig(ben, 'While they check');
  await accept(ben);
});

test('refused by Stripe before the form was finished: the wallet and Accept say so, and do not send them back to the form', async () => {
  const [ann, ben] = await pair();
  const { stripeAccountId: account } = (await ben.call('get', '/users/me')).user;
  await paidGig(ann, 'Out of reach', 30);
  await stripeEvent('account.updated', {
    id: account,
    payouts_enabled: false,
    details_submitted: false,
    requirements: { disabled_reason: 'rejected.fraud' },
  });
  await ben.goHome();
  await ben.tap('Wallet');
  await ben.sees("Stripe can't pay out to you");
  await ben.sees(/team@pin-gig\.com/);
  expect(ben.hasButton('Set up payouts')).toBe(false);
  await openNearbyGig(ben, 'Out of reach');
  await ben.tap(/^Accept for/);
  await ben.answer('Accept this gig?', 'Accept');
  await ben.answer("Stripe can't pay out to you");
});

test('a payout account that Stripe no longer has: the wallet and Accept say so', async () => {
  const [ann, ben] = await pair();
  await finishedGig(ann, ben, 'Before it went', 20);
  const { stripeAccountId: account } = (await ben.call('get', '/users/me')).user;
  await fetch(`${process.env.FLOW_URL}/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'account.application.deauthorized', account, data: { object: {} } }),
  });

  await ben.goHome();
  await ben.tap('Wallet');
  await ben.sees('Your Stripe payout account can no longer be used');
  expect(ben.hasButton('Set up payouts')).toBe(true);

  await paidGig(ann, 'After it went', 30);
  await ben.goHome();
  await openNearbyGig(ben, 'After it went');
  await ben.tap(/^Accept for \$/);
  await ben.answer('Accept this gig?', 'Accept');
  // The server still believes in the account until it asks Stripe
  expect((await ben.answer('Set up payouts again', 'Not now')).message).toContain('can no longer be used');
});

test('chargeback opened and won while both are on the page: pop-ups, notice, buttons and chat agree', async () => {
  const [ann, ben] = await pair();
  const { id } = await bothOnPage(ann, ben, 'Held and freed');
  await chargeback(ann, id);
  expect((await ben.answer('Gig updated')).message).toMatch(/on hold.*pause the work/i);
  expect((await ann.answer('Gig updated')).message).toMatch(/Your bank is reviewing.*helper was asked to pause/);
  await ann.tap('Chat with Ben');
  await ben.sees('Payment on hold');
  await ben.tap('Chat with Ann');
  await chat(ben, 'I have stopped for now');
  await ann.sees('I have stopped for now');
  await ann.goBack();
  await ben.goBack();

  await chargeback(ann, id, 'won');
  expect((await ben.answer('Gig updated')).message).toMatch(/no longer on hold/);
  expect((await ann.answer('Gig updated')).message).toMatch(/finished its review.*can go on with the work/);
  await ben.doesNotSee('Payment on hold');
  await ann.goHome();
  await openMyGig(ann, 'Held and freed');
  await ann.doesNotSee('Payment on hold');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ben.answer('Gig updated');
  await ben.sees('Completed');
  expect(await wallet(ben, 'Earned: Held and freed')).toEqual([['Earned: Held and freed', 3400]]);
});

// The bank's "lost" and the team's refund end an accepted gig the same way
for (const [how, news] of [
  ['the chargeback is lost', async (ann: Phone, id: string) => chargeback(ann, id, 'lost')],
  [
    'the team refunds it',
    async (ann: Phone, id: string) =>
      stripeEvent('charge.refunded', { payment_intent: await paymentOf(ann, id), refunded: true }),
  ],
] as const) {
  test(`${how} while both have the page open: cancelled on both, nothing left to tap, money back`, async () => {
    const [ann, ben] = await pair();
    const { id } = await bothOnPage(ann, ben, 'Ends badly');
    await ben.tap('Mark as done');
    await ben.answer('Work finished?', 'Mark as done');
    await ann.answer('Gig updated');
    await ann.sees('Is the work done?');
    if (how === 'the chargeback is lost') {
      await chargeback(ann, id);
      await ben.answer('Gig updated');
      await ann.answer('Gig updated');
      await ben.sees('Payment on hold');
    }
    await news(ann, id);
    for (const phone of [ann, ben]) {
      expect((await phone.answer('Gig updated')).message).toMatch(/cancelled/);
      await phone.sees('Cancelled');
      await phone.doesNotSee('Payment on hold');
      await phone.doesNotSee('Is the work done?');
      await phone.doesNotSee('Waiting for confirmation');
      expect(offered(phone)).toEqual([]);
      expect(phone.hasButton(/^Chat with/)).toBe(false);
    }
    if (how === 'the chargeback is lost') {
      // Nobody decided yet whether they are paid for what they did
      await ben.sees('So this gig was cancelled. If you already did the work, write to team@pin-gig.com.');
      await ann.doesNotSee(/If you already did the work/);
    }
    expect(await wallet(ann, 'Refunded: Ends badly')).toEqual([
      ['Refunded: Ends badly', 4000],
      ['Paid: Ends badly', -4000],
    ]);
    await ben.goHome();
    await ben.tap('Wallet');
    await ben.sees('No payments yet');
  });
}

test('chargebacks after the work was paid: one lost, one won, one still open, in both wallets', async () => {
  const [ann, ben] = await pair();
  const lost = await finishedGig(ann, ben, 'Lost one', 19.99);
  const won = await finishedGig(ann, ben, 'Won one', 45.45);
  const open = await finishedGig(ann, ben, 'Open one', 12.34);
  await openMyGig(ben, 'Lost one', 'Helping');
  for (const id of [lost, won, open]) await chargeback(ann, id);
  await chargeback(ann, lost, 'lost');
  await chargeback(ann, won, 'won');
  // Ben has the first gig open and hears about that one only
  await ben.answer('Gig updated');
  await ben.answer('Gig updated');
  await ben.sees('Completed');

  const rows = await wallet(ben, 'Earned: Lost one');
  expect(total(rows)).toBe(3863);
  expect(rows.filter(([line]) => /^(Taken|On hold)/.test(line)).map(([line]) => line).sort()).toEqual([
    'On hold while the bank reviews it: Open one',
    "Taken back by the requester's bank: Lost one",
  ]);
  const annRows = await wallet(ann, 'Refunded: Lost one');
  expect(total(annRows)).toBe(-(4545 + 1234));
});

test('a cancellation request, then the bank steps in: the helper cannot give the money back meanwhile', async () => {
  const [ann, ben] = await pair();
  const { id } = await bothOnPage(ann, ben, 'Frozen while cancelling');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ben.answer('Gig updated');
  await chargeback(ann, id);
  await ben.answer('Gig updated');
  await ann.answer('Gig updated');
  await ben.sees('Payment on hold');
  await ben.tap('Agree to cancel');
  expect((await ben.answer('Payment on hold')).message).toMatch(/can't be cancelled until it decides/);
  await ben.sees('Payment on hold');
  await wallet(ann, 'Paid: Frozen while cancelling');
  expect(ann.reads(/^Refunded/)).toBe(false);
});

// While the bank holds the money nothing is paid or refunded by itself
test('while the payment is on hold, the page does not promise money after a deadline', async () => {
  const [ann, ben] = await pair();
  const { id } = await bothOnPage(ann, ben, 'Frozen after done');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.answer('Gig updated');
  await chargeback(ann, id);
  await ben.answer('Gig updated');
  expect((await ann.answer('Gig updated')).message).not.toMatch(/pause/);
  await ben.sees('Payment on hold');
  await ann.goHome();
  await openMyGig(ann, 'Frozen after done');
  await ann.sees('Payment on hold');
  const promises = [ann, ben].flatMap((phone) => phone.lines().filter((line) => /paid automatically/.test(line)));
  expect(promises).toEqual([]);
});
