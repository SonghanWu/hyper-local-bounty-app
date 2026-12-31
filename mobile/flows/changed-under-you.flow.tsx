/** Something changes while the other person is in the middle of a form or a dialog. */
import { phoneFor, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  logIn,
  neighbours,
  newcomer,
  openMyGig,
  openNearbyGig,
  postGig,
  somewhere,
} from './support/people';
import { setUpPayouts } from './support/seed';

async function pause(phone: Phone, times = 15) {
  for (let i = 0; i < times; i++) await phone.rest();
}

/** Every pop-up now on screen, as read. */
const popups = (phone: Phone) => phone.device.dialogs.map((d) => `${d.title}: ${d.message ?? ''}`).join(' | ');

async function secondPhone(first: Phone, email: string) {
  const phone = phoneFor(first.owner);
  phone.device.location = { ...first.device.location };
  await phone.openApp();
  await logIn(phone, email);
  await phone.sees('Gigs near you');
  return phone;
}

async function twoPhones() {
  const email = emailFor('Ann');
  const location = somewhere();
  const one = await newcomer(phoneFor('Ann'), location, email);
  return [one, await secondPhone(one, email)] as const;
}

test('the gig is reworded just before the helper says yes: they are told, not signed up to it', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  await postGig(ann, 'Carry one box');
  await openNearbyGig(ben, 'Carry one box');
  await ben.tap(/^Accept for \$/);
  await ben.dialogSays('Accept this gig?');

  // While Ben reads the question, it becomes a much bigger job
  await openMyGig(ann, 'Carry one box');
  await ann.tap('Edit gig');
  await ann.type('What do you need done?', 'Carry forty boxes');
  await ann.type('Details (optional)', 'Fifth floor, no lift');
  await ann.tap('Save changes');
  await ann.sees('Fifth floor, no lift');

  await ben.answer('Accept this gig?', 'Accept');
  await ben.dialogSays(/./);
  // Either refused, or accepted and told that it is no longer what they read
  expect(popups(ben)).toMatch(/chang|edit|reword|updated/i);
});

test('the owner cancels while the helper is being asked "Accept this gig?"', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Water the plants');
  await openNearbyGig(ben, 'Water the plants');
  await ben.tap(/^Accept for \$/);
  await openMyGig(ann, 'Water the plants');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');

  await ben.answer('Accept this gig?', 'Accept');
  expect((await ben.answer('Could not accept this gig')).message).toBe('This gig was cancelled.');
  await ben.sees('Gigs near you');
  await ben.doesNotSee('Water the plants');
});

test('a helper takes it while the owner is being asked "Cancel this gig?": told, and asked again', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Rake the leaves');
  await openMyGig(ann, 'Rake the leaves');
  await ann.tap('Cancel gig');
  await ann.dialogSays('Cancel this gig?');
  await openNearbyGig(ben, 'Rake the leaves');
  await accept(ben);
  await ann.dialogSays('Gig updated');
  await ann.answer('Gig updated');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  // They agreed to close an open gig, not to ask a helper
  expect((await ann.answer('Could not cancel this gig')).message).toMatch(/helper has just taken this gig/);
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ann.sees('Cancellation requested');
  await ben.answer('Gig updated');
  await ben.sees('Agree to cancel');
});

test('the helper drops out while the requester types: told, the words stay, and nobody new reads them unasked', async () => {
  const [ann, ben, cat] = await neighbours('Ann', 'Ben', 'Cat');
  await postGig(ann, 'Walk the dog');
  await openNearbyGig(ben, 'Walk the dog');
  await accept(ben);
  await openMyGig(ann, 'Walk the dog');
  await ann.tap('Chat with Ben');
  await ann.type('Type a message', 'The key is under the mat');
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  expect((await ann.answer('Gig updated')).message).toMatch(/withdrawn|dropped/i);

  await ann.tap('send');
  expect((await ann.answer('Message not sent')).message).toMatch(/Nobody is helping/);
  await ann.sees('The key is under the mat');

  await openNearbyGig(cat, 'Walk the dog');
  await accept(cat);
  expect((await ann.answer('Gig updated')).message).toContain('Cat accepted');
});

