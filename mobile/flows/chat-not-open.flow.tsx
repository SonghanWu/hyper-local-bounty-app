/** A chat that is on screen but shows no messages: news of them must not be held back. */
import { phoneFor, ServerTrouble } from './support';
import { accept, chat, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';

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
