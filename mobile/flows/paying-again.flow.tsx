/** Paying late, more than once, or after something else changed the gig. */
import { database, phoneFor, ServerTrouble, stripeEvent, type Phone } from './support';
import { emailFor, fillInGig, logIn, newcomer, openMyGig, somewhere } from './support/people';

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

async function unpaidGig(phone: Phone, title: string) {
  phone.device.card = 'cancel';
  await fillInGig(phone, title);
  await phone.answer('Payment needed');
}

test('a card declined twice and a closed sheet, then two gigs paid in turn: each is charged once', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await unpaidGig(ann, 'First errand');
  await unpaidGig(ann, 'Second errand');

  await openMyGig(ann, 'First errand');
  ann.device.card = 'decline';
  for (let i = 0; i < 2; i++) {
    await ann.tap(/^Pay /);
    await ann.answer('Payment failed');
  }
  ann.device.card = 'cancel';
  const sheets = ann.device.sheetsShown;
  await ann.tap(/^Pay /);
  // Gone before the sheet has opened, it rightly never would
  await ann.until(() => ann.device.sheetsShown > sheets, 'for the card sheet');
  await ann.goBack();
  await ann.tap('Wallet');
  await ann.sees('No payments yet');

  for (const title of ['First errand', 'Second errand']) {
    await openMyGig(ann, title);
    ann.device.card = 'pay';
    await ann.tap(/^Pay /);
    await ann.answer('Payment received');
    await ann.sees('Open');
    expect(ann.hasButton(/^Pay /)).toBe(false);
    await ann.goBack();
  }
  expect(ann.device.sheetsShown).toBe(7);
  await ann.tap('Wallet');
  await ann.sees('Paid: First errand');
  await ann.sees('Paid: Second errand');

  await fillInGig(ann, 'Third errand');
  await ann.answer('Gig posted');
  expect((await ann.myGigs()).map((gig) => gig.paymentStatus)).toEqual(['PAID', 'PAID', 'PAID']);
});

test('cancelled on another phone, then "Pay" here: the page shows it is cancelled', async () => {
  const email = emailFor('Ann');
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location, email);
  await unpaidGig(ann, 'Old errand');
  await openMyGig(ann, 'Old errand');

  const tablet = phoneFor('Ann');
  tablet.device.location = location;
  await tablet.openApp();
  await logIn(tablet, email);
  await tablet.sees('Gigs near you');
  await openMyGig(tablet, 'Old errand');
  await tablet.tap('Cancel gig');
  await tablet.answer('Cancel this gig?', 'Cancel gig');
  await tablet.answer('Gig cancelled');

  ann.device.card = 'pay';
  await ann.tap(/^Pay /);
  await ann.answer('Nothing to pay');
  expect(ann.device.sheetsShown).toBe(1);
  await ann.sees('Cancelled');
  expect(ann.hasButton(/^Pay /)).toBe(false);
});

test('told that posting failed, they pay the saved gig; the same errand posted later is a new gig', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  server.on(/^POST \/orders$/, { status: 502, afterDoingIt: true });
  await fillInGig(ann, 'Walk the dog');
  await ann.answer('Could not post your gig');
  await ann.tap('Close');

  // It was saved all the same
  await openMyGig(ann, 'Walk the dog');
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.goBack();

  // The dog needs another walk
  await fillInGig(ann, 'Walk the dog');
  await ann.answer('Gig posted');
  expect(await ann.myGigs()).toHaveLength(2);
  expect(ann.device.sheetsShown).toBe(2);
});

test('told that posting failed, they pay the saved gig: its words are gone from the form, so it is not posted twice', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  server.on(/^POST \/orders$/, { status: 502, afterDoingIt: true });
  await fillInGig(ann, 'Walk the cat');
  await ann.answer('Could not post your gig');
  await ann.tap('Close');
  await openMyGig(ann, 'Walk the cat');
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.goBack();

  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  await ann.sees(/your current location/);
  expect(ann.typedIn('What do you need done?')).toBe('');
  await ann.tap('Continue to payment');
  await ann.sees('Give your gig a title.');
  expect(await ann.myGigs()).toHaveLength(1);
});

test('told that posting failed, they pay it, and Android drops the card sheet at their bank: still not posted twice', async () => {
  const ann = await newcomer(phoneFor('Ann', server, 'android'));
  server.on(/^POST \/orders$/, { status: 502, afterDoingIt: true });
  await fillInGig(ann, 'Walk the cow');
  await ann.answer('Could not post your gig');
  await ann.tap('Close');
  ann.device.card = 'wait';
  await openMyGig(ann, 'Walk the cow');
  await ann.tap(/^Pay /);
  await ann.until(() => ann.device.sheetsShown > 0, 'to see the payment sheet');
  const [{ id }] = await ann.myGigs();
  const [{ paymentIntentId }] = database('SELECT "paymentIntentId" FROM orders WHERE id = $1', [id]);

  // Approved at their bank, and back by PinGig's icon
  await ann.goTo('background');
  await stripeEvent('payment_intent.succeeded', { id: paymentIntentId, latest_charge: `ch_${id}`, metadata: { orderId: id } });
  ann.device.dropSheet!();
  await ann.goTo('active');
  await ann.answer('Payment received');
  await ann.goBack();

  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  await ann.sees(/your current location/);
  expect(ann.typedIn('What do you need done?')).toBe('');
});

test('told that posting failed, they pay it and had begun to write another: that one stays', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  server.on(/^POST \/orders$/, { status: 502, afterDoingIt: true });
  await fillInGig(ann, 'Walk the cat');
  await ann.answer('Could not post your gig');
  await ann.type('What do you need done?', 'Feed the cat');
  await ann.tap('Close');
  await openMyGig(ann, 'Walk the cat');
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.goBack();
  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  expect(ann.typedIn('What do you need done?')).toBe('Feed the cat');
});

test('cancelled, but the answer was lost: the page shows it is cancelled', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  await unpaidGig(ann, 'Lost answer');
  await openMyGig(ann, 'Lost answer');

  server.on(/\/cancel$/, { status: 502, afterDoingIt: true });
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Could not cancel this gig');
  expect(server.hits).toBe(1);

  await ann.sees('Cancelled');
  expect(ann.hasButton(/^Pay /)).toBe(false);
});

test('"Pay", then back and "Post a gig" before the card sheet is up: the form stays, and the gig is paid later', async () => {
  const ann = await newcomer(phoneFor('Ann', server));
  await unpaidGig(ann, 'Slow sheet');
  await openMyGig(ann, 'Slow sheet');
  ann.device.card = 'pay';
  const release = server.hold(/payment-sheet/);
  await ann.tap(/^Pay /);
  await ann.goBack();
  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'Typed meanwhile');
  release();
  for (let i = 0; i < 50; i++) await ann.rest();
  // Coming up over the form, the card sheet would have broken it for good
  expect(ann.device.sheetsShown).toBe(1);
  await ann.tap('Close');

  await openMyGig(ann, 'Slow sheet');
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.goHome();
  await fillInGig(ann, 'Typed meanwhile');
  await ann.answer('Gig posted');
  expect((await ann.myGigs()).map((gig) => gig.paymentStatus)).toEqual(['PAID', 'PAID']);
});
