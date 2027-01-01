/** Screens left open while the world changed, and every button on them tapped late. */
import { database, phoneFor, stripeEvent, type Phone } from './support';
import { accept, chat, newcomer, openMyGig, openNearbyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';
import { PIN } from './support/pin';

/** The app calls a job a gig. */
const OTHER_WORDS = /\b(orders?|tasks?)\b/i;

async function annAndBen() {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const ben = await newcomer(phoneFor('Ben'), location);
  await setUpPayouts(ben);
  return [ann, ben] as const;
}

/** Ann's gig, taken by Ben, open on both phones. */
async function underWay(title: string) {
  const [ann, ben] = await annAndBen();
  const id = await paidGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await openMyGig(ann, title);
  return { ann, ben, id };
}

/** The next pop-up. Its title must say what happened, and it must speak of gigs. */
async function told(phone: Phone) {
  await phone.dialogSays(/./);
  const { title, message = '' } = phone.device.dialogs.pop()!;
  return { title, message };
}

function plain({ title, message }: { title: string; message: string }) {
  expect(title).not.toBe('Error');
  expect(`${title}. ${message}`).not.toMatch(OTHER_WORDS);
}

test('a list row and a map card for a gig cancelled since: said plainly, then gone', async () => {
  const [ann, ben] = await annAndBen();
  const first = await paidGig(ann, 'Sweep the path');
  await ben.pullToRefresh();
  await ben.sees('Sweep the path');
  await ann.call('post', `/orders/${first}/cancel`);
  await ben.tap('Sweep the path');
  const fromList = await told(ben);
  await ben.sees('Gigs near you');
  await ben.doesNotSee('Sweep the path');

  const second = await paidGig(ann, 'Bring in the bins');
  await ben.tap('Map');
  await ben.sees('1 gig within 2 km');
  await ben.tap(PIN);
  await ben.sees('Bring in the bins');
  await ann.call('post', `/orders/${second}/cancel`);
  await ben.tap('Bring in the bins');
  const fromMap = await told(ben);
  await ben.sees('0 gigs within 2 km');
  await ben.doesNotSee('Bring in the bins');

  plain(fromList);
  plain(fromMap);
});

test('"Pay" tapped after the gig was paid on another phone: no second sheet, and it shows as open', async () => {
  const [ann] = await annAndBen();
  ann.device.card = 'cancel';
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'Hang a mirror');
  await ann.type('Reward in dollars', '20');
  await ann.tap('Continue to payment');
  await ann.answer('Payment needed');
  await openMyGig(ann, 'Hang a mirror');

  const [{ id }] = await ann.myGigs();
  const sheet = await ann.call('post', `/payments/orders/${id}/payment-sheet`);
  const intent = sheet.paymentIntentClientSecret.replace('_secret_fake', '');
  await stripeEvent('payment_intent.succeeded', { id: intent, latest_charge: `ch_${id}`, metadata: { orderId: id } });

  await ann.tap(/^Pay /);
  const said = await told(ann);
  await ann.sees('Open');
  expect(ann.device.sheetsShown).toBe(1);
  expect(ann.hasButton(/^Pay /)).toBe(false);
  plain(said);
});

test('"Cancel gig" tapped after it was cancelled on another phone', async () => {
  const [ann] = await annAndBen();
  const id = await paidGig(ann, 'Wash the car');
  await openMyGig(ann, 'Wash the car');
  await ann.call('post', `/orders/${id}/cancel`);
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  const said = await told(ann);
  await ann.sees('Cancelled');
  expect(ann.hasButton('Cancel gig')).toBe(false);
  plain(said);
});

test('"Accept" tapped after being blocked: the gig goes, in plain words', async () => {
  const [ann, ben] = await annAndBen();
  await paidGig(ann, 'Oil a hinge');
  await openNearbyGig(ben, 'Oil a hinge');
  const { user } = await ben.call('get', '/users/me');
  await ann.call('post', `/users/${user.id}/block`);
  await ben.tap(/^Accept for \$/);
  await ben.answer('Accept this gig?', 'Accept');
  const said = await told(ben);
  await ben.sees('Gigs near you');
  await ben.doesNotSee('Oil a hinge');
  plain(said);
});

test('"Mark as done" tapped after doing so on another phone', async () => {
  const { ben, id } = await underWay('Stack the wood');
  await ben.call('post', `/orders/${id}/mark-done`);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  const said = await told(ben);
  await ben.sees('Waiting for confirmation');
  expect(ben.hasButton('Mark as done')).toBe(false);
  plain(said);
});

test('"Mark as done" tapped after dropping out on another phone', async () => {
  const { ben, id } = await underWay('Feed the cat');
  await ben.call('post', `/orders/${id}/cancel`);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  const said = await told(ben);
  await ben.sees('Open');
  expect(ben.hasButton(/^Accept for/)).toBe(true);
  plain(said);
});