/** Ann and Ben finish a gig with its chat still open on Ben's phone, then Ann deletes her account. */
async function requesterGone(title: string, meanwhile: (ben: Phone) => Promise<void>) {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await ben.tap('Chat with Ann');
  await chat(ben, 'Done soon');
  await ben.sees('Done soon');
  await openMyGig(ann, title);
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ben.answer('Gig updated');
  await meanwhile(ben);
  await ann.goBack();
  await ann.tap('Profile');
  await ann.tap('Delete account');
  await ann.answer('Delete account?', 'Delete');
  await ann.answer('Account deleted');
  return ben;
}

test('the requester deletes their account while the helper writes to them: the helper is told', async () => {
  const ben = await requesterGone('Fix the tap', (phone) =>
    phone.type('Type a message', 'I left my wrench at yours'),
  );
  await ben.tap('send');
  await pause(ben);
  // A message that nobody can ever read must not look delivered
  expect(popups(ben)).toMatch(/Message not sent|deleted/i);
});

test('the requester deletes their account while the helper is choosing why to report them', async () => {
  const ben = await requesterGone('Fix the lamp', async (phone) => {
    await phone.tap('Report or block');
    await phone.answer('Options', 'Report');
    await phone.dialogSays('Why are you reporting this?');
  });
  await ben.answer('Why are you reporting this?', 'Harassment');
  await ben.answer('Report sent');
  await ben.sees('Done soon');
});

test('one person, two phones: saving the details on one does not undo the new title from the other', async () => {
  const [mine, tablet] = await twoPhones();
  await postGig(mine, 'Mow the lawn');
  await openMyGig(mine, 'Mow the lawn');
  await openMyGig(tablet, 'Mow the lawn');
  await tablet.tap('Edit gig');

  await mine.tap('Edit gig');
  await mine.type('What do you need done?', 'Mow the back lawn only');
  await mine.tap('Save changes');
  await mine.sees('Mow the back lawn only');

  // Only the details are touched here
  await tablet.type('Details (optional)', 'Mower is in the shed');
  await tablet.tap('Save changes');
  await pause(tablet);
  const told = popups(tablet);
  tablet.device.dialogs.length = 0;
  await mine.leaveAndReturn();
  await mine.sees('Mower is in the shed');
  // Fine too: saying that it changed elsewhere, instead of saving over it
  if (!/chang/i.test(told)) expect(mine.lines()).toContain('Mow the back lawn only');
});

test('one gig cancelled on one phone while it is being edited on the other: said plainly, typing kept', async () => {
  const [mine, tablet] = await twoPhones();
  await postGig(mine, 'Clean the gutter');
  await openMyGig(tablet, 'Clean the gutter');
  await tablet.tap('Edit gig');
  await tablet.type('Details (optional)', 'Ladder by the door');
  await openMyGig(mine, 'Clean the gutter');
  await mine.tap('Cancel gig');
  await mine.answer('Cancel this gig?', 'Cancel gig');
  await mine.answer('Gig cancelled');

  await tablet.tap('Save changes');
  expect((await tablet.answer('Could not save your changes')).message).toMatch(/cancelled.*Post a new/i);
  await tablet.sees('Ladder by the door');
  await tablet.tap('Close');
  await tablet.sees('Cancelled');
});

test('one person, two phones: changing the alert distance does not bring back the old name', async () => {
  const [mine, tablet] = await twoPhones();
  await tablet.tap('Profile');
  await tablet.sees('Ann');
  await tablet.tap('Nearby');

  await mine.tap('Profile');
  await mine.type('Name', 'Annabel');
  await mine.tap('Save changes');
  await mine.answer('Changes saved');

  // The tablet's Profile still has the name from before
  await tablet.tap('Profile');
  await tablet.sees('Tell me about new gigs within');
  await tablet.tap('5 km');
  await tablet.tap('Save changes');
  await tablet.answer('Changes saved');
  await mine.closeApp();
  await mine.openApp();
  await mine.tap('Profile');
  await mine.sees(/^Ann/);
  expect(mine.lines().filter((line) => /^Ann/.test(line))).toEqual(['Annabel']);
});
