/**
 * The requester's money: a price typed wrong, one unpaid gig on two phones,
 * a card or a bank that gets in the way, and Stripe answering much later.
 */
import { database, phoneFor, stripeEvent, type Phone } from './support';
import { accept, emailFor, fillInGig, logIn, newcomer, openMyGig, somewhere } from './support/people';
import { setUpPayouts } from './support/seed';

/** A requester and a helper who is ready to be paid, at one spot. */
async function pair() {
  const location = somewhere();
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann'), location, email);
  const ben = await newcomer(phoneFor('Ben'), location);
  await setUpPayouts(ben);
  return { ann, ben, email, location };
}

async function secondPhone(email: string, location: ReturnType<typeof somewhere>) {
  const tablet = phoneFor('Ann');
  tablet.device.location = { ...location };
  await tablet.openApp();
  await logIn(tablet, email);
  await tablet.sees('Gigs near you');
  return tablet;
}

/** Hold back Stripe's word about the next payments; call the result to deliver it. */
function stripeIsSlow(phone: Phone) {
  const real = phone.device.onPaid;
  let secret = '';
  phone.device.onPaid = (s) => (secret = s);
  const deliver = async () => {
    phone.device.onPaid = real;
    const gigs = await phone.myGigs();
    const gig = gigs.find((g) => secret.startsWith(g.paymentIntentId))!;
    const id = gig.paymentIntentId;
    await stripeEvent('payment_intent.succeeded', { id, latest_charge: `ch_${gig.id}`, metadata: { orderId: gig.id } });
  };
  return Object.assign(deliver, { isPaid: () => !!secret });
}

async function walletRows(phone: Phone, expected: string[]) {
  await phone.goHome();
  await phone.tap('Wallet');
  if (!expected.length) await phone.sees('No payments yet');
  for (const line of expected) await phone.sees(line);
  return phone.lines().filter((line) => /^(Paid|Refunded)\b|^[+−]\$/.test(line));
}

/** What a helper finds nearby after looking again, once it is what is expected. */
async function nearby(phone: Phone, expected: string[]) {
  await phone.goHome();
  await phone.pullToRefresh();
  const found = () => phone.lines().filter((line) => line.startsWith('Errand'));
  for (let i = 0; i < 5; i++) await phone.rest();
  for (let i = 0; i < 80 && found().join() !== expected.join(); i++) await phone.rest();
  expect(found()).toEqual(expected);
}

test('a price the form will not take is put right in the form: one gig, one sheet', async () => {
  const { ann } = await pair();
  ann.device.card = 'pay';
  await fillInGig(ann, 'Errand typo', '2O');
  await ann.sees('Enter a reward in dollars.');
  for (const [typed, refusal] of [
    ['2', /minimum reward is \$10\.00/],
    ['2500', /maximum reward is \$200\.00/],
  ] as const) {
    await ann.type('Reward in dollars', typed);
    await ann.tap('Continue to payment');
    expect((await ann.answer('Could not post your gig')).message).toMatch(refusal);
  }
  await ann.type('Reward in dollars', '25,50');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  expect(ann.device.sheetsShown).toBe(1);
  expect((await ann.myGigs()).map((g) => [Number(g.rewardAmount), g.paymentStatus])).toEqual([[25.5, 'PAID']]);
});

test('wrong price seen on the payment sheet: the gig cannot be repriced, so it is cancelled and posted again', async () => {
  const { ann, ben } = await pair();
  ann.device.card = 'cancel';
  await fillInGig(ann, 'Errand overpriced', '150');
  await ann.answer('Payment needed');

  await openMyGig(ann, 'Errand overpriced');
  await ann.tap('Edit gig');
  await ann.sees("The reward can't be changed after posting.");
  await expect(ann.type('Reward in dollars', '15')).rejects.toThrow();
  await ann.tap('Close');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');
  await ann.sees('Cancelled');
  expect(ann.hasButton(/^Pay /)).toBe(false);
  expect(ann.hasButton('Edit and reopen')).toBe(false);
  await ann.goHome();

  ann.device.card = 'pay';
  await fillInGig(ann, 'Errand at the right price', '15');
  await ann.answer('Gig posted');
  expect(await walletRows(ann, ['Paid: Errand at the right price'])).toEqual(['Paid: Errand at the right price', '−$15.00']);
  await nearby(ben, ['Errand at the right price']);
});

