/** A message, a sign-up, a new password or a report half done while the world moves on. */
import { database, mailedCode, mailsTo, Network, phoneFor, type Phone } from './support';
import { accept, chat, emailFor, logIn, newcomer, openMyGig, openNearbyGig, PASSWORD, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const servers: Array<{ stop(): void }> = [];
afterAll(() => servers.forEach((server) => server.stop()));

async function network() {
  const server = await Network.start();
  servers.push(server);
  return server;
}

async function pause(phone: Phone, times = 15) {
  for (let i = 0; i < times; i++) await phone.rest();
}

const valueOf = (phone: Phone, label: string) =>
  phone.elements().find((n) => n.props.accessibilityLabel === label && n.props.onChangeText !== undefined)?.props
    .value;

/** What the chat's field holds, once it has had time to settle. */
async function typed(phone: Phone) {
  const field = () => phone.elements().find((n) => n.props.placeholder === 'Type a message');
  for (let i = 0; i < 100 && !field(); i++) await phone.rest();
  await pause(phone, 5);
  return field()?.props.value;
}

/** Ben has taken Ann's gig, both are in its chat and each has heard the other. */
async function talking(title: string, signal?: Network) {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const ben = await newcomer(phoneFor('Ben', signal), location);
  await setUpPayouts(ben);
  const id = await paidGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await openMyGig(ann, title);
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ben, 'On my way');
  await ben.sees('On my way');
  await ann.sees('On my way');
  return { ann, ben, id };
}

/** How often this text is in the gig's chat. */
const inChat = (id: string, message: string) =>
  database('SELECT 1 FROM chat_messages WHERE "orderId" = $1 AND message = $2', [id, message]).length;

test('a message refused after they stepped back into the chat is still there to put right', async () => {
  const signal = await network();
  const { ben, id } = await talking('Carry a sofa', signal);
  const words = 'I will come in my old Escort, the grey one, please open the gate';

  // A slow patch: the message takes a while to get there
  signal.delayMs = 6000;
  await ben.type('Type a message', words);
  await ben.tap('send');
  signal.delayMs = 0;
  // Meanwhile they look at the gig again and come back
  await ben.goBack();
  await ben.sees('Requester');
  await ben.tap('Chat with Ann');
  await ben.sees('On my way');

  expect((await ben.answer('Message not sent')).message).toMatch(/community guidelines/);
  expect(inChat(id, words)).toBe(0);
  expect(await typed(ben)).toBe(words);
});

test('no signal for a while: the unsent message waits through leaving the chat, and goes once', async () => {
  const signal = await network();
  const { ann, ben, id } = await talking('Carry a bench', signal);
  signal.cut();
  await chat(ben, 'The lift is broken, use the stairs');
  expect((await ben.answer('Message not sent')).message).toMatch(/No connection/);
  await ben.type('Type a message', 'The lift is broken, use the back stairs');
  await ben.goBack();
  await ben.sees('Requester');
  await ben.tap('Chat with Ann');
  await ben.sees("Couldn't open this chat");
  await ben.goTo('background');
  signal.restore();
  await ben.goTo('active');
  // The chat opens by itself now
  await ben.sees('On my way');
  expect(await typed(ben)).toBe('The lift is broken, use the back stairs');
  await ben.tap('send');
  await ann.sees('The lift is broken, use the back stairs');
  expect(inChat(id, 'The lift is broken, use the back stairs')).toBe(1);
  expect(await typed(ben)).toBeFalsy();
});

test('one helper, two phones: what is half typed on one stays while the other talks and the gig ends', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const email = emailFor('Ben');
  const ben = await newcomer(phoneFor('Ben'), location, email);
  await setUpPayouts(ben);
  const id = await paidGig(ann, 'Carry a mirror');
  await openNearbyGig(ben, 'Carry a mirror');
  await accept(ben);
  const other = phoneFor('Ben');
  other.device.location = { ...location };
  await other.openApp();
  await logIn(other, email);
  await other.sees('Gigs near you');
  await openMyGig(other, 'Carry a mirror', 'Helping');

  await ben.tap('Chat with Ann');
  await other.tap('Chat with Ann');
  await chat(ben, 'Here now');
  await other.sees('Here now');
  await other.type('Type a message', 'Remember to take a photo of the scratch');
  await chat(ben, 'Carrying it up');
  await other.sees('Carrying it up');
  await ben.goBack();
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  await ann.call('post', `/orders/${id}/complete`);
  // Both of Ben's phones have the gig open underneath, so both are told
  await ben.answer('Gig updated');
  await ben.sees('Completed');
  await other.answer('Gig updated');
  expect(await typed(other)).toBe('Remember to take a photo of the scratch');
  await other.tap('send');
  await other.sees('Remember to take a photo of the scratch');
  await ben.tap('Chat with Ann');
  await ben.sees('Remember to take a photo of the scratch');
  expect(inChat(id, 'Remember to take a photo of the scratch')).toBe(1);
});

