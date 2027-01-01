/**
 * From "Post a gig" to a paid gig, again and again, and broken off where a
 * requester breaks it off. Screens, database and Stripe have to agree.
 */
import { database, phoneFor, ServerTrouble, stripeEvent, type Phone } from './support';
import { emailFor, fillInGig, logIn, newcomer, openMyGig, somewhere } from './support/people';

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

async function requester(trouble?: ServerTrouble) {
  const email = emailFor('Ann');
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann', trouble), location, email);
  return { ann, email, location };
}

/** The payments Stripe took from this phone, one entry per charge. */
function charges(phone: Phone) {
  const taken: string[] = [];
  const pay = phone.device.onPaid;
  phone.device.onPaid = (secret) => {
    taken.push(secret);
    pay(secret);
  };
  return taken;
}

const gigsOf = (email: string) =>
  database(
    `SELECT o.id, o.title, o.status, o."paymentStatus", o."rewardAmount", o."paymentIntentId"
     FROM orders o JOIN users u ON u.id = o."requesterId" WHERE u.email = $1 ORDER BY o."createdAt"`,
    [email],
  );

test('ten rounds in one sitting of closed sheets, late payments, edits and cancels: nothing left behind, each charged once', async () => {
  const { ann, email, location } = await requester();
  const ben = await newcomer(phoneFor('Ben'), location);
  const taken = charges(ann);

  for (let round = 0; round < 10; round++) {
    for (const [name, reward] of [['Keep', `${20 + round}.05`], ['Drop', '15']]) {
      ann.device.card = 'cancel';
      await fillInGig(ann, `${name} ${round}`, reward);
      await ann.answer('Payment needed');
    }

    // The first of the two is paid, every other time after a refused card
    await openMyGig(ann, `Keep ${round}`);
    if (round % 2) {
      ann.device.card = 'decline';
      await ann.tap(/^Pay /);
      await ann.answer('Payment failed');
    }
    ann.device.card = 'pay';
    await ann.tap(`Pay $${20 + round}.05 to publish`);
    await ann.answer('Payment received');
    await ann.sees('Open');
    await ann.goBack();

    // The second is reworded, its payment begun once more, and then given up
    await openMyGig(ann, `Drop ${round}`);
    await ann.tap('Edit gig');
    await ann.type('What do you need done?', `Dropped ${round}`);
    await ann.tap('Save changes');
    await ann.savedChanges();
    await ann.sees(`Dropped ${round}`);
    ann.device.card = 'cancel';
    await ann.tap(/^Pay /);
    await ann.sees(/^Pay /);
    await ann.tap('Cancel gig');
    await ann.answer('Cancel this gig?', 'Cancel gig');
    await ann.answer('Gig cancelled');
    await ann.sees('Cancelled');
    expect(ann.hasButton(/^Pay /)).toBe(false);
    await ann.goBack();
    await ann.goHome();
  }

  const gigs = gigsOf(email);
  expect(gigs.map((g) => [g.title, g.status, g.paymentStatus, Number(g.rewardAmount)])).toEqual(
    Array.from({ length: 10 }, (_, round) => [
      [`Keep ${round}`, 'PENDING', 'PAID', Number(`${20 + round}.05`)],
      [`Dropped ${round}`, 'CANCELLED', 'CANCELLED', 15],
    ]).flat(),
  );
  // Ten charges, each for a gig that stands
  expect(taken.map((secret) => secret.replace('_secret_fake', '')).sort()).toEqual(
    gigs.filter((g) => g.paymentStatus === 'PAID').map((g) => g.paymentIntentId).sort(),
  );

  await ann.tap('My gigs');
  await ann.sees('Posted (20)');
  // Helpers are offered the paid ones only
  const offered = (await ben.call('get', `/orders/nearby?latitude=${location.latitude}&longitude=${location.longitude}&radius=1000`)).orders;
  expect(offered.map((g: { title: string }) => g.title).sort()).toEqual(
    Array.from({ length: 10 }, (_, round) => `Keep ${round}`),
  );
}, 400000);