test('"Drop out" tapped after dropping out on another phone', async () => {
  const { ben, id } = await underWay('Water the lawn');
  await ben.call('post', `/orders/${id}/cancel`);
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  const said = await told(ben);
  await ben.sees('Open');
  expect(ben.hasButton(/^Accept for/)).toBe(true);
  plain(said);
});

test('"Report a problem" tapped after confirming on another phone', async () => {
  const { ann, ben, id } = await underWay('Sort the shed');
  await ben.call('post', `/orders/${id}/mark-done`);
  await ann.answer('Gig updated');
  await ann.sees('Is the work done?');
  await ann.call('post', `/orders/${id}/complete`);
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  const said = await told(ann);
  await ann.sees('Completed');
  expect(ann.hasButton('Report a problem')).toBe(false);
  plain(said);
});

test('"Agree to cancel" tapped after declining on another phone', async () => {
  const { ann, ben, id } = await underWay('Paint a gate');
  await ann.call('post', `/orders/${id}/cancel`);
  await ben.answer('Gig updated');
  await ben.sees('Agree to cancel');
  await ben.call('post', `/orders/${id}/cancel-request/decline`);
  await ben.tap('Agree to cancel');
  await ben.answer('Agree to cancel?', 'Agree');
  const said = await told(ben);
  await ben.sees('Cancellation declined');
  expect(ben.hasButton('Agree to cancel')).toBe(false);
  plain(said);
});

test('writing in a chat left open after dropping out on another phone', async () => {
  const { ben, id } = await underWay('Fold the chairs');
  await ben.tap('Chat with Ann');
  await ben.type('Type a message', '');
  await ben.call('post', `/orders/${id}/cancel`);
  await chat(ben, 'Still coming');
  const said = await told(ben);
  await ben.sees('Still coming');
  plain(said);
});

test('a chat that is opened after dropping out on another phone says why it stays closed', async () => {
  const { ben, id } = await underWay('Carry the chairs');
  await ben.call('post', `/orders/${id}/cancel`);
  await ben.tap('Chat with Ann');
  await ben.sees("This chat isn't yours any more");
  // Nothing is wrong with the connection, and trying again would not help
  expect(ben.reads(/connection/)).toBe(false);
  expect(ben.hasButton('Try again')).toBe(false);
});

test('chat left open after the gig was completed: a message nobody can open must not look sent', async () => {
  const { ann, ben, id } = await underWay('Fix the tap');
  await ben.tap('Chat with Ann');
  await ben.type('Type a message', '');
  await ben.call('post', `/orders/${id}/mark-done`);
  await ann.answer('Gig updated');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ben.answer('Gig updated');

  await chat(ben, 'I left my wrench at yours');
  for (let i = 0; i < 15; i++) await ben.rest();
  const refused = ben.device.dialogs.some((d) => d.title === 'Message not sent');
  ben.putAway();
  // Either it is refused, or Ann still has a way to read it
  await ann.sees('Completed');
  expect(refused || ann.hasButton(/chat/i)).toBe(true);
});

test('pop-ups about a dispute and about payouts speak of gigs too', async () => {
  const [ann, ben] = await annAndBen();
  const location = ann.device.location;
  const cat = await newcomer(phoneFor('Cat'), location);
  const id = await paidGig(ann, 'Clear the drive');
  await openNearbyGig(cat, 'Clear the drive');
  await cat.tap(/^Accept for \$/);
  await cat.answer('Accept this gig?', 'Accept');
  const payouts = await told(cat);

  await ben.call('post', `/orders/${id}/accept`);
  await openMyGig(ben, 'Clear the drive', 'Helping');
  await ben.call('post', `/orders/${id}/mark-done`);
  await ann.call('post', `/orders/${id}/dispute`);
  await ben.sees(/reported a problem/);
  const dispute = await told(ben);

  expect([payouts, dispute].filter(({ message }) => OTHER_WORDS.test(message))).toEqual([]);
});

test('unblocking someone already unblocked on another phone just clears the row', async () => {
  const [ann, ben] = await annAndBen();
  const { user } = await ben.call('get', '/users/me');
  await ann.call('post', `/users/${user.id}/block`);
  await ann.tap('Profile');
  await ann.sees('Blocked people');
  // As unblocking on the other phone would
  database('DELETE FROM user_blocks WHERE "blockedId" = $1', [user.id]);
  await ann.tap(/^Unblock /);
  await ann.answer('Unblock Ben?', 'Unblock');
  await ann.doesNotSee('Blocked people');
  expect(ann.device.dialogs).toEqual([]);
});
