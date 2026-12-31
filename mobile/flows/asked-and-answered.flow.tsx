/**
 * Small things the app said that were not so: a yes to a question the gig has
 * moved past, a code from an older mail, and a chat nobody can write in.
 */
import { database, mailedCode, phoneFor } from './support';
import { accept, chat, chatIsLive, emailFor, neighbours, newcomer, openMyGig, openNearbyGig, postGig } from './support/people';
import { setUpPayouts } from './support/seed';

const row = (id: string) => database('SELECT * FROM orders WHERE id = $1', [id])[0];

async function posted(title: string) {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  await postGig(ann, title);
  const [{ id }] = await ann.myGigs();
  return { ann, ben, id: id as string };
}

test('a helper takes the gig while "Cancel this gig?" is open: nothing is done until they choose again', async () => {
  const { ann, ben, id } = await posted('Water the plants');
  await openMyGig(ann, 'Water the plants');
  await ann.tap('Cancel gig');
  await openNearbyGig(ben, 'Water the plants');
  await accept(ben);
  await ann.answer('Gig updated');
  await ann.answer('Cancel this gig?', 'Cancel gig');

  expect((await ann.answer('Could not cancel this gig')).message).toMatch(/helper has just taken this gig/);
  expect(row(id)).toMatchObject({ status: 'ACCEPTED', cancelRequestedAt: null });
  // Asked again, with what it means now
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
});

test('the requester asks to cancel while "Drop out of this gig?" is open: the gig is not ended on that yes', async () => {
  const { ann, ben, id } = await posted('Carry the boxes');
  await openNearbyGig(ben, 'Carry the boxes');
  await accept(ben);
  await ben.tap('Cancel gig');
  await ann.call('post', `/orders/${id}/cancel`);
  await ben.answer('Gig updated');
  await ben.answer('Drop out of this gig?', 'Drop out');

  expect((await ben.answer('Could not cancel this gig')).message).toMatch(/requester has just asked to cancel/);
  expect(row(id).status).toBe('ACCEPTED');
  await ben.sees('Cancellation requested');
});

test('the app was closed between the code mail and the code: it can be typed without asking again', async () => {
  const email = emailFor('Eve');
  const phone = await newcomer(phoneFor('Eve'), undefined, email);
  await phone.tap('Profile');
  await phone.tap('Log out');
  await phone.answer('Log out?', 'Log out');
  await phone.type('Email or phone', email);
  await phone.tap('Forgot password?');
  await phone.tap('Send code');
  await phone.sees(/we sent it an 8-digit code/);
  const code = await mailedCode(email, 8);
  await phone.closeApp();
  await phone.openApp();

  await phone.type('Email or phone', email);
  await phone.tap('Forgot password?');
  await phone.tap('I have a code');
  await phone.sees(`Enter the code from the newest email we sent to ${email}.`);
  await phone.type('New password', 'Rainy456day');
  await phone.type('8-digit code', code === '00000000' ? '11111111' : '00000000');
  await phone.tap('Change password');
  await phone.sees(/Check that it is from the newest email/);
  await phone.type('8-digit code', code);
  await phone.tap('Change password');
  await phone.answer('Password changed');
});

test.each([
  [
    'they blocked you',
    'No message can be sent in this chat.',
    (ann: string, ben: string) =>
      database('INSERT INTO user_blocks ("blockerId", "blockedId") VALUES ($1, $2) RETURNING 1', [ben, ann]),
  ],
  [
    'they deleted their account',
    'They deleted their account, so no message can be sent.',
    (_: string, ben: string) => database('UPDATE users SET "deletedAt" = NOW() WHERE id = $1 RETURNING 1', [ben]),
  ],
])('a chat where %s says so instead of offering a field', async (_, words, end) => {
  const { ann, ben, id } = await posted('Walk the dog');
  await openNearbyGig(ben, 'Walk the dog');
  await accept(ben);
  await ben.tap('Chat with Ann');
  await chatIsLive(ben);
  await chat(ben, 'On my way');
  await ben.goBack();
  const { requesterId, helperId } = row(id);
  end(requesterId, helperId);

  await openMyGig(ann, 'Walk the dog');
  await ann.tap('Chat with Ben');
  await ann.sees(words);
  await ann.sees('On my way');
  expect(ann.elements().some((n) => n.props.placeholder === 'Type a message')).toBe(false);
});
