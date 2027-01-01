/**
 * Gigs with every ending: what both people read against what Stripe really did.
 * Each test says what should happen.
 */
import fs from 'fs';
import { stripeEvent, type Phone } from './support';
import { accept, chat, neighbours, openMyGig, openNearbyGig } from './support/people';
import { finishedGig, paidGig, setUpPayouts } from './support/seed';

afterEach(() => fs.rmSync(process.env.FLOW_MONTH_FILE!, { force: true }));

/** Every wallet line with its amount in cents, e.g. { 'Paid: A': -1250 }. */
async function wallet(phone: Phone, lastLine: string) {
  await phone.goHome();
  await phone.tap('Wallet');
  await phone.sees(lastLine);
  const found: Record<string, number> = {};
  let title = '';
  for (const line of phone.lines()) {
    if (/^(Paid|Refunded|Earned|Taken|On hold|Returned)\b/.test(line)) title = line;
    const amount = line.match(/^([+−])\$(\d+)\.(\d\d)$/);
    if (amount && title) found[title] = (amount[1] === '+' ? 1 : -1) * (Number(amount[2]) * 100 + Number(amount[3]));
  }
  return found;
}
const sum = (rows: Record<string, number>) => Object.values(rows).reduce((a, b) => a + b, 0);

const gig = async (phone: Phone, id: string) => (await phone.myGigs()).find((g) => g.id === id)!;
/** Stripe's (or PinGig's) news about this gig's payment. */
const news = async (ann: Phone, id: string, type: string, more: object = {}) =>
  stripeEvent(type, { payment_intent: (await gig(ann, id)).paymentIntentId, ...more });
const dispute = (id: string) => ({ id: `dp_${id}` });

async function until(check: () => boolean | Promise<boolean>, what: string) {
  for (let i = 0; i < 150; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Never happened: ${what}`);
}

async function pair() {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  return [ann, ben] as const;
}

/** A gig where Ann reports a problem and the stand-in judge rules as told. */
async function disputed(ann: Phone, ben: Phone, title: string, reward: number, ruling: 'refund' | 'payout') {
  const id = await paidGig(ann, title, reward);
  await ben.call('post', `/orders/${id}/accept`);
  await ann.goHome();
  await openMyGig(ann, title);
  await ann.tap('Chat with Ben');
  await chat(ann, `My side [fake:${ruling}]`);
  await ann.sees(/My side/);
  await ben.call('post', `/orders/${id}/mark-done`);
  await ann.call('post', `/orders/${id}/dispute`);
  await until(async () => (await gig(ann, id)).status !== 'ACCEPTED', `a ruling on ${title}`);
  for (let i = 0; i < 5; i++) await ann.rest();
  ann.putAway();
  ben.putAway();
  return id;
}

test('paid, dropped, cancelled, refunded and disputed gigs add up, before and after payout day and a returned payout', async () => {
  const [ann, ben] = await pair();
  await finishedGig(ann, ben, 'Paid A', 12.5);
  await finishedGig(ann, ben, 'Paid B', 33.3);
  await finishedGig(ann, ben, 'Paid C', 10.1);
  const cancelled = await paidGig(ann, 'Cancelled', 11.07);
  await ann.call('post', `/orders/${cancelled}/cancel`);
  const dropped = await paidGig(ann, 'Dropped', 10.03);
  await ben.call('post', `/orders/${dropped}/accept`);
  await ben.call('post', `/orders/${dropped}/cancel`);
  const refunded = await paidGig(ann, 'Support refund', 15.55);
  await ben.call('post', `/orders/${refunded}/accept`);
  await news(ann, refunded, 'charge.refunded', { refunded: true });
  await disputed(ann, ben, 'Ruled for Ann', 17.77, 'refund');
  await disputed(ann, ben, 'Ruled for Ben', 19.99, 'payout');

  const annRows = await wallet(ann, 'Paid: Paid A');
  const benRows = await wallet(ben, 'Earned: Paid A');
  expect(benRows).toEqual({
    'Earned: Paid A': 1062,
    'Earned: Paid B': 2830,
    'Earned: Paid C': 858,
    'Earned: Ruled for Ben': 1699,
  });
  expect(annRows).toEqual({
    'Paid: Paid A': -1250,
    'Paid: Paid B': -3330,
    'Paid: Paid C': -1010,
    'Paid: Cancelled': -1107,
    'Refunded: Cancelled': 1107,
    'Paid: Dropped': -1003,
    'Paid: Support refund': -1555,
    'Refunded: Support refund': 1555,
    'Paid: Ruled for Ann': -1777,
    'Refunded: Ruled for Ann': 1777,
    'Paid: Ruled for Ben': -1999,
  });
  // What is gone from Ann is what went to Ben, PinGig's fee, or is still held
  const fees = 188 + 500 + 152 + 300;
  expect(-sum(annRows)).toBe(sum(benRows) + fees + 1003);

  // Each gig is where the wallet says it is
  for (const [phone, tab] of [[ann, 'Posted'], [ben, 'Helping']] as const) {
    for (const [title, state] of [['Support refund', 'Cancelled'], ['Ruled for Ann', 'Cancelled'], ['Ruled for Ben', 'Completed']]) {
      await phone.goHome();
      await openMyGig(phone, title, tab);
      await phone.sees(state);
    }
  }

  // Other files have Bens of their own on the same server
  const { id: benId, stripeAccountId: account } = (await ben.call('get', '/users/me')).user;
  // Opening the wallet asked the stand-in Stripe, which forgets that setup was finished
  await stripeEvent('account.updated', { id: account, payouts_enabled: true });
  const month = `20${40 + Math.floor(Math.random() * 50)}-0${1 + Math.floor(Math.random() * 9)}`;
  fs.writeFileSync(process.env.FLOW_MONTH_FILE!, `${month}-01T12:00:00Z`);
  const sent = () =>
    fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8').match(new RegExp(`Monthly payout of \\$([\\d.]+) to helper ${benId}`))?.[1];
  await until(() => !!sent(), 'the monthly payout');
  expect(Math.round(Number(sent()) * 100)).toBe(sum(benRows));
  expect(await wallet(ben, 'Earned: Paid A')).toEqual(benRows);

  // The bank sends it back. Stripe says whose it was next to the event
  const returned = { type: 'payout.failed', account, data: { object: { id: `po_${benId}`, amount: sum(benRows) } } };
  await fetch(`${process.env.FLOW_URL}/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(returned),
  });
  expect(fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8')).toContain(`PAYOUT_RETURNED helper=${benId}`);
  expect(await wallet(ben, 'Earned: Paid A')).toEqual(benRows);
  expect(await wallet(ann, 'Paid: Paid A')).toEqual(annRows);
});

