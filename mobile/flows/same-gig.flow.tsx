import { accept, chat, neighbours, openMyGig, openNearbyGig, postGig } from './support/people';

test('accepting a gig that was just cancelled: the page stops offering it', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Never mind');
  await openNearbyGig(ben, 'Never mind');
  await openMyGig(ann, 'Never mind');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');

  await ben.tap(/^Accept for \$/);
  await ben.answer('Accept this gig?', 'Accept');
  await ben.answer('Could not accept this gig');
  await ben.sees('Gigs near you');
  // The refusal already said why
  expect(ben.device.dialogs).toEqual([]);
  expect(ben.hasButton(/^Accept for \$/)).toBe(false);
});

test('one takes it from the map while another is still reading it from the list', async () => {
  const [ann, ben, cat] = await neighbours('Ann', 'Ben', 'Cat');
  await postGig(ann, 'Hang a picture');
  await openNearbyGig(cat, 'Hang a picture');

  await ben.tap('Map');
  await ben.sees('1 gig within 2 km');
  await ben.tap('Map pin');
  await ben.tap('Hang a picture');
  await accept(ben);
  await ben.goBack();
  // The pin and its card are gone as soon as Ben is back on the map
  await ben.sees('0 gigs within 2 km');
  await ben.doesNotSee('Hang a picture');

  await cat.tap(/^Accept for \$/);
  await cat.answer('Accept this gig?', 'Accept');
  await cat.answer('Could not accept this gig');
  await cat.sees('Gigs near you');
  await cat.pullToRefresh();
  await cat.doesNotSee('Hang a picture');
  await cat.tap('My gigs');
  await cat.sees('Helping (0)');
});

test('the gig is accepted while its owner is still rewording it', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Paint a fence');
  await openNearbyGig(ben, 'Paint a fence');
  await openMyGig(ann, 'Paint a fence');
  await ann.tap('Edit gig');
  await ann.type('What do you need done?', 'Paint two fences');

  await accept(ben);
  await ann.answer('Gig updated');
  await ann.tap('Save changes');
  await ann.answer('Could not save your changes');
  await ann.tap('Close');
  await ann.sees('In progress');
  await ann.sees('Paint a fence');
  await ann.doesNotSee('Paint two fences');
  expect(ann.hasButton('Edit gig')).toBe(false);
  await ben.sees('Paint a fence');
});

test('the work is confirmed while the helper is deep in the chat, and reported afterwards', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Fix the gate');
  await openNearbyGig(ben, 'Fix the gate');
  await accept(ben);
  await ben.tap('Chat with Ann');
  await chat(ben, 'All fixed, have a look');
  await openMyGig(ann, 'Fix the gate');
  await ann.tap('Chat with Ben');
  await ann.sees('All fixed, have a look');
  await ann.goBack();
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');

  await ben.answer('Gig updated');
  await chat(ben, 'Glad it works');
  await ben.sees('Glad it works');
  await ben.goBack();
  await ben.sees('Completed');
  expect(ben.hasButton(/^Chat with/)).toBe(false);
  await ben.goBack();
  await ben.goBack().catch(() => {});
  await ben.tap('Wallet');
  await ben.tap(/Earned: Fix the gate/);
  await ben.sees('Completed');
  await ben.tap('Report or block');
  await ben.answer('Options', 'Report');
  await ben.answer('Why are you reporting this?', 'Harassment');
  await ben.answer('Report sent');
  await ben.goBack();
  await ben.sees('Earned: Fix the gate');
});
