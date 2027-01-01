/**
 * Long days with the same accounts all the way: both roles at once, a helper swap
 * in the middle of everything, and an afternoon where one thing after another
 * goes wrong. After each step the screens and the database say the same.
 */
import fs from 'fs';
import { database, mailedCode, Network, phoneFor, stripeEvent, type Phone } from './support';
import {
  accept,
  chat,
  chatIsLive,
  emailFor,
  fillInGig,
  newcomer,
  openMyGig,
  openNearbyGig,
  PASSWORD,
  postGig,
  somewhere,
} from './support/people';
import { setUpPayouts } from './support/seed';

const field = (phone: Phone): string | undefined =>
  phone.elements().find((n) => n.props.placeholder === 'Type a message')?.props.value;

/** For what takes longer than the usual patience, such as a phone giving up on a position. */
async function patiently(phone: Phone, done: () => boolean, what: string) {
  for (let i = 0; i < 400 && !done(); i++) await phone.rest();
  await phone.until(done, what);
}

let network: Network;
beforeEach(async () => (network = await Network.start()));
afterEach(() => network.stop());

const gigId = (title: string, email: string) =>
  database('SELECT o.id FROM orders o JOIN users u ON u.id = o."requesterId" WHERE u.email = $1 AND o.title = $2', [
    email,
    title,
  ])[0].id as string;

/** "status paymentStatus reward helper" */
function record(id: string) {
  const [row] = database(
    `SELECT o.status, o."paymentStatus" paid, o."rewardAmount"::float reward, h.name helper
     FROM orders o LEFT JOIN users h ON h.id = o."helperId" WHERE o.id = $1`,
    [id],
  );
  return [row.status, row.paid, row.reward, row.helper ?? '-'].join(' ');
}

/** Who wrote what about this gig, in order. */
const said = (id: string) =>
  database(
    `SELECT u.name, m.message FROM chat_messages m JOIN users u ON u.id = m."senderId"
     WHERE m."orderId" = $1 ORDER BY m."createdAt"`,
    [id],
  ).map((row) => `${row.name}: ${row.message}`);

/** Every row of the wallet as "what | how much", in any order. */
async function wallet(phone: Phone, expected: string[]) {
  await phone.goHome();
  await phone.tap('Wallet');
  for (const row of expected) await phone.sees(row.split(' | ')[0]);
  if (!expected.length) await phone.sees('No payments yet');
  const rows = () => {
    const lines = phone.lines();
    return lines
      .flatMap((line, i) =>
        /^(Paid|Earned|Refunded)[^:]*:/.test(line)
          ? [`${line} | ${lines.slice(i).find((l) => /^[−+]\$/.test(l))}`]
          : [],
      )
      .sort();
  };
  const wanted = [...expected].sort();
  for (let i = 0; i < 50 && rows().join() !== wanted.join(); i++) await phone.rest();
  expect(rows()).toEqual(wanted);
}

async function tabCounts(phone: Phone, posted: number, helping: number) {
  await phone.goHome();
  await phone.tap('My gigs');
  await phone.sees(`Posted (${posted})`);
  await phone.sees(`Helping (${helping})`);
}

/** Tap the notification about this gig, wherever they are, and end up on its page. */
async function notified(phone: Phone, id: string, title: string) {
  phone.device.tapNotification(id);
  await phone.until(() => phone.reads(title) && phone.reads('Requester'), `the page of ${title}`);
}

/** News of a gig pops up whenever it likes; wait for it and put it away. */
async function news(phone: Phone) {
  await phone.answer('Gig updated');
}

/** The same when other news may have come first. Put away too early, it would pop up over the next tap. */
async function hearsItIsDone(phone: Phone, title: string) {
  await phone.until(() => phone.news().some((n) => n.message?.includes(`finished "${title}"`)), `news that ${title} is done`);
  phone.putAway();
}