test('wrong price seen after paying: cancel, get it back, post again; one payment stands', async () => {
  const { ann, ben } = await pair();
  ann.device.card = 'pay';
  await fillInGig(ann, 'Errand dear', '120.45');
  await ann.answer('Gig posted');
  await nearby(ben, ['Errand dear']);

  await openMyGig(ann, 'Errand dear');
  await ann.tap('Edit gig');
  await ann.sees("The reward can't be changed after posting.");
  await ann.tap('Close');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');
  await ann.sees('Cancelled');
  expect(ann.hasButton('Edit and reopen')).toBe(false);
  await ann.goHome();
  await fillInGig(ann, 'Errand fair', '12.45');
  await ann.answer('Gig posted');

  await walletRows(ann, ['Paid: Errand dear', 'Refunded: Errand dear', 'Paid: Errand fair']);
  const amounts = ann.lines().filter((line) => /^[+−]\$/.test(line));
  expect(amounts.sort()).toEqual(['+$120.45', '−$12.45', '−$120.45']);
  await nearby(ben, ['Errand fair']);
});

test('wrong price seen after someone accepted: the helper agrees to cancel, both pages and wallets follow', async () => {
  const { ann, ben } = await pair();
  ann.device.card = 'pay';
  await fillInGig(ann, 'Errand mispriced', '90');
  await ann.answer('Gig posted');
  await nearby(ben, ['Errand mispriced']);
  await ben.tap('Errand mispriced');
  await openMyGig(ann, 'Errand mispriced');
  await accept(ben);
  await ann.answer('Gig updated');
  await ann.sees('In progress');
  expect(ann.hasButton('Edit gig')).toBe(false);

  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ben.answer('Gig updated');
  await ben.sees('Cancellation requested');
  await ben.tap('Agree to cancel');
  await ben.answer('Agree to cancel?', 'Agree');
  await ann.answer('Gig updated');
  await ann.sees('Cancelled');
  await ben.sees('Cancelled');
  for (const gone of ['Cancel gig', "Confirm it's done", 'Edit and reopen', 'Mark as done']) {
    expect(ann.hasButton(gone) || ben.hasButton(gone)).toBe(false);
  }
  await walletRows(ann, ['Refunded: Errand mispriced', 'Paid: Errand mispriced']);
  await walletRows(ben, []);
});

test('one unpaid gig on two phones: paid on the tablet while the phone still offers to pay', async () => {
  const { ann, ben, email, location } = await pair();
  ann.device.card = 'cancel';
  await fillInGig(ann, 'Errand on two phones', '33.33');
  await ann.answer('Payment needed');
  await openMyGig(ann, 'Errand on two phones');
  const tablet = await secondPhone(email, location);
  await openMyGig(tablet, 'Errand on two phones');
  await nearby(ben, []);

  tablet.device.card = 'pay';
  await tablet.tap('Pay $33.33 to publish');
  await tablet.answer('Payment received');
  await tablet.sees('Open');

  ann.device.card = 'pay';
  await ann.tap('Pay $33.33 to publish');
  await ann.answer('Nothing to pay');
  await ann.sees('Open');
  expect(ann.hasButton(/^Pay /)).toBe(false);
  expect(ann.device.sheetsShown).toBe(1);
  for (const phone of [ann, tablet]) {
    expect(await walletRows(phone, ['Paid: Errand on two phones'])).toEqual(['Paid: Errand on two phones', '−$33.33']);
  }
  await nearby(ben, ['Errand on two phones']);
});

