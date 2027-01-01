/** A chat that is on screen but shows no messages: news of them must not be held back. */
import { database, phoneFor, ServerTrouble } from './support';
import { accept, chat, chatIsLive, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';

test('a chat that could not open does not silence news of its messages', async () => {
  const location = somewhere();
  const trouble = await ServerTrouble.start();
  try {
    const ann = await newcomer(phoneFor('Ann', trouble), location);
    const ben = await newcomer(phoneFor('Ben'), location);
    await postGig(ann, 'Carry the sofa');
    await openNearbyGig(ben, 'Carry the sofa');
    await accept(ben);
    await openMyGig(ann, 'Carry the sofa');
    await ben.tap('Chat with Ann');
    const { id } = (await ann.myGigs()).find((gig) => gig.title === 'Carry the sofa')!;
    const announced = () => ann.device.showsNotification({ type: 'CHAT_MESSAGE', orderId: id });

    trouble.on(/^GET \/chat\//, { status: 500 });
    await ann.tap('Chat with Ben');
    await ann.sees("Couldn't open this chat");
    await chat(ben, 'Which floor?');
    await ben.sees('Which floor?');
    expect(await announced()).toBe(true);

    // Open after all: what arrives now is on screen
    await ann.tap('Try again');
    await ann.sees('Which floor?');
    expect(await announced()).toBe(false);
  } finally {
    trouble.stop();
  }
});

test('a message the live connection did not bring appears when the phone is notified of it', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const ben = await newcomer(phoneFor('Ben'), location);
  await postGig(ann, 'Carry the lamp');
  await openNearbyGig(ben, 'Carry the lamp');
  await accept(ben);
  await openMyGig(ann, 'Carry the lamp');
  await ann.tap('Chat with Ben');
  await chatIsLive(ann);
  const { id } = (await ann.myGigs()).find((gig) => gig.title === 'Carry the lamp')!;
  // Saved by another server, which can't tell this one
  database(
    `INSERT INTO chat_messages ("orderId", "senderId", message)
     SELECT id, "helperId", 'I am downstairs' FROM orders WHERE id = $1`,
    [id],
  );
  for (let i = 0; i < 5; i++) await ann.rest();
  expect(ann.reads('I am downstairs')).toBe(false);
  expect(await ann.device.showsNotification({ type: 'CHAT_MESSAGE', orderId: id })).toBe(false);
  await ann.sees('I am downstairs');
});
