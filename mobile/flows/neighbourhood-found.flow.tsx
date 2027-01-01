/**
 * Found while building `neighbourhood`. Each test says what should happen.
 */
import { accept, neighbours, openMyGig, openNearbyGig, postGig } from './support/people';

// The gig page under the chat already names the new helper; the chat's own menu
// still offers to block or report the one who left, until the new one writes
test('the menu of a chat left open is about whoever is helping now', async () => {
  const [ann, bo, cy] = await neighbours('Ann', 'Bo', 'Cy');
  await postGig(ann, 'Fold the laundry');
  await openNearbyGig(bo, 'Fold the laundry');
  await accept(bo);
  await openMyGig(ann, 'Fold the laundry');
  await ann.tap('Chat with Bo');

  await bo.tap('Cancel gig');
  await bo.answer('Drop out of this gig?', 'Drop out');
  await bo.answer('You dropped out');
  await ann.answer('Gig updated');
  await openNearbyGig(cy, 'Fold the laundry');
  await accept(cy);
  await ann.answer('Gig updated');
  // Long enough to have read the gig again
  for (let i = 0; i < 10; i++) await ann.rest();

  await ann.tap('Report or block');
  // Bo never wrote, and can still be blocked
  await ann.answer('Who is this about?', 'Cy');
  await ann.answer('Options', 'Block user');
  await ann.sees(/^Block .+\?$/);
  expect(ann.device.dialogs[0].title).toBe('Block Cy?');
});