test('chargebacks opened, won and lost: the helper reads what was taken back and what returned', async () => {
  const [ann, ben] = await pair();
  const open = await finishedGig(ann, ben, 'Open case', 12.5);
  const won = await finishedGig(ann, ben, 'Won case', 33.3);
  const lost = await finishedGig(ann, ben, 'Lost case', 10.1);
  const held = await paidGig(ann, 'Lost while working', 15.55);
  await ben.call('post', `/orders/${held}/accept`);
  for (const id of [open, won, lost, held]) await news(ann, id, 'charge.dispute.created', dispute(id));
  for (const [phone, tab, says] of [
    [ben, 'Helping', 'Payment on hold: please pause the work'],
    [ann, 'Posted', 'Payment on hold: your bank is reviewing it'],
  ] as const) {
    await phone.goHome();
    await phone.tap('My gigs');
    await phone.tap(new RegExp(`^${tab} \\(`));
    await phone.sees(says);
  }
  await openMyGig(ben, 'Lost while working', 'Helping');
  await ben.sees('Payment on hold');
  await news(ann, won, 'charge.dispute.closed', { ...dispute(won), status: 'won' });
  await news(ann, lost, 'charge.dispute.closed', { ...dispute(lost), status: 'lost' });
  await news(ann, held, 'charge.dispute.closed', { ...dispute(held), status: 'lost' });
  ben.putAway();

  const rows = await wallet(ben, 'Earned: Won case');
  expect(rows).toEqual({
    'Earned: Open case': 1062,
    'On hold while the bank reviews it: Open case': -1062,
    'Earned: Won case': 2830,
    'Earned: Lost case': 858,
    "Taken back by the requester's bank: Lost case": -858,
  });
  expect(sum(rows)).toBe(2830);
  await openMyGig(ben, 'Lost while working', 'Helping');
  await ben.sees('Cancelled');
  await ben.doesNotSee('Payment on hold');
  expect((await wallet(ann, 'Paid: Open case'))['Refunded: Lost while working']).toBe(1555);
});

test("the gig's own page says where the money is when a bank steps in after the work, or before anyone took the gig", async () => {
  const [ann, ben] = await pair();
  const lost = await finishedGig(ann, ben, 'Lost later', 20);
  const won = await finishedGig(ann, ben, 'Won later', 30);
  const early = await paidGig(ann, 'Too early', 15);
  const reads = async (phone: Phone, title: string, tab: 'Posted' | 'Helping', says: string | RegExp, not: string | RegExp) => {
    await phone.goHome();
    await openMyGig(phone, title, tab);
    await phone.sees(says);
    await phone.doesNotSee(not);
  };
  const earns = /The helper receives/;

  await reads(ben, 'Lost later', 'Helping', earns, 'Payment on hold');
  for (const id of [lost, won, early]) await news(ann, id, 'charge.dispute.created', dispute(id));
  await reads(ben, 'Lost later', 'Helping', 'Payment on hold', earns);
  await reads(ann, 'Lost later', 'Posted', 'Your bank is reviewing this payment', 'You got money back');
  await reads(ann, 'Too early', 'Posted', 'Payment on hold', /owes you/);

  await news(ann, lost, 'charge.dispute.closed', { ...dispute(lost), status: 'lost' });
  for (const id of [won, early]) await news(ann, id, 'charge.dispute.closed', { ...dispute(id), status: 'won' });
  await reads(ben, 'Lost later', 'Helping', 'Your payment was taken back', 'Payment on hold');
  await ben.sees(/The requester got the money back/);
  await reads(ann, 'Lost later', 'Posted', /\$20\.00 of your payment was returned/, /bank is reviewing/);
  await reads(ben, 'Won later', 'Helping', earns, /taken back|on hold/);
  await reads(ann, 'Won later', 'Posted', 'Completed', /money back|reviewing/);
  await reads(ann, 'Too early', 'Posted', 'PinGig still owes you a refund', 'Payment on hold');

  // The team sends it back in two goes
  await news(ann, early, 'charge.refunded', { refunded: false, amount_refunded: 400 });
  await reads(ann, 'Too early', 'Posted', /^\$4\.00 of \$15\.00 is back\. PinGig returns the rest/, 'Payment on hold');
  await news(ann, early, 'charge.refunded', { refunded: true });
  await reads(ann, 'Too early', 'Posted', 'Cancelled', /owes you/);
  expect((await wallet(ann, 'Paid: Too early'))['Refunded: Too early']).toBe(1500);
});