test('blocked while typing: the words stay, and after an unblock they are sent once', async () => {
  const { ann, ben, id } = await talking('Carry a desk');
  await ben.type('Type a message', 'Which floor is it again?');
  const [annId] = database('SELECT "requesterId" AS id FROM orders WHERE id = $1', [id]);
  const [benId] = database('SELECT "helperId" AS id FROM orders WHERE id = $1', [id]);
  await ann.call('post', `/users/${benId.id}/block`);
  await ben.tap('send');
  expect((await ben.answer('Message not sent')).message).toBe('You cannot message this user');
  expect(await typed(ben)).toBe('Which floor is it again?');
  await ben.goBack();
  await ben.tap('Chat with Ann');
  expect(await typed(ben)).toBe('Which floor is it again?');

  database('DELETE FROM user_blocks WHERE "blockedId" = $1 AND "blockerId" = $2', [benId.id, annId.id]);
  await ben.tap('send');
  await ann.sees('Which floor is it again?');
  expect(inChat(id, 'Which floor is it again?')).toBe(1);
});

/** A link inside a sentence, which is a word to tap rather than a button. */
async function tapWord(phone: Phone, word: string) {
  await phone.sees(word);
  const link = phone.elements().find((n) => n.props.accessibilityRole === 'link' && n.props.children === word);
  link!.props.onPress();
  await phone.rest();
}

/** The sign-up form, filled in. */
async function fillSignUp(phone: Phone, email: string, number = '') {
  await phone.tap('Create account');
  await phone.type('Name', 'Ann');
  await phone.type('Email', email);
  if (number) await phone.type('Phone (optional)', number);
  await phone.type('Password', PASSWORD);
  await phone.type('Confirm password', PASSWORD);
}

async function blank() {
  const phone = phoneFor('Ann');
  phone.device.location = somewhere();
  await phone.openApp();
  return phone;
}

const accounts = (email: string) => database('SELECT id FROM users WHERE email = $1 AND "deletedAt" IS NULL', [email]);

test('sign-up typed, the terms read in the browser, a taken address: everything stays, the fixed one signs up', async () => {
  const taken = emailFor('Zed');
  await newcomer(phoneFor('Zed'), somewhere(), taken);
  const ann = await blank();
  await fillSignUp(ann, taken);
  await tapWord(ann, 'Terms of Use');
  await tapWord(ann, 'Privacy Policy');
  await ann.goTo('background');
  await ann.goTo('active');
  expect(ann.device.openedLinks).toHaveLength(2);
  expect(valueOf(ann, 'Password')).toBe(PASSWORD);
  await ann.tap('Create account');
  await ann.sees('Email already registered');
  expect([valueOf(ann, 'Name'), valueOf(ann, 'Email'), valueOf(ann, 'Confirm password')]).toEqual(['Ann', taken, PASSWORD]);

  const own = emailFor('Ann');
  await ann.type('Email', own);
  await ann.tap('Create account', { times: 2 });
  await ann.sees('Check your email');
  await ann.tap("I'll do this later");
  await ann.sees('Gigs near you');
  expect(accounts(own)).toHaveLength(1);
});

test('a mistyped address noticed on the code screen: delete the account, sign up again with the same phone number', async () => {
  const wrong = emailFor('Ann', 'exmaple.com');
  const right = wrong.replace('exmaple', 'example');
  const number = `+1555${String(Date.now()).slice(-7)}`;
  const ann = await blank();
  await fillSignUp(ann, wrong, number);
  await ann.tap('Create account');
  await ann.sees(new RegExp(wrong));
  await ann.tap("I'll do this later");
  await ann.tap('Profile');
  await ann.sees('Delete account');
  await ann.tap('Delete account');
  await ann.answer('Delete account?', 'Delete');
  await ann.answer('Account deleted');

  await fillSignUp(ann, right, number);
  await ann.tap('Create account');
  await ann.sees(new RegExp(right));
  await ann.type('6-digit code', await mailedCode(right));
  await ann.tap('Verify email');
  await ann.answer('Email verified');
  await ann.sees('Gigs near you');
});