for (const [ending, button, question, told, says] of [
  ['paid', 'Pay $21.00 to publish', 'Payment received', 'Gig posted', /Payment received/],
  ['cancelled', 'Cancel gig', 'Gig cancelled', 'Gig cancelled', /cancelled meanwhile/],
] as const) {
  test(`${ending} on the tablet while the sheet is open on the phone: closing it asks for no payment`, async () => {
    const { ann, email, location } = await pair();
    ann.device.card = 'wait';
    await fillInGig(ann, `Errand ${ending} elsewhere`, '21');
    for (let i = 0; i < 80 && !ann.device.sheetsShown; i++) await ann.rest();

    const tablet = await secondPhone(email, location);
    await openMyGig(tablet, `Errand ${ending} elsewhere`);
    tablet.device.card = 'pay';
    await tablet.tap(button);
    if (ending === 'cancelled') await tablet.answer('Cancel this gig?', 'Cancel gig');
    await tablet.answer(question);

    ann.device.closeSheet!();
    expect((await ann.answer(told)).message).toMatch(says);
    await ann.sees('Gigs near you');
  });
}

test('paid on one phone, cancelled on the other before Stripe has said so: the money comes back', async () => {
  const { ann, ben, email, location } = await pair();
  ann.device.card = 'cancel';
  await fillInGig(ann, 'Errand crossed', '18.20');
  await ann.answer('Payment needed');
  await openMyGig(ann, 'Errand crossed');
  const tablet = await secondPhone(email, location);
  await openMyGig(tablet, 'Errand crossed');

  const stripeSpeaks = stripeIsSlow(ann);
  ann.device.card = 'pay';
  await ann.tap('Pay $18.20 to publish');
  await tablet.tap('Cancel gig');
  await tablet.answer('Cancel this gig?', 'Cancel gig');
  await tablet.answer('Gig cancelled');
  await stripeSpeaks();
  await ann.answer(/^(Payment received|Gig cancelled)/);
  // Had the cancelling taken longer than the app waits, this looks again
  await ann.leaveAndReturn();
  await ann.sees('Cancelled');
  expect(ann.hasButton(/^Pay /)).toBe(false);
  for (const phone of [ann, tablet]) {
    await walletRows(phone, ['Refunded: Errand crossed', 'Paid: Errand crossed']);
    expect(phone.lines().filter((l) => /^[+−]\$/.test(l)).sort()).toEqual(['+$18.20', '−$18.20']);
  }
  await nearby(ben, []);
});

test('two cards declined, a bank check given up, the app killed after the next one, Stripe an age later', async () => {
  const { ann, ben } = await pair();
  ann.device.card = 'decline';
  await fillInGig(ann, 'Errand with a fussy bank', '47.05');
  const [failed] = await ann.answerBoth('Payment failed', 'Payment needed');
  expect(failed.message).toBe('Your card was declined.');
  await openMyGig(ann, 'Errand with a fussy bank');
  await ann.tap('Pay $47.05 to publish');
  await ann.answer('Payment failed');
  // Sent to the bank's page, and back without finishing
  ann.device.card = 'cancel';
  await ann.tap('Pay $47.05 to publish');
  await ann.goTo('background');
  await ann.goTo('active');
  await ann.sees('Payment needed');
  await walletRows(ann, []);
  await nearby(ben, []);

  await openMyGig(ann, 'Errand with a fussy bank');
  const stripeSpeaks = stripeIsSlow(ann);
  ann.device.card = 'pay';
  await ann.tap('Pay $47.05 to publish');
  await ann.until(() => stripeSpeaks.isPaid(), 'to have paid');
  await ann.closeApp();
  // Jest can't kill what the app had started: let it run out, and drop what it left
  await new Promise((resolve) => setTimeout(resolve, 7000));
  ann.putAway();
  await ann.closeApp();
  await ann.openApp();
  // Neither the server nor Stripe knows better yet
  await ann.answer('Payment needed');
  await openMyGig(ann, 'Errand with a fussy bank');
  await ann.sees('Payment needed');
  await walletRows(ann, []);
  await nearby(ben, []);

  await openMyGig(ann, 'Errand with a fussy bank');
  await stripeSpeaks();
  await ann.goTo('background');
  await ann.goTo('active');
  await ann.sees('Open');
  await ann.doesNotSee('Payment needed');
  expect(ann.hasButton(/^Pay /)).toBe(false);
  await ann.goBack();
  await ann.doesNotSee('Payment needed');
  expect(await walletRows(ann, ['Paid: Errand with a fussy bank'])).toEqual(['Paid: Errand with a fussy bank', '−$47.05']);
  await nearby(ben, ['Errand with a fussy bank']);
});