test('killed while the card page is still loading: the gig waits to be paid, and is charged once', async () => {
  const { ann, email } = await requester(server);
  const taken = charges(ann);
  ann.device.card = 'pay';
  const release = server.hold(/payment-sheet/);
  await fillInGig(ann, 'Gone before the card');
  for (let i = 0; i < 300 && !release.answered(); i++) await ann.rest();
  await ann.closeApp();
  release();
  await ann.openApp();
  expect(ann.device.sheetsShown).toBe(0);

  await openMyGig(ann, 'Gone before the card');
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.sees('Open');
  expect(taken).toHaveLength(1);
  expect(gigsOf(email).map((g) => g.paymentStatus)).toEqual(['PAID']);
});

test("killed on the bank's page: its link opens a new app late and twice, and the gig is paid once", async () => {
  const { ann, email } = await requester();
  const taken = charges(ann);
  // The bank's page stays open: nothing has been approved yet
  ann.device.card = 'wait';
  await fillInGig(ann, 'Bank page');
  for (let i = 0; i < 300 && !ann.device.sheetsShown; i++) await ann.rest();
  await ann.closeApp();
  await ann.openApp();

  const returnFromBank = async () => {
    ann.device.openedWith('pingig://stripe-redirect');
    for (let i = 0; i < 10; i++) await ann.rest();
  };
  await returnFromBank();
  await returnFromBank();
  await ann.sees('Gigs near you');
  expect(ann.device.dialogs).toEqual([]);

  await openMyGig(ann, 'Bank page');
  ann.device.card = 'redirect';
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  // And once more, long after it has done its work
  await returnFromBank();
  await ann.sees('Open');
  expect(ann.device.dialogs).toEqual([]);
  expect(ann.hasButton(/^Pay /)).toBe(false);
  // The stand-in for Stripe reports the same payment again on each return
  expect(new Set(taken).size).toBe(1);
  expect(gigsOf(email).map((g) => g.paymentStatus)).toEqual(['PAID']);
});

test('approved at the bank with the app killed and Stripe not heard yet: pressing Pay charges nothing more', async () => {
  const { ann, email } = await requester();
  const taken = charges(ann);
  ann.device.card = 'wait';
  await fillInGig(ann, 'Approved and gone');
  for (let i = 0; i < 300 && !ann.device.sheetsShown; i++) await ann.rest();
  await ann.closeApp();
  await ann.openApp();
  await openMyGig(ann, 'Approved and gone');
  const [gig] = gigsOf(email);
  await stripeEvent('payment_intent.succeeded', {
    id: gig.paymentIntentId,
    latest_charge: `ch_${gig.id}`,
    metadata: { orderId: gig.id },
  });

  ann.device.card = 'pay';
  await ann.tap(/^Pay /);
  expect((await ann.answer('Nothing to pay')).message).toMatch('already paid');
  await ann.sees('Open');
  expect(ann.hasButton(/^Pay /)).toBe(false);
  expect(ann.device.sheetsShown).toBe(1);
  expect(taken).toEqual([]);
});

test('approved at the bank with the app killed, and Stripe hears during the next start: they are told it is paid', async () => {
  const { ann, email } = await requester();
  ann.device.card = 'wait';
  await fillInGig(ann, 'Approved meanwhile');
  await ann.until(() => ann.device.sheetsShown > 0, 'to see the payment sheet');
  await ann.closeApp();
  await ann.openApp();
  await ann.sees('Gigs near you');
  expect(ann.device.dialogs).toEqual([]);
  const [gig] = gigsOf(email);
  await stripeEvent('payment_intent.succeeded', {
    id: gig.paymentIntentId,
    latest_charge: `ch_${gig.id}`,
    metadata: { orderId: gig.id },
  });
  expect((await ann.answer('Gig posted')).message).toContain('Payment received for "Approved meanwhile"');
  expect(ann.device.dialogs).toEqual([]);
});

test('no way through to Stripe: said in words for people, and the gig can be paid afterwards', async () => {
  const { ann } = await requester();
  ann.device.card = 'no connection';
  await fillInGig(ann, 'Out of reach');
  const { message } = await ann.answer('Payment failed');
  expect(message).toMatch(/connection/);
  expect(message).not.toMatch(/https?:|Exception|hostname/);
  await ann.answer('Payment needed');
  ann.device.card = 'pay';
  await openMyGig(ann, 'Out of reach');
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
});