test('the app is closed on the code screen: it opens signed in, and the first mail still verifies', async () => {
  const email = emailFor('Ann', 'example.com');
  const ann = await blank();
  await fillSignUp(ann, email);
  await ann.tap('Create account');
  await ann.sees('Check your email');
  const code = await mailedCode(email);
  await ann.closeApp();
  await ann.openApp();
  await ann.sees('Gigs near you');

  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'Water the garden');
  await ann.type('Reward in dollars', '12');
  await ann.tap('Continue to payment');
  await ann.answer('Verify your email first', 'Send code');
  await ann.sees('Check your email');
  // Asked again within the minute: no second mail, so the first one has to do
  expect(mailsTo(email)).toBe(1);
  await ann.type('6-digit code', code);
  await ann.tap('Verify email');
  await ann.answer('Email verified');
  await ann.tap('Post a gig');
  expect(valueOf(ann, 'What do you need done?')).toBe('Water the garden');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
});

test('forgot password, the code screen left to check the mail and opened again: the code that came still works', async () => {
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann'), somewhere(), email);
  await ann.tap('Profile');
  await ann.tap('Log out');
  await ann.answer('Log out?', 'Log out');
  await ann.type('Email or phone', email);
  await ann.tap('Forgot password?');
  await ann.tap('Send code');
  await ann.sees('8-digit code');
  const code = await mailedCode(email, 8);
  await ann.goBack();
  await ann.tap('Forgot password?');
  await ann.tap('Send code');
  await ann.sees('8-digit code');
  await ann.type('8-digit code', code);
  await ann.type('New password', 'Cloudy456day');
  await ann.tap('Change password');
  await ann.answer('Password changed');
  await logIn(ann, email, 'Cloudy456day');
  await ann.sees('Gigs near you');
});

test('a name and a new password half typed, another tab, the browser, the app away: still typed, saved together', async () => {
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann'), somewhere(), email);
  await ann.tap('Profile');
  await ann.tap('Change password');
  await ann.type('Name', 'Ann Lee');
  await ann.type('Current password', PASSWORD);
  await ann.type('New password', 'Cloudy456day');
  await ann.tap('Terms of Use');
  await ann.goTo('background');
  await ann.goTo('active');
  await ann.tap('Wallet');
  await ann.tap('Nearby');
  await ann.tap('Profile');
  await pause(ann);
  expect([valueOf(ann, 'Name'), valueOf(ann, 'Current password'), valueOf(ann, 'New password')]).toEqual([
    'Ann Lee',
    PASSWORD,
    'Cloudy456day',
  ]);
  await ann.tap('Save changes');
  await ann.answer('Password not changed');
  await ann.type('Confirm new password', 'Cloudy456day');
  await ann.tap('Save changes', { times: 2 });
  await ann.answer('Changes saved');
  expect(ann.device.dialogs).toEqual([]);
  expect(database('SELECT name FROM users WHERE email = $1', [email])).toEqual([{ name: 'Ann Lee' }]);
});

test('the helper drops out and another takes over while a reason to report is being chosen: the first one is reported', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const ben = await newcomer(phoneFor('Ben'), location);
  const cat = await newcomer(phoneFor('Cat'), location);
  await setUpPayouts(ben);
  await setUpPayouts(cat);
  const id = await paidGig(ann, 'Carry a rug');
  await ben.call('post', `/orders/${id}/accept`);
  const benId = database('SELECT "helperId" AS id FROM orders WHERE id = $1', [id])[0].id;
  await openMyGig(ann, 'Carry a rug');
  await ann.tap('Report or block');
  await ann.answer('Options', 'Report');
  await ann.dialogSays('Why are you reporting this?');

  await ben.call('post', `/orders/${id}/cancel`);
  await cat.call('post', `/orders/${id}/accept`);
  // The news arrives on top of the question
  await ann.answer('Gig updated');
  while (await ann.dialogSays('Gig updated')) await ann.answer('Gig updated');
  await ann.answer('Why are you reporting this?', 'Harassment');
  await ann.answer('Report sent');
  expect(database('SELECT "reportedUserId" AS who FROM reports WHERE "orderId" = $1', [id])).toEqual([{ who: benId }]);
});
