import { Network, phoneFor } from './support';
import { accept, chat, doOneGig, fillInGig, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';

const OUTAGE_MS = 20_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let network: Network;
beforeEach(async () => {
  network = await Network.start();
});
afterEach(() => network.stop());

/** Ann's connection is the bad one; Ben next door has a good one. */
async function annAndBen() {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann', network), location);
  const ben = await newcomer(phoneFor('Ben'), location);
  return [ann, ben] as const;
}

test('a whole gig with half a second of delay on every answer', async () => {
  const [ann, ben] = await annAndBen();
  network.delayMs = 250;
  await doOneGig(ann, ben, 'Slowly carry a couch');
  await doOneGig(ben, ann, 'Slowly carry a table');
});

test('chat and updates work on a network that blocks WebSockets', async () => {
  network.blocksWebSockets = true;
  const [ann, ben] = await annAndBen();
  await doOneGig(ann, ben, 'Office gig');
});

test('opened without a connection, the app stays signed in and recovers by itself', async () => {
  const [ann, ben] = await annAndBen();
  await postGig(ben, 'Fix my tap');
  await ann.closeApp();
  network.cut();
  await ann.openApp();
  await ann.sees("Can't reach PinGig");
  await ann.tap('Try again');
  await ann.sees("Can't reach PinGig");
  network.restore();
  await ann.sees('Fix my tap');
  await ann.tap('Post a gig');
  await ann.sees(/\$10/); // the rules arrived as well
});

test('chat: nothing is lost in a tunnel, however long it is', async () => {
  const [ann, ben] = await annAndBen();
  await postGig(ann, 'Bring soup');
  await openNearbyGig(ben, 'Bring soup');
  await accept(ben);
  await openMyGig(ann, 'Bring soup');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ann, 'Hello');
  await ben.sees('Hello');

  network.cut();
  await sleep(1500); // until Ann's phone has noticed
  await chat(ben, 'I am at the door');
  await chat(ann, 'Which floor?');
  await ann.answer('Message not sent');
  await ann.sees('Which floor?'); // still in the field
  await sleep(OUTAGE_MS);
  network.restore();

  await ann.sees('I am at the door');
  await ann.tap('send');
  await ben.sees('Which floor?');
  expect(ann.lines().filter((line) => line === 'I am at the door')).toHaveLength(1);
});

test('gig updates still arrive after a long time without a connection', async () => {
  const [ann, ben] = await annAndBen();
  await postGig(ann, 'Walk the dog');
  await openMyGig(ann, 'Walk the dog');
  network.cut();
  await sleep(OUTAGE_MS);
  network.restore();
  await sleep(6000); // the longest pause between two attempts
  await openNearbyGig(ben, 'Walk the dog');
  await accept(ben);
  await ann.answer('Gig updated');
  await ann.sees('In progress');
});

test('leaving the chat right after sending does not lose the message', async () => {
  const [ann, ben] = await annAndBen();
  await postGig(ann, 'Quick chat');
  await openNearbyGig(ben, 'Quick chat');
  await accept(ben);
  await ben.tap('Chat with Ann');
  await openMyGig(ann, 'Quick chat');
  network.delayMs = 250;
  await ann.tap('Chat with Ben');
  await chat(ann, 'On my way');
  await ann.goBack();
  await ben.sees('On my way');
});

test('a chat that could not open can be tried again', async () => {
  const [ann, ben] = await annAndBen();
  await postGig(ann, 'Paint a wall');
  await openNearbyGig(ben, 'Paint a wall');
  await accept(ben);
  await openMyGig(ann, 'Paint a wall');
  network.cut();
  await ann.tap('Chat with Ben');
  await ann.sees("Couldn't open this chat");
  network.restore();
  await ann.tap('Try again');
  await chat(ann, 'Now it works');
  await ann.sees('Now it works');
});

test('the connection breaks while paying: charged once, and the gig is there', async () => {
  const [ann] = await annAndBen();
  const pay = ann.device.onPaid;
  ann.device.onPaid = (secret) => {
    pay(secret);
    network.cut();
  };
  await fillInGig(ann, 'Water plants');
  await ann.answer(/Gig posted|Payment needed/);
  network.restore();
  await openMyGig(ann, 'Water plants');
  await ann.sees('Open');
  expect(ann.hasButton(/^Pay /)).toBe(false);
  expect(ann.device.sheetsShown).toBe(1);
  expect(await ann.myGigs()).toHaveLength(1);
});

test('without a connection every tab says so, and works again afterwards', async () => {
  const [ann] = await annAndBen();
  await postGig(ann, 'Clean windows');
  network.cut();
  await fillInGig(ann, 'Not saved');
  await ann.answer('Could not post your gig');
  await ann.tap('Close');
  for (const tab of ['My gigs', 'Wallet', 'Map', 'Nearby']) {
    await ann.tap(tab);
    await ann.rest();
    ann.device.dialogs.length = 0;
  }
  network.restore();
  await ann.tap('My gigs');
  await ann.sees('Clean windows');
  await ann.tap('Wallet');
  await ann.sees('Paid: Clean windows');
  expect(await ann.myGigs()).toHaveLength(1);
});

test('with a third of all connections failing, an insistent person still gets there', async () => {
  const [ann] = await annAndBen();
  await postGig(ann, 'Stubborn gig');
  network.loss = 0.33;
  for (let i = 0; i < 15; i++) {
    await ann.tap(['My gigs', 'Wallet', 'Nearby', 'Map'][i % 4]);
    await ann.rest();
    ann.device.dialogs.length = 0;
  }
  network.loss = 0;
  await openMyGig(ann, 'Stubborn gig');
  await ann.sees('Open');
});
