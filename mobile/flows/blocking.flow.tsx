import { phoneFor, ServerTrouble, type Phone } from './support';
import { accept, chat, neighbours, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';
import { PIN } from './support/pin';

async function block(phone: Phone, who: string) {
  await phone.tap('Report or block');
  await phone.answer('Options', 'Block user');
  await phone.answer(`Block ${who}?`, 'Block');
  expect((await phone.answer('Blocked')).message).toBe(`${who} has been blocked.`);
}

async function unblock(phone: Phone, who: string) {
  await phone.tap('Profile');
  await phone.sees('Blocked people');
  await phone.sees(who);
  await phone.tap(/^Unblock /);
  await phone.answer(`Unblock ${who}?`, 'Unblock');
  await phone.doesNotSee('Blocked people');
}

/** Refresh the list and say whether the gig is on it. */
async function offered(phone: Phone, title: string) {
  await phone.tap('Nearby');
  await phone.pullToRefresh();
  for (let i = 0; i < 5; i++) await phone.rest();
  await phone.sees(/within|away/);
  return phone.reads(title);
}

test('Android: blocked from a gig found on the map, then unblocked and taken after all', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann', undefined, 'android'), location);
  const ben = await newcomer(phoneFor('Ben', undefined, 'android'), location);
  await postGig(ann, 'Walk my dog');
  await postGig(ben, 'Lend a ladder');
  // Ann has Ben's gig open while Ben blocks her
  await openNearbyGig(ann, 'Lend a ladder');

  await ben.tap('Map');
  await ben.sees('1 gig within 2 km');
  await ben.tap(PIN);
  await ben.tap('Walk my dog');
  await block(ben, 'Ann');
  await ben.sees('0 gigs within 2 km');
  await ben.doesNotSee('Walk my dog');
  expect(await offered(ben, 'Walk my dog')).toBe(false);

  await ann.tap(/^Accept for \$/);
  await ann.answer('Accept this gig?', 'Accept');
  await ann.answer('Could not accept this gig');
  await ann.sees('Gigs near you');
  expect(ann.device.dialogs).toEqual([]);
  expect(await offered(ann, 'Lend a ladder')).toBe(false);
  // Only Ben, who did the blocking, has anything to undo
  await ann.tap('Profile');
  await ann.sees('Save changes');
  expect(ann.reads('Blocked people')).toBe(false);

  await unblock(ben, 'Ann');
  expect(await offered(ann, 'Lend a ladder')).toBe(true);
  await openNearbyGig(ben, 'Walk my dog');
  await accept(ben);
});

test('blocked from the chat in the middle of a gig, then unblocked: the talk carries on', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Clean the windows');
  await openNearbyGig(ben, 'Clean the windows');
  await accept(ben);
  await openMyGig(ann, 'Clean the windows');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ben, 'On the ladder');
  await ann.sees('On the ladder');

  // Typed already: an empty field makes way for the notice as soon as the chat loads again
  await ben.type('Type a message', 'Can you pass the cloth?');
  await block(ann, 'Ben');
  await ann.sees('In progress');

  await ben.tap('send');
  expect((await ben.answer('Message not sent')).message).toBe('You cannot message this user');
  // Still in the field, to send another time
  await ben.sees('Can you pass the cloth?');
  await ann.tap('Chat with Ben');
  await ann.sees('On the ladder');
  expect(ann.reads('Can you pass the cloth?')).toBe(false);
  // Opened since the block: it says so instead of refusing after the fact
  await ann.sees('No message can be sent in this chat.');
  await ann.goBack();

  await ann.goBack();
  await unblock(ann, 'Ben');
  await ben.tap('send');
  await openMyGig(ann, 'Clean the windows');
  await ann.tap('Chat with Ben');
  await ann.sees('Can you pass the cloth?');
  await chat(ann, 'Here you go');
  await ben.sees('Here you go');
});

test('a chat that was opened while blocked has its field back once the other person writes again', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Sweep the steps');
  await openNearbyGig(ben, 'Sweep the steps');
  await accept(ben);
  await openMyGig(ann, 'Sweep the steps');
  await block(ann, 'Ben');
  await ben.tap('Chat with Ann');
  await ben.sees('No message can be sent in this chat.');

  await unblock(ann, 'Ben');
  await openMyGig(ann, 'Sweep the steps');
  await ann.tap('Chat with Ben');
  await chat(ann, 'Here you go');
  await ben.sees('Here you go');
  await ben.doesNotSee('No message can be sent in this chat.');
  await chat(ben, 'Thank you');
  await ann.sees('Thank you');
});

test('after the gig: reported and blocked from the wallet, the history stays on both phones', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Shovel snow');
  await openNearbyGig(ben, 'Shovel snow');
  await accept(ben);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  await openMyGig(ann, 'Shovel snow');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ben.answer('Gig updated');
  await ann.goBack();
  await ben.goBack();

  await ann.tap('Wallet');
  await ann.tap('Paid: Shovel snow');
  await ann.tap('Report or block');
  await ann.answer('Options', 'Report');
  // Android shows the reasons two at a time
  await ann.answer('Why are you reporting this?', 'Scam or fraud');
  await ann.answer('Report sent');
  await block(ann, 'Ben');
  await ann.sees('Paid: Shovel snow');

  await ben.tap('Wallet');
  await ben.tap('Earned: Shovel snow');
  await ben.sees('Completed');
  await ben.sees('Ann');
  await ben.goBack();

  // Nothing new between them, in either direction
  await postGig(ann, 'Shovel again');
  await postGig(ben, 'Water plants');
  expect(await offered(ben, 'Shovel again')).toBe(false);
  expect(await offered(ann, 'Water plants')).toBe(false);
  await unblock(ann, 'Ben');
  expect(await offered(ben, 'Shovel again')).toBe(true);
  expect(await offered(ann, 'Water plants')).toBe(true);
});

test('a helper who was nasty and then dropped out can still be blocked', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Assemble a desk');
  await openNearbyGig(ben, 'Assemble a desk');
  await accept(ben);
  await ben.tap('Chat with Ann');
  await chat(ben, 'Do it yourself, loser');
  await ben.goBack();
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');

  // Ann reads about it later and goes to the gig to block Ben
  await openMyGig(ann, 'Assemble a desk');
  await ann.tap('Report or block');
  const menu = await ann.answer('Options', 'Cancel');
  expect(menu.buttons.map((button) => button.text)).toContain('Block user');
});

test('the blocked people could not be loaded at first: they appear by themselves, and can be unblocked', async () => {
  const trouble = await ServerTrouble.start();
  try {
    const location = somewhere();
    const ann = await newcomer(phoneFor('Ann', trouble), location);
    const ben = await newcomer(phoneFor('Ben'), location);
    await postGig(ben, 'Lend a ladder');
    await openNearbyGig(ann, 'Lend a ladder');
    await block(ann, 'Ben');
    trouble.on(/^GET \/users\/me\/blocks$/, { status: 502 });
    await ann.tap('Profile');
    await ann.sees('Save changes');
    await unblock(ann, 'Ben');
    expect(trouble.hits).toBe(1);
    expect(ann.device.dialogs).toHaveLength(0);
  } finally {
    await trouble.stop();
  }
});
