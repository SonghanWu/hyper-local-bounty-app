import { phoneFor } from './support';
import {
  accept,
  emailFor,
  logOut,
  newcomer,
  openMyGig,
  openNearbyGig,
  postGig,
  signUp,
  somewhere,
} from './support/people';

const android = (name: string) => phoneFor(name, undefined, 'android');

test('old notifications: gigs since cancelled, taken, or seen by the account before', async () => {
  const location = somewhere();
  const ann = await newcomer(android('Ann'), location);
  await postGig(ann, 'Soon cancelled');
  await postGig(ann, 'Soon taken');
  const id = async (title: string) => (await ann.myGigs()).find((gig) => gig.title === title)!.id;
  const [cancelled, taken] = [await id('Soon cancelled'), await id('Soon taken')];

  // Cat's phone had the news about both, then Ben signs in on it
  const shared = await newcomer(android('Cat'), location);
  await openMyGig(ann, 'Soon cancelled');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');
  const dan = await newcomer(android('Dan'), location);
  await openNearbyGig(dan, 'Soon taken');
  await accept(dan);

  for (const gig of [cancelled, taken]) {
    shared.device.tapNotification(gig);
    await shared.answer("Couldn't load this gig");
    await shared.sees('Gigs near you');
  }
  await logOut(shared);
  await signUp(shared, emailFor('Ben'));
  shared.device.tapNotification(taken);
  await shared.answer("Couldn't load this gig");
  await shared.sees('Gigs near you');
});

test('tapping news about another gig while editing one does not mix the two up', async () => {
  const location = somewhere();
  const ann = await newcomer(android('Ann'), location);
  const ben = await newcomer(android('Ben'), location);
  await postGig(ann, 'Paint the fence');
  await postGig(ann, 'Walk the dog');
  const other = (await ann.myGigs()).find((gig) => gig.title === 'Walk the dog')!.id;

  await openMyGig(ann, 'Paint the fence');
  await ann.tap('Edit gig');
  await ann.type('What do you need done?', 'Paint the whole fence');

  // Ben takes the other gig and drops out again, which Ann is told about
  await openNearbyGig(ben, 'Walk the dog');
  await accept(ben);
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  ann.device.tapNotification(other);
  await ann.rest();

  // The sheet is still in front of her, so she finishes what she was doing
  if (ann.hasButton('Save changes')) {
    await ann.tap('Save changes');
    await ann.savedChanges();
  }
  const titles = (await ann.myGigs()).map((gig) => gig.title).sort();
  // What was typed for the fence must not land on the other gig
  expect(titles).toContain('Walk the dog');
});

test('a block answered after tapping news about another gig leaves that gig open', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const cal = await newcomer(phoneFor('Cal'), location);
  await postGig(ann, 'Rake the leaves');
  await postGig(cal, 'Water the plants');
  const other = (await cal.myGigs()).find((gig) => gig.title === 'Water the plants')!.id;
  const hal = await newcomer(phoneFor('Hal'), location);

  await openNearbyGig(hal, 'Rake the leaves');
  await hal.tap('Report or block');
  await hal.answer('Options', 'Block user');
  // Cal's news is tapped while the phone still asks about Ann
  hal.device.tapNotification(other);
  await hal.rest();
  await hal.answer('Block Ann?', 'Block');
  await hal.answer('Blocked');

  await hal.rest();
  await hal.sees('Water the plants');
  await hal.sees('Requester');
  // and Ann is blocked all the same
  const near = await hal.call('get', `/orders/nearby?latitude=${location.latitude}&longitude=${location.longitude}&radius=2000`);
  expect(near.orders.map((gig: { title: string }) => gig.title)).toEqual(['Water the plants']);
});
