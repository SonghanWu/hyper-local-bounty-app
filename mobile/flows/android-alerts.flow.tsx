/**
 * Android has room for one dialog, and a new alert removes the one on screen.
 * The app makes them take turns, so no question, news or words get lost.
 */
import { phoneFor, type Phone } from './support';
import { accept, fillInGig, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';
import { setUpPayouts } from './support/seed';

const android = (name: string) => phoneFor(name, undefined, 'android');

/** Ann's gig, taken by Ben, with both looking at its page. */
async function taken(title: string) {
  const location = somewhere();
  const ann = await newcomer(android('Ann'), location);
  const ben = await newcomer(android('Ben'), location);
  await setUpPayouts(ben);
  await postGig(ann, title);
  await openNearbyGig(ben, title);
  await openMyGig(ann, title);
  await accept(ben);
  await ann.answer('Gig updated');
  await ann.sees('In progress');
  const [{ id }] = await ann.myGigs();
  return { ann, ben, id: id as string };
}

/** The page under the dialog has caught up, so the news has arrived. */
const dropOut = async (ben: Phone, ann: Phone, id: string) => {
  await ben.call('post', `/orders/${id}/cancel`);
  await ann.doesNotSee('In progress');
};

test('an open question survives news, also after leaving the app and coming back', async () => {
  const { ann, ben, id } = await taken('Carry the boxes');
  await ann.tap("Confirm it's done");
  await ann.dialogSays('Is the work done?');
  await dropOut(ben, ann, id);

  await ann.leaveAndReturn();
  expect(ann.device.dialogs.map((d) => d.title)).toEqual(['Is the work done?']);
  await ann.answer('Is the work done?', 'Cancel');
  await ann.answer('Gig updated');
  expect(ann.device.dialogs).toEqual([]);
});

test('news about one gig that nobody read yet: only the newest is left', async () => {
  const { ann, ben, id } = await taken('Water the plants');
  await dropOut(ben, ann, id);
  await ben.call('post', `/orders/${id}/accept`);
  await ann.sees('In progress');

  expect((await ann.answer('Gig updated')).message).toMatch(/accepted/i);
  expect(ann.device.dialogs).toEqual([]);
});

test('the words of an unsent message survive news, and a restart of the screens', async () => {
  const { ann, ben, id } = await taken('Feed the cat');
  // Left behind by a version that didn't keep whom it was for
  const left = [{ id: '5b0f3f0e-9d7c-4a53-9b0e-1f2a3c4d5e6f', orderId: id, text: 'The key is under the mat' }];
  await ann.device.storage.setItem('unsent_messages', JSON.stringify(left));
  await ann.tap('Chat with Ben');
  await ann.dialogSays('Message not sent');
  await ben.call('post', `/orders/${id}/cancel`);
  await ann.rest();
  await ann.sees(/The key is under the mat/);

  await ann.restartActivity();
  expect((await ann.answer('Message not sent')).message).toContain('The key is under the mat');
});

test('the next page of a question comes before the news, and back closes one dialog at a time', async () => {
  const { ann, ben, id } = await taken('Paint the fence');
  await ben.tap('Report or block');
  await ben.dialogSays('Options');
  await ann.call('post', `/orders/${id}/cancel`);
  await ben.sees('Cancellation requested');

  await ben.answer('Options', 'Report');
  await ben.dialogSays('Why are you reporting this?');
  expect(ben.device.dialogs).toHaveLength(1);
  await ben.back();
  await ben.answer('Gig updated');
  expect(ben.device.dialogs).toEqual([]);
});

test('Android clears the screens away while they are at their bank: they hear that the gig still has to be paid', async () => {
  const ann = await newcomer(android('Ann'), somewhere());
  ann.device.card = 'wait';
  await fillInGig(ann, 'Wash the car');
  await ann.until(() => ann.device.sheetsShown > 0, 'to see the payment sheet');

  await ann.restartActivity();
  expect((await ann.answer('Payment needed')).message).toContain('"Wash the car" is saved but hidden until you pay');
  await ann.restartActivity();
  await ann.sees('Gigs near you');
  expect(ann.device.dialogs).toEqual([]); // told once

  ann.device.card = 'pay';
  await openMyGig(ann, 'Wash the car');
  await ann.tap('Pay $20.00 to publish');
  await ann.answer('Payment received');
  await ann.restartActivity();
  await ann.sees('Gigs near you');
  expect(ann.device.dialogs).toEqual([]);
});
