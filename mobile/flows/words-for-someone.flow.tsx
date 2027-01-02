/**
 * Words typed in a chat are for one person: they are neither lost when a message
 * doesn't get through, nor waiting in the field for a different helper.
 */
import { database, Network, phoneFor, type Phone } from './support';
import { chat, chatIsLive, emailFor, newcomer, openMyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const eventually = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await sleep(100);
  expect(done()).toBe(true);
};
const titles = (phone: Phone) => phone.news().map((dialog) => dialog.title);
const field = (phone: Phone): string | undefined =>
  phone.elements().find((n) => n.props.placeholder === 'Type a message')?.props.value;

let network: Network;
beforeEach(async () => (network = await Network.start()));
afterEach(() => network.stop());

/** Ann's gig taken by Ben; Cat stands by. */
async function setUp() {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', network), spot, emailFor('Ann'));
  const ben = await newcomer(phoneFor('Ben'), spot);
  const cat = await newcomer(phoneFor('Cat'), spot);
  for (const helper of [ben, cat]) await setUpPayouts(helper);
  const id = await paidGig(ann, 'Rake the leaves');
  await ben.call('post', `/orders/${id}/accept`);
  const stored = (words: string) =>
    database('SELECT id FROM chat_messages WHERE "orderId" = $1 AND message = $2', [id, words]).length;
  const catTakesOver = async () => {
    await ben.call('post', `/orders/${id}/cancel`);
    await cat.call('post', `/orders/${id}/accept`);
  };
  return { ann, ben, cat, id, stored, catTakesOver };
}

async function openChat(phone: Phone, other: string) {
  await phone.goHome();
  await openMyGig(phone, 'Rake the leaves', 'Posted');
  await phone.tap(`Chat with ${other}`);
  await phone.until(() => field(phone) !== undefined, 'the chat');
}

/** Gig updates show a pop-up, which is not what these tests are about. */
const putAway = async (phone: Phone) => {
  for (let i = 0; i < 10; i++) await phone.rest();
  phone.putAway();
};

test('half-written words to one helper are not in the field for the next', async () => {
  const { ann, catTakesOver } = await setUp();
  await openChat(ann, 'Ben');
  await ann.type('Type a message', 'Ben, the key is under the pot');
  await ann.goHome();
  await catTakesOver();
  await putAway(ann);

  await openChat(ann, 'Cat');
  expect(field(ann)).toBe('');
});

test('a message to one helper that never got out does not come back for the next', async () => {
  const { ann, catTakesOver } = await setUp();
  await openChat(ann, 'Ben');
  network.cut();
  await chat(ann, 'Ben, the gate code is 1234');
  await ann.goHome();
  await eventually(() => titles(ann).includes('Message not sent'));
  await ann.answer('Message not sent');
  await catTakesOver();
  network.restore();
  await putAway(ann);

  await openChat(ann, 'Cat');
  expect(field(ann)).toBe('');
});

test('the app closed mid-send: the words are not offered for the next helper', async () => {
  const { ann, catTakesOver } = await setUp();
  await openChat(ann, 'Ben');
  network.cut();
  await chat(ann, 'Ben, ring twice');
  await ann.closeApp();
  await catTakesOver();
  network.restore();
  await ann.openApp();

  await openChat(ann, 'Cat');
  // but Ann is told, or she would believe that Ben rings twice
  await eventually(() => titles(ann).includes('Message not sent'));
  expect((await ann.answer('Message not sent')).message).toContain('Ben, ring twice');
  expect(field(ann)).toBe('');
});

test('left unsent by an older version, which did not say to whom: shown, but put in nobody\'s field', async () => {
  const { ann, id, catTakesOver } = await setUp();
  await ann.closeApp();
  await catTakesOver();
  await ann.device.storage.setItem(
    'unsent_messages',
    JSON.stringify([{ id: '6b1f0c3e-6a39-4a59-9d65-6f3f6a0f1d22', orderId: id, text: 'Ben, use the side door' }]),
  );
  await ann.openApp();

  await openChat(ann, 'Cat');
  await eventually(() => titles(ann).includes('Message not sent'));
  expect((await ann.answer('Message not sent')).message).toContain('Ben, use the side door');
  expect(field(ann)).toBe('');
});