describe('back from the bank by the icon, for which Android takes the payment sheet down', () => {
  async function atTheBank(title: string) {
    const location = somewhere();
    const email = emailFor('Ann');
    const ann = await newcomer(phoneFor('Ann', undefined, 'android'), location, email);
    ann.device.card = 'wait';
    await fillInGig(ann, title);
    await ann.until(() => ann.device.sheetsShown > 0, 'to see the payment sheet');
    const [gig] = gigsOf(email);
    const approve = () =>
      stripeEvent('payment_intent.succeeded', {
        id: gig.paymentIntentId,
        latest_charge: `ch_${gig.id}`,
        metadata: { orderId: gig.id },
      });
    const byTheIcon = async () => {
      await ann.goTo('background');
      ann.device.dropSheet!();
      await ann.goTo('active');
    };
    return { ann, approve, byTheIcon };
  }

  test('approved, and Stripe hears a moment later: the gig is posted', async () => {
    const { ann, approve, byTheIcon } = await atTheBank('Approved by app');
    await byTheIcon();
    await ann.rest();
    await approve();
    expect((await ann.answer('Gig posted')).message).toContain('Payment received');
    expect(ann.device.dialogs).toEqual([]);
  });

  test('not approved: they hear that it still has to be paid, and can', async () => {
    const { ann, byTheIcon } = await atTheBank('Not approved');
    await byTheIcon();
    await ann.answer('Payment needed');
    expect(ann.device.dialogs).toEqual([]);

    await openMyGig(ann, 'Not approved');
    await ann.tap(/^Pay /);
    await ann.until(() => ann.device.sheetsShown > 1, 'to see the sheet again');
    await byTheIcon();
    ann.device.card = 'pay';
    await ann.tap(/^Pay /);
    await ann.answer('Payment received');
    await ann.sees('Open');
    expect(ann.device.dialogs).toEqual([]);
  });
});

test.each([['the same person', true], ['someone else', false]])(
  'the login runs out with the sheet open, they still pay, and %s logs in: only the payer hears of it',
  async (_, isPayer) => {
    const { ann, email, location } = await requester(server);
    const other = isPayer ? email : emailFor('Ben');
    if (!isPayer) await newcomer(phoneFor('Ben'), location, other);
    ann.device.card = 'wait';
    await fillInGig(ann, 'Paid while logged out');
    await ann.until(() => ann.device.sheetsShown > 0, 'to see the payment sheet');
    server.on(/^GET \/orders\/nearby/, { status: 401, times: 1 });
    await ann.goTo('background');
    await ann.goTo('active');
    await ann.answer('Please log in again');
    const [gig] = gigsOf(email);
    await stripeEvent('payment_intent.succeeded', {
      id: gig.paymentIntentId,
      latest_charge: `ch_${gig.id}`,
      metadata: { orderId: gig.id },
    });
    ann.device.closeSheet?.();
    await logIn(ann, other);
    await ann.sees('Gigs near you');
    if (isPayer) {
      expect((await ann.answer('Gig posted')).message).toContain('Payment received for "Paid while logged out"');
    } else {
      for (let i = 0; i < 20; i++) await ann.rest();
    }
    expect(ann.device.dialogs).toEqual([]);
  },
);

test.each([
  ['its answer comes after all', true],
  ['it never answers', false],
])('the card page takes so long that they pay from the gig page first, then %s: no word that it still needs paying', async (_, answers) => {
  const { ann, email } = await requester(server);
  const taken = charges(ann);
  ann.device.card = 'pay';
  const release = server.hold(/payment-sheet/);
  await fillInGig(ann, 'Slow to load');
  for (let i = 0; i < 300 && !release.answered(); i++) await ann.rest();
  await openMyGig(ann, 'Slow to load');
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.sees('Open');

  // The first try ends at last: with its answer, or given up by the app
  if (answers) release();
  await ann.goBack();
  await ann.tap('Nearby');
  const posting = () => ann.elements().some((n) => n.props.accessibilityLabel === 'Post a gig' && n.props.accessibilityState?.busy);
  for (let i = 0; i < 1500 && posting(); i++) await ann.rest();
  expect(posting()).toBe(false);
  expect(ann.device.dialogs.map((d) => [d.title, d.message])).toEqual([]);
  expect(ann.device.sheetsShown).toBe(1);
  expect(taken).toHaveLength(1);
  expect(gigsOf(email).map((g) => g.paymentStatus)).toEqual(['PAID']);
}, 120000);
