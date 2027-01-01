/** Stamps: earned by finishing a gig, seen on that gig and in the profile, by their owner only. */
import { Network, phoneFor } from './support';
import { doOneGig, neighbours, newcomer, openMyGig } from './support/people';

test('a first gig gives each of the two their own stamps, on the gig and in the profile', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await ben.tap('Profile');
  await ben.sees('0 of 8');
  await ben.tap('First favor, 0 of 1');
  await ben.sees('0 of 1 so far');
  await ben.tap('Close');

  await doOneGig(ann, ben, 'Fetch a parcel');

  await openMyGig(ben, 'Fetch a parcel', 'Helping');
  await ben.sees('This gig earned you stamps');
  await ben.sees('First favor, Quick start');
  await ben.goBack();
  await ben.tap('Profile');
  await ben.sees('2 of 8');
  await ben.tap('First favor, earned');
  await ben.sees('Earned');
  await ben.tap('Close');

  await openMyGig(ann, 'Fetch a parcel');
  await ann.sees('This gig earned you a stamp');
  await ann.sees('First ask');
  expect(ann.reads('First favor')).toBe(false);
});

test('without signal the profile still works, and the stamps stay', async () => {
  const network = await Network.start();
  const ann = await newcomer(phoneFor('Ann', network));
  await ann.tap('Profile');
  await ann.sees('0 of 8');
  // The rest of the page too, or it says that it couldn't load
  await ann.rest();
  network.cut();
  await ann.tap('My gigs');
  await ann.tap('Profile');
  await ann.sees('0 of 8');
  network.restore();
  await ann.type('Name', 'Annabel');
  await ann.tap('Save changes');
  await ann.answer('Changes saved');
  await ann.sees('0 of 8');
});