test('a message the server never got: the words are still there to send, once', async () => {
  const { ann, stored } = await setUp();
  await openChat(ann, 'Ben');
  await chatIsLive(ann);
  network.swallows = 'up';
  await chat(ann, 'Bring gloves');
  await eventually(() => titles(ann).includes('Slow connection'));
  await ann.answer('Slow connection');
  expect(stored('Bring gloves')).toBe(0);
  expect(field(ann)).toBe('Bring gloves');

  network.swallows = null;
  network.cut();
  network.restore();
  await ann.tap('send');
  await eventually(() => stored('Bring gloves') === 1);
  await ann.sees('Bring gloves');
  expect(field(ann)).toBe('');
});

test('it did arrive and only the answer was lost: sent again it is kept once', async () => {
  const { ann, stored } = await setUp();
  await openChat(ann, 'Ben');
  await chatIsLive(ann);
  network.swallows = 'down';
  await chat(ann, 'Bring a rake');
  await eventually(() => titles(ann).includes('Slow connection'));
  await ann.answer('Slow connection');
  expect(stored('Bring a rake')).toBe(1);
  expect(field(ann)).toBe('Bring a rake');

  // Sent again while the phone still hears nothing
  network.swallows = null;
  await ann.tap('send');
  network.cut();
  network.restore();
  await ann.sees('Bring a rake');
  for (let i = 0; i < 30; i++) await ann.rest();
  expect(stored('Bring a rake')).toBe(1);
});

test('it did arrive, and they reword it before sending it again: the new words get there too', async () => {
  const { ann, stored } = await setUp();
  await openChat(ann, 'Ben');
  await chatIsLive(ann);
  network.swallows = 'down';
  await chat(ann, 'Bring a ladder');
  await eventually(() => titles(ann).includes('Slow connection'));
  await ann.answer('Slow connection');
  expect(stored('Bring a ladder')).toBe(1);

  // Before the phone hears that the first one is in the chat
  await ann.type('Type a message', 'Bring a ladder and a rope');
  network.swallows = null;
  await ann.tap('send');
  network.cut();
  network.restore();
  await eventually(() => stored('Bring a ladder and a rope') === 1);
  await ann.sees('Bring a ladder and a rope');
  await ann.sees('Bring a ladder');
  expect(stored('Bring a ladder')).toBe(1);
  expect(field(ann)).toBe('');
});

test('it did arrive: once the chat shows it, it no longer waits in the field', async () => {
  const { ann } = await setUp();
  await openChat(ann, 'Ben');
  await chatIsLive(ann);
  network.swallows = 'down';
  await chat(ann, 'Bring a bag');
  await eventually(() => titles(ann).includes('Slow connection'));
  await ann.answer('Slow connection');

  network.swallows = null;
  network.cut();
  network.restore();
  await ann.sees('Bring a bag');
  await ann.until(() => field(ann) === '', 'an empty field');
});

test('it did arrive, and sending it again found no connection: still kept once', async () => {
  const { ann, stored } = await setUp();
  await openChat(ann, 'Ben');
  await chatIsLive(ann);
  network.swallows = 'down';
  await chat(ann, 'Bring a hose');
  await eventually(() => titles(ann).includes('Slow connection'));
  await ann.answer('Slow connection');

  network.swallows = null;
  network.cut();
  await ann.tap('send');
  await eventually(() => titles(ann).includes('Message not sent'));
  await ann.answer('Message not sent');
  expect(field(ann)).toBe('Bring a hose');
  network.restore();
  await ann.until(() => field(ann) === '', 'an empty field');
  await ann.sees('Bring a hose');
  expect(stored('Bring a hose')).toBe(1);
});

test('two that did arrive both leave the field, and what was written since stays', async () => {
  const { ann } = await setUp();
  await openChat(ann, 'Ben');
  await chatIsLive(ann);
  network.swallows = 'down';
  await chat(ann, 'Bring a saw');
  await chat(ann, 'And a ladder');
  await eventually(() => titles(ann).length === 2);
  await ann.answer('Slow connection');
  await ann.answer('Slow connection');
  await ann.type('Type a message', `${field(ann)}\nThanks`);

  network.swallows = null;
  network.cut();
  network.restore();
  await ann.until(() => field(ann) === 'Thanks', 'only the new words');
});

test('the helper changes while the chat is open: the field is for the new one', async () => {
  const { ann, catTakesOver } = await setUp();
  await openChat(ann, 'Ben');
  await ann.type('Type a message', 'Ben, are you close?');
  await catTakesOver();
  await ann.until(() => field(ann) === '', 'an empty field');
});