test('requester and helper on the same day: three chats, two drafts, and both sides add up', async () => {
  const spot = somewhere();
  const [adaMail, boMail] = [emailFor('Ada'), emailFor('Bo')];
  const ada = await newcomer(phoneFor('Ada'), spot, adaMail);
  const bo = await newcomer(phoneFor('Bo'), spot, boMail);
  const cy = await newcomer(phoneFor('Cy'), spot);
  for (const phone of [ada, bo, cy]) await setUpPayouts(phone);

  await postGig(ada, 'Walk the dog');
  await postGig(ada, 'Wash the car');
  await postGig(bo, 'Fix the shelf', '30');
  const dog = gigId('Walk the dog', adaMail);
  const car = gigId('Wash the car', adaMail);
  const shelf = gigId('Fix the shelf', boMail);
  await tabCounts(ada, 2, 0);

  await openNearbyGig(bo, 'Walk the dog');
  await accept(bo);
  await openNearbyGig(ada, 'Fix the shelf');
  await accept(ada);
  expect(record(dog)).toBe('ACCEPTED PAID 20 Bo');
  expect(record(shelf)).toBe('ACCEPTED PAID 30 Ada');
  await tabCounts(ada, 2, 1);
  await tabCounts(bo, 1, 1);

  // The car gig: edited, then posted again at a better price
  await openMyGig(ada, 'Wash the car');
  await ada.tap('Edit gig');
  await ada.type('Details (optional)', 'The hose is by the door');
  await ada.tap('Save changes');
  await ada.savedChanges();
  await ada.sees('The hose is by the door');
  expect(database('SELECT description FROM orders WHERE id = $1', [car])[0].description).toBe('The hose is by the door');
  await ada.tap('Cancel gig');
  await ada.answer('Cancel this gig?', 'Cancel gig');
  await ada.answer('Gig cancelled');
  await ada.sees('Cancelled');
  expect(record(car)).toBe('CANCELLED REFUNDED 20 -');
  await ada.goHome();
  await postGig(ada, 'Wash the car and van', '35');
  const van = gigId('Wash the car and van', adaMail);
  await openNearbyGig(cy, 'Wash the car and van');
  expect(cy.reads('Wash the car')).toBe(false);
  await accept(cy);
  expect(record(van)).toBe('ACCEPTED PAID 35 Cy');
  await tabCounts(ada, 3, 1);

  // Three chats, moving between them by notification with two drafts half written
  await notified(ada, dog, 'Walk the dog');
  await ada.tap('Chat with Bo');
  await ada.type('Type a message', 'The leash is');
  await notified(ada, shelf, 'Fix the shelf');
  await ada.tap('Chat with Bo');
  await ada.until(() => field(ada) === '', 'an empty field for the shelf');
  await chat(ada, 'I have a drill');
  await ada.sees('I have a drill');
  await notified(ada, van, 'Wash the car and van');
  await ada.tap('Chat with Cy');
  await ada.until(() => field(ada) === '', 'an empty field for the van');
  await ada.type('Type a message', 'Park behind');
  await notified(ada, dog, 'Walk the dog');
  await ada.tap('Chat with Bo');
  await ada.until(() => field(ada) === 'The leash is', 'the dog draft');
  expect(ada.reads('I have a drill')).toBe(false);
  await ada.tap('send');
  await ada.until(() => field(ada) === '', 'the dog draft to go');
  await notified(ada, van, 'Wash the car and van');
  await ada.tap('Chat with Cy');
  await ada.until(() => field(ada) === 'Park behind', 'the van draft');
  await ada.tap('send');
  await ada.until(() => said(van).length === 1, 'the van message to arrive');
  expect(said(dog)).toEqual(['Ada: The leash is']);
  expect(said(shelf)).toEqual(['Ada: I have a drill']);
  expect(said(van)).toEqual(['Ada: Park behind']);

  // Bo confirms the shelf Ada did
  await ada.goHome();
  await openMyGig(ada, 'Fix the shelf', 'Helping');
  await ada.tap('Mark as done');
  await ada.answer('Work finished?', 'Mark as done');
  await ada.sees('Waiting for confirmation');
  await bo.goHome();
  bo.putAway();
  await openMyGig(bo, 'Fix the shelf');
  await bo.tap("Confirm it's done");
  await bo.answer('Is the work done?', 'Complete');
  await bo.answer('Gig completed');
  await news(ada);
  await ada.sees('Completed');
  expect(record(shelf)).toBe('COMPLETED PAID_OUT 30 Ada');

  // Ada confirms the dog
  await notified(ada, dog, 'Walk the dog');
  await ada.tap("Confirm it's done");
  await ada.answer('Is the work done?', 'Complete');
  await ada.answer('Gig completed');
  await ada.sees('Completed');
  expect(record(dog)).toBe('COMPLETED PAID_OUT 20 Bo');
  expect(record(van)).toBe('ACCEPTED PAID 35 Cy');

  await tabCounts(ada, 3, 1);
  await tabCounts(bo, 1, 1);
  await wallet(ada, [
    'Paid: Walk the dog | −$20.00',
    'Paid: Wash the car | −$20.00',
    'Refunded: Wash the car | +$20.00',
    'Paid: Wash the car and van | −$35.00',
    'Earned: Fix the shelf | +$25.50',
  ]);
  await wallet(bo, ['Paid: Fix the shelf | −$30.00', 'Earned: Walk the dog | +$17.00']);
  await wallet(cy, []);
});

