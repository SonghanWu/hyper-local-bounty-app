/**
 * What reading the app's code turned up, each as what a person would go through.
 */
import { phoneFor, stripeEvent, type Phone } from './support';
import { accept, fillInGig, neighbours, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';

async function takenGig(title: string) {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await openMyGig(ann, title);
  return [ann, ben];
}

async function rest(phone: Phone, times = 5) {
  for (let i = 0; i < times; i++) await phone.rest();
}

test('location taken away in Settings (iPhone): Post a gig says to allow it, not to go to a window', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  ann.device.locationAllowed = false;
  // To Settings and back
  await ann.leaveAndReturn();
  await fillInGig(ann, 'Carry a box');
  expect(await ann.dialogSays(/./)).toBe(true);
  expect(ann.device.dialogs.at(-1)!.title).toBe('Location needed');
});

test('a reported problem: both gig pages tell until when to explain before the automatic review', async () => {
  const [ann, ben] = await takenGig('Paint a door');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.answer('Gig updated');
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ben.answer('Gig updated');
  for (const phone of [ann, ben]) {
    await phone.sees('Problem reported');
    expect(phone.lines().join('\n')).toMatch(/in the chat by \w+ \d+, \d{4}, /);
  }
});

test('a declined cancellation: both gig pages tell until when to explain before the automatic review', async () => {
  const [ann, ben] = await takenGig('Mow a lawn');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ben.answer('Gig updated');
  await ben.tap('Decline');
  await ben.answer('Decline cancellation?', 'Decline');
  await ann.answer('Gig updated');
  for (const phone of [ann, ben]) {
    await phone.sees('Cancellation declined');
    expect(phone.lines().join('\n')).toMatch(/in the chat by \w+ \d+, \d{4}, /);
  }
});

test('tapping the "You are far from this gig" notification opens that gig', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const ben = await newcomer(phoneFor('Ben'), spot);
  await postGig(ann, 'Walk a dog');
  await openNearbyGig(ben, 'Walk a dog');
  await accept(ben);
  await ben.goHome();
  await ben.tap('Nearby');
  await ben.toggle('Share my location');
  await rest(ben);
  await ben.walkTo({ latitude: spot.latitude + 0.01, longitude: spot.longitude });
  await rest(ben);
  await ben.answer('You are far from this gig');
  const note = ben.device.notified.find((n) => n.title === 'You are far from this gig') as any;
  // On Android, in the channel the person can set up; without one it is "Miscellaneous"
  expect(note.channel).toBe('default');
  ben.device.tapNotification(note.data ?? {});
  await rest(ben);
  expect(ben.reads('Requester')).toBe(true);
});

test('notifications refused: "Alerts for new gigs" does not sit there switched on without a word', async () => {
  const sam = phoneFor('Sam');
  sam.device.notificationsAllowed = false;
  await newcomer(sam);
  await sam.sees('Alerts for new gigs');
  const isOn = () =>
    sam.elements().find((n) => n.props.accessibilityLabel === 'Alerts for new gigs' && n.props.onChange)!.props.value;
  const saysWhy = sam.reads(/notifications (are )?(off|turned off|not allowed)|allow notifications/i);
  expect({ switchedOn: isOn(), saysWhy }).not.toEqual({ switchedOn: true, saysWhy: false });
});

test('alerts switched off: Profile does not promise a notification for gigs posted nearby', async () => {
  const sam = await newcomer(phoneFor('Sam'));
  await sam.toggle('Alerts for new gigs');
  await sam.tap('Profile');
  await sam.sees('Tell me about new gigs within');
  expect(sam.reads(/^We send a notification when someone posts that close to you\.$/)).toBe(false);
});

test('a chargeback: the requester is not asked to pause work they are not doing', async () => {
  const [ann, ben] = await takenGig('Fix a tap');
  await stripeEvent('charge.dispute.created', { id: `dp_${Date.now()}`, payment_intent: ann.device.lastPayment });
  await ben.answer('Gig updated');
  await ann.leaveAndReturn();
  await ann.sees('Payment on hold');
  expect(ann.lines().join('\n')).not.toMatch(/Please pause the work/);
});
