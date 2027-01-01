/** One chat, with the phone and the server out of step. */
import { Network, phoneFor, type Phone } from './support';
import { accept, chat, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';

const bubbles = (phone: Phone, said: string[]) => phone.lines().filter((line) => said.includes(line)).reverse();

test('the chat left and opened again with messages still to go: each arrives once, in the order typed', async () => {
  const location = somewhere();
  const network = await Network.start();
  try {
    const ann = await newcomer(phoneFor('Ann', network), location);
    const ben = await newcomer(phoneFor('Ben'), location);
    await postGig(ann, 'Water the plants');
    await openNearbyGig(ben, 'Water the plants');
    await accept(ben);
    await openMyGig(ann, 'Water the plants');
    await ann.tap('Chat with Ben');
    await ben.tap('Chat with Ann');
    for (const phone of [ann, ben]) await phone.type('Type a message', '');

    // Which connection takes what is partly luck, so give it a few goes
    for (let round = 1; round <= 3; round++) {
      const said = ['by the door', 'under the mat', 'the green one', 'thank you'].map((m) => `${m} (${round})`);
      network.cut();
      await chat(ann, said[0]);
      await chat(ann, said[1]);
      await ann.goBack();
      network.restore();
      await ann.tap('Chat with Ben');
      await chat(ann, said[2]);
      await chat(ann, said[3]);
      for (const message of said) await ben.sees(message);
      for (const message of said) await ann.sees(message);
      expect(bubbles(ben, said)).toEqual(said);
      expect(bubbles(ann, said)).toEqual(said);
    }
  } finally {
    network.stop();
  }
});
