/** News arrives while someone is looking: a list, a chat, a gig page with a question open. */
import { phoneFor } from './support';
import { accept, newcomer, openNearbyGig, openMyGig, postGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

async function annAndBen() {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const ben = await newcomer(phoneFor('Ben'), location);
  await setUpPayouts(ben);
  return { ann, ben };
}

/** Time for whatever the app asks on its return to arrive. */
async function aMoment(phone: Awaited<ReturnType<typeof annAndBen>>['ann']) {
  for (let i = 0; i < 20; i++) await phone.rest();
}

test('back in the app on My gigs or Nearby: the list shows what happened meanwhile', async () => {
  const { ann, ben } = await annAndBen();
  const id = await paidGig(ann, 'Trim the hedge');
  await ann.tap('My gigs');
  await ann.sees('Trim the hedge');
  // Cy looks around a few streets away, where there is nothing yet
  const spot = somewhere();
  const cy = await newcomer(phoneFor('Cy'), spot);
  await cy.sees(/^No gigs within/);
  const dee = await newcomer(phoneFor('Dee'), spot);

  // Both phones go into a pocket, things happen, and both are opened again
  await ben.call('post', `/orders/${id}/accept`);
  await ben.call('post', `/orders/${id}/mark-done`);
  await paidGig(dee, 'Posted while away');
  await ann.leaveAndReturn();
  await cy.leaveAndReturn();
  await aMoment(ann);
  await aMoment(cy);

  expect({
    myGigsNamesTheHelper: ann.reads("Ben says it's done: please check"),
    nearbyShowsTheNewGig: cy.reads('Posted while away'),
  }).toEqual({ myGigsNamesTheHelper: true, nearbyShowsTheNewGig: true });
});

test('the helper drops out while a message is being typed: the words stay and the refusal says why', async () => {
  const { ann, ben } = await annAndBen();
  const id = await paidGig(ann, 'Paint the fence');
  await ben.call('post', `/orders/${id}/accept`);
  await openMyGig(ann, 'Paint the fence');
  await ann.tap('Chat with Ben');
  await ann.type('Type a message', 'The paint is in the shed');

  await ben.call('post', `/orders/${id}/cancel`);
  await ann.answer('Gig updated');
  await ann.sees('The paint is in the shed');
  await ann.tap('send');
  expect((await ann.answer('Message not sent')).message).toMatch(/Nobody is helping/);
  await ann.sees('The paint is in the shed');
  await ann.goBack();
  await ann.sees('Open');
  expect(ann.hasButton(/^Chat with/)).toBe(false);
  expect(ann.hasButton("Confirm it's done")).toBe(false);
});

test('a cancellation arrives behind "Work finished?": the answer is explained, not carried out', async () => {
  const { ann, ben } = await annAndBen();
  await postGig(ann, 'Move a desk');
  await openNearbyGig(ben, 'Move a desk');
  await accept(ben);
  const [{ id }] = await ann.myGigs();

  await ben.tap('Mark as done');
  await ben.dialogSays('Work finished?');
  await ann.call('post', `/orders/${id}/cancel`);
  await ben.sees('Gig updated');
  await ben.answer('Gig updated');
  await ben.answer('Work finished?', 'Mark as done');
  expect((await ben.answer('Could not mark this gig as done')).message).toMatch(/cancellation request/);
  await ben.sees('Cancellation requested');
  expect(ben.hasButton('Agree to cancel')).toBe(true);
  expect(ben.hasButton('Mark as done')).toBe(false);
});

test('blocked while reading a gig: accepting says it is gone and goes back to the list', async () => {
  const { ann, ben } = await annAndBen();
  await paidGig(ann, 'Fix a shelf');
  await openNearbyGig(ben, 'Fix a shelf');
  const me = await ben.call('get', '/users/me');

  await ann.call('post', `/users/${me.user.id}/block`);
  await ben.tap(/^Accept for \$/);
  await ben.answer('Accept this gig?', 'Accept');
  const told = await ben.answer('Could not accept this gig');
  expect(told.message).toMatch(/no longer available|cannot|can't/i);
  await ben.sees('Gigs near you');
  await ben.doesNotSee('Fix a shelf');
});