test('left unpaid for days, then paid: helpers see it only then, and it is charged once', async () => {
  const { ann, ben } = await pair();
  ann.device.card = 'cancel';
  await fillInGig(ann, 'Errand for later', '10');
  await ann.answer('Payment needed');
  const [{ id }] = await ann.myGigs();
  database(`UPDATE orders SET "createdAt" = "createdAt" - interval '5 days' WHERE id = $1`, [id]);
  await ann.closeApp();
  await ann.openApp();
  await openMyGig(ann, 'Errand for later');
  await ann.sees('Payment needed');
  await nearby(ben, []);
  ann.device.card = 'pay';
  await ann.tap('Pay $10.00 to publish');
  await ann.answer('Payment received');
  await ann.sees('Open');
  await nearby(ben, ['Errand for later']);
  expect(await walletRows(ann, ['Paid: Errand for later'])).toEqual(['Paid: Errand for later', '−$10.00']);
});

test('Stripe is slow with the news: a page that says the payment was received does not ask for it again', async () => {
  const { ann } = await pair();
  ann.device.card = 'cancel';
  await fillInGig(ann, 'Errand slow news', '21');
  await ann.answer('Payment needed');
  await openMyGig(ann, 'Errand slow news');

  const stripeSpeaks = stripeIsSlow(ann);
  ann.device.card = 'pay';
  await ann.tap('Pay $21.00 to publish');
  await ann.answer('Payment received');
  await stripeSpeaks();
  for (let i = 0; i < 25; i++) await ann.rest();
  expect({ asksToPay: ann.hasButton(/^Pay /), saysPaymentNeeded: ann.reads('Payment needed') }).toEqual({
    asksToPay: false,
    saysPaymentNeeded: false,
  });
});

test('refunded by the team, the refund bounces, then goes through: page, pop-ups and wallet agree', async () => {
  const { ann, ben } = await pair();
  ann.device.card = 'pay';
  await fillInGig(ann, 'Errand refunded', '64.10');
  await ann.answer('Gig posted');
  const [{ paymentIntentId }] = await ann.myGigs();
  await openMyGig(ann, 'Errand refunded');

  await stripeEvent('charge.refunded', { payment_intent: paymentIntentId, refunded: true });
  expect((await ann.answer('Gig updated')).message).toMatch(/cancelled and the reward refunded/);
  await ann.sees('Cancelled');
  for (const gone of ['Cancel gig', 'Edit gig', 'Edit and reopen', /^Pay /]) expect(ann.hasButton(gone)).toBe(false);
  await walletRows(ann, ['Refunded: Errand refunded', 'Paid: Errand refunded']);
  await nearby(ben, []);

  await openMyGig(ann, 'Errand refunded');
  await stripeEvent('refund.failed', { payment_intent: paymentIntentId });
  expect((await ann.answer('Gig updated')).message).toMatch(/did not reach your card/);
  expect(await walletRows(ann, ["Paid, refund didn't reach your card: Errand refunded"])).toEqual([
    "Paid, refund didn't reach your card: Errand refunded",
    '−$64.10',
  ]);

  await stripeEvent('charge.refunded', { payment_intent: paymentIntentId, refunded: true });
  await ann.pullToRefresh();
  await ann.sees('Refunded: Errand refunded');
  await ann.doesNotSee(/didn't reach/);
});