test('the helper swaps mid-chat and then takes another gig: everything stays with its person', async () => {
  const spot = somewhere();
  const annMail = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann'), spot, annMail);
  const hal = await newcomer(phoneFor('Hal'), spot);
  const ivy = await newcomer(phoneFor('Ivy'), spot);
  for (const phone of [hal, ivy]) await setUpPayouts(phone);
  await postGig(ann, 'Rake the leaves');
  const leaves = gigId('Rake the leaves', annMail);

  await openNearbyGig(hal, 'Rake the leaves');
  await accept(hal);
  await hal.tap('Chat with Ann');
  await chat(hal, 'Hal can come at two');
  await hal.sees('Hal can come at two');
  await hal.goBack();
  ann.putAway();
  await notified(ann, leaves, 'Rake the leaves');
  await ann.tap('Chat with Hal');
  await ann.sees('Hal can come at two');
  await ann.type('Type a message', 'Hal, the gate is');

  await hal.tap('Cancel gig');
  await hal.answer('Drop out of this gig?', 'Drop out');
  await hal.answer('You dropped out');
  expect(record(leaves)).toBe('PENDING PAID 20 -');
  await hal.goHome();
  ivy.putAway();
  await openNearbyGig(ivy, 'Rake the leaves');
  await accept(ivy);
  expect(record(leaves)).toBe('ACCEPTED PAID 20 Ivy');

  // Ann never left the chat
  await ann.until(() => field(ann) === '', 'an empty field for Ivy');
  await ann.until(() => ann.news().some((n) => n.message?.startsWith('Ivy accepted')), 'the news of Ivy');
  ann.putAway();
  await chat(ann, 'Welcome Ivy');
  await ann.until(() => said(leaves).includes('Ann: Welcome Ivy'), 'the message to arrive');
  await ivy.tap('Chat with Ann');
  await ivy.sees('Welcome Ivy');
  expect(ivy.reads('Hal can come at two')).toBe(false);
  await chat(ivy, 'Ivy on the way');
  await ann.sees('Ivy on the way');

  // Hal takes another gig of Ann's
  await ann.goHome();
  await hal.goHome();
  await postGig(ann, 'Water the roses', '25');
  const roses = gigId('Water the roses', annMail);
  await openNearbyGig(hal, 'Water the roses');
  await accept(hal);
  ann.putAway();
  await notified(ann, roses, 'Water the roses');
  await ann.sees('Hal');
  expect(ann.reads('Ivy')).toBe(false);
  await ann.tap('Chat with Hal');
  await ann.until(() => field(ann) !== undefined, 'the chat');
  expect(ann.reads('Ivy on the way')).toBe(false);
  expect(ann.reads('Hal can come at two')).toBe(false);
  await chat(ann, 'Roses are out front');
  await ann.until(() => said(roses).length === 1, 'the message to arrive');
  await hal.tap('Chat with Ann');
  await hal.sees('Roses are out front');
  expect(hal.reads('Welcome Ivy')).toBe(false);
  expect(said(roses)).toEqual(['Ann: Roses are out front']);

  // An old notification about the leaves brings Hal nothing of Ivy's
  hal.device.tapNotification(leaves);
  await hal.answer(/Couldn't load this gig|No longer available/);
  expect(hal.reads('Ivy on the way')).toBe(false);

  // Ann reports Hal from the gig he left
  await ann.goHome();
  await openMyGig(ann, 'Rake the leaves');
  await ann.tap('Report or block');
  await ann.answer('Who is this about?', 'Hal');
  await ann.answer('Options', 'Report');
  await ann.answer('Why are you reporting this?', 'Spam');
  await ann.answer('Report sent');
  const reports = database(
    'SELECT u.name FROM reports r JOIN users u ON u.id = r."reportedUserId" WHERE r."orderId" = $1',
    [leaves],
  );
  expect(reports).toEqual([{ name: 'Hal' }]);

  // Both finished; each is paid for their own
  for (const [helper, title] of [[ivy, 'Rake the leaves'], [hal, 'Water the roses']] as const) {
    await helper.goHome();
    await openMyGig(helper, title, 'Helping');
    await helper.tap('Mark as done');
    await helper.answer('Work finished?', 'Mark as done');
    await helper.sees('Waiting for confirmation');
    await ann.goHome();
    ann.putAway();
    await openMyGig(ann, title);
    await ann.sees(helper.owner);
    await ann.tap("Confirm it's done");
    await ann.answer('Is the work done?', 'Complete');
    await ann.answer('Gig completed');
    await ann.sees('Completed');
  }
  expect(record(leaves)).toBe('COMPLETED PAID_OUT 20 Ivy');
  expect(record(roses)).toBe('COMPLETED PAID_OUT 25 Hal');
  await tabCounts(ann, 2, 0);
  await tabCounts(hal, 0, 1);
  await tabCounts(ivy, 0, 1);
  await wallet(ann, ['Paid: Rake the leaves | −$20.00', 'Paid: Water the roses | −$25.00']);
  await wallet(hal, ['Earned: Water the roses | +$21.25']);
  await wallet(ivy, ['Earned: Rake the leaves | +$17.00']);
});

test('a bad afternoon: no code mail, no position, lost messages, killed while paying; done and paid once', async () => {
  const spot = somewhere();
  const max = await newcomer(phoneFor('Max'), spot);
  await setUpPayouts(max);

  const ann = phoneFor('Ann', network);
  ann.device.location = { ...spot };
  ann.device.gpsMs = Infinity;
  ann.device.lastKnown = null;
  await ann.openApp();
  const email = emailFor('unlucky', 'example.org');
  await ann.tap('Create account');
  await ann.type('Name', 'Ann');
  await ann.type('Email', email);
  await ann.type('Password', PASSWORD);
  await ann.type('Confirm password', PASSWORD);
  await ann.tap('Create account');
  await ann.sees(/We couldn't send a code to/);
  await ann.tap('Send a new code');
  await ann.answer('Code sent');
  await ann.type('6-digit code', await mailedCode(email));
  await ann.tap('Verify email');
  await ann.answer('Email verified');

  await ann.sees('Gigs near you');
  // Home gives up looking after 20 seconds, then lets a gig be written
  await patiently(ann, () => ann.hasButton('Post a gig') && ann.reads("Can't find your location"), 'Home to give up');
  await fillInGig(ann, 'Carry the sofa', '40');
  await patiently(ann, () => ann.device.dialogs.length > 0, 'word about the location');
  await ann.answer("Can't find your location");
  expect(database('SELECT count(*)::int n FROM orders o JOIN users u ON u.id = o."requesterId" WHERE u.email = $1', [email])[0].n).toBe(0);
  ann.device.gpsMs = 0;

  // Killed the moment the card has been charged
  const paid = new Promise<void>((resolve) => {
    const pay = ann.device.onPaid;
    ann.device.onPaid = (secret) => (pay(secret), resolve());
  });
  await ann.tap('Continue to payment');
  await paid;
  await ann.closeApp();
  await ann.openApp();
  await ann.answer('Gig posted'); // nobody had told them yet
  await openMyGig(ann, 'Carry the sofa');
  await ann.sees('Open');
  const sofa = gigId('Carry the sofa', email);
  expect(record(sofa)).toBe('PENDING PAID 40 -');
  expect(ann.hasButton(/^Pay /)).toBe(false);
  expect(ann.device.sheetsShown).toBe(1);

  await openNearbyGig(max, 'Carry the sofa');
  await accept(max);
  await news(ann);
  await ann.tap('Chat with Max');
  await max.tap('Chat with Ann');
  // Both chats have loaded before the connection goes bad
  for (const phone of [ann, max]) await phone.until(() => field(phone) !== undefined, 'the chat');

  await chatIsLive(ann);

  // Messages go nowhere for a while
  network.swallows = 'up';
  await chat(ann, 'Third floor');
  await ann.answer('Slow connection');
  expect(said(sofa)).toEqual(['Ann: Hello']);
  await ann.until(() => field(ann) === 'Third floor', 'the words back in the field');
  network.swallows = null;
  network.cut();
  network.restore();
  await ann.tap('send');
  await max.sees('Third floor');
  expect(said(sofa)).toEqual(['Ann: Hello', 'Ann: Third floor']);

  // The connection for news comes back by itself, apart from the chat's
  await ann.isLive();
  await max.goBack();
  await max.tap('Mark as done');
  await max.answer('Work finished?', 'Mark as done');
  await max.sees('Waiting for confirmation');

  // Confirmed, but the answer never arrives
  await hearsItIsDone(ann, 'Carry the sofa');
  await notified(ann, sofa, 'Carry the sofa');
  await ann.tap("Confirm it's done");
  network.swallows = 'down';
  await ann.answer('Is the work done?', 'Complete');
  await ann.until(() => record(sofa).startsWith('COMPLETED'), 'the server to complete it');
  await ann.closeApp();
  network.swallows = null;
  await ann.openApp();
  await openMyGig(ann, 'Carry the sofa');
  await ann.sees('Completed');
  expect(ann.hasButton("Confirm it's done")).toBe(false);

  // Stripe says it again
  const [gig] = await ann.myGigs();
  await stripeEvent('payment_intent.succeeded', { id: gig.paymentIntentId, latest_charge: `ch_${sofa}`, metadata: { orderId: sofa } });
  expect(record(sofa)).toBe('COMPLETED PAID_OUT 40 Max');
  const payouts = () => fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8').split(`Stripe payout for order ${sofa}:`).length - 1;
  await ann.until(() => payouts() > 0, 'the payout');
  expect(payouts()).toBe(1);
  await wallet(ann, ['Paid: Carry the sofa | −$40.00']);
  await wallet(max, ['Earned: Carry the sofa | +$34.00']);
});
