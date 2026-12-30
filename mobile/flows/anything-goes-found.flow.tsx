/**
 * What `anything-goes` turned up, each as a short fixed story.
 */
import { Network, database, phoneFor, type Phone } from './support';
import { accept, chat, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let network: Network;
beforeEach(async () => {
  network = await Network.start();
});
afterEach(() => network.stop());

const stored = (title: string): string[] =>
  database(
    'SELECT m.message FROM chat_messages m JOIN orders o ON o.id = m."orderId" WHERE o.title = $1 ORDER BY m."createdAt"',
    [title],
  ).map((row) => row.message);

async function until(phone: Phone, done: () => boolean) {
  for (let i = 0; i < 150 && !done(); i++) await phone.rest();
}

// The chat that was left keeps its own connection to get the first message
// through, and the new one doesn't wait for it
test('messages arrive in the order they were written, also after leaving the chat in a dead spot', async () => {
  const title = `Water the plants ${Date.now().toString(36)}`;
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const bo = await newcomer(phoneFor('Bo', network), spot);
  await postGig(ann, title);
  await openNearbyGig(bo, title);
  await accept(bo);
  await openMyGig(ann, title);

  await bo.tap('Chat with Ann');
  await chat(bo, 'Hello');
  await until(bo, () => stored(title).length === 1);

  network.cut();
  await chat(bo, 'I am at the front door');
  await bo.goBack();
  // Long enough for the pauses between the old chat's tries to grow
  await sleep(3500);
  network.restore();
  await bo.tap('Chat with Ann');
  await bo.sees('Hello');
  await chat(bo, 'Never mind, I am inside');

  await until(bo, () => stored(title).length === 3);
  expect(stored(title)).toEqual(['Hello', 'I am at the front door', 'Never mind, I am inside']);
});
