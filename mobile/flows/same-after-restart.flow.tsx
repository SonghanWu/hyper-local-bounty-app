/**
 * What a page shows after something has happened is what it shows when the app is
 * opened anew. Every page has been looked at before, so each could still show how
 * things were.
 */
import { neighbours, openMyGig, openNearbyGig } from './support/people';
import { finishedGig, paidGig, setUpPayouts } from './support/seed';
import type { Phone } from './support';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Ann has one gig of each kind, and Ben is the other person in all of them. */
async function setUp() {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  for (const phone of [ann, ben]) await setUpPayouts(phone);
  await finishedGig(ben, ann, 'Water the plants', 30);
  const taken = await paidGig(ann, 'Rake the leaves');
  await ben.call('post', `/orders/${taken}/accept`);
  const open = await paidGig(ann, 'Walk the dog');
  const helping = await paidGig(ben, 'Paint the door');
  await ann.call('post', `/orders/${helping}/accept`);
  const nearby = await paidGig(ben, 'Fix the fence');
  const { id: annId } = (await ann.call('get', '/users/me')).user;
  return { ann, ben, taken, open, helping, nearby, annId };
}
type World = Awaited<ReturnType<typeof setUp>>;

/** Once nothing has changed for a while. */
async function settled(ann: Phone) {
  let before = '';
  for (let same = 0; same < 3; ) {
    await sleep(100);
    await ann.rest();
    const now = ann.lines().join('\n');
    same = now === before ? same + 1 : 0;
    before = now;
  }
  return before;
}

/** Each tab, and both lists of My gigs. */
async function lookAround(ann: Phone) {
  const seen: Record<string, string> = {};
  for (const tab of ['Nearby', 'Map', 'Wallet', 'Profile', 'My gigs']) {
    await ann.tap(tab);
    seen[tab] = await settled(ann);
  }
  for (const list of ['Posted', 'Helping']) {
    await ann.tap(new RegExp(`^${list} \\(`));
    seen[list] = await settled(ann);
  }
  delete seen['My gigs'];
  return seen;
}

const THINGS: Record<string, (world: World) => Promise<void>> = {
  'cancels an open gig': async ({ ann }) => {
    await openMyGig(ann, 'Walk the dog');
    await ann.tap('Cancel gig');
    await ann.answer(/^Cancel this gig/, 'Cancel gig');
    await ann.sees('You were refunded');
  },
  'rewords an open gig': async ({ ann }) => {
    await openMyGig(ann, 'Walk the dog');
    await ann.tap('Edit gig');
    await ann.type('What do you need done?', 'Walk two dogs');
    await ann.tap('Save changes');
    await ann.sees('Walk two dogs');
  },
  'accepts a gig': async ({ ann }) => {
    await openNearbyGig(ann, 'Fix the fence');
    await ann.tap(/^Accept for/);
    await ann.answer('Accept this gig?', 'Accept');
    await ann.answer('Gig accepted');
  },
  'marks the work as done': async ({ ann }) => {
    await openMyGig(ann, 'Paint the door', 'Helping');
    await ann.tap('Mark as done');
    await ann.answer('Work finished?', 'Mark as done');
    await ann.sees('Waiting for confirmation');
  },
  'drops out': async ({ ann }) => {
    await openMyGig(ann, 'Paint the door', 'Helping');
    await ann.tap('Cancel gig');
    await ann.answer('Drop out of this gig?', 'Drop out');
  },
  'asks to cancel a taken gig': async ({ ann }) => {
    await openMyGig(ann, 'Rake the leaves');
    await ann.tap('Cancel gig');
    await ann.answer('Cancel this gig?', 'Cancel gig');
    await ann.sees(/Cancellation requested|Waiting/);
  },
  'confirms that it is done': async ({ ann, ben, taken }) => {
    await ben.call('post', `/orders/${taken}/mark-done`);
    await openMyGig(ann, 'Rake the leaves');
    await ann.tap("Confirm it's done");
    await ann.answer('Is the work done?', 'Complete');
    await ann.sees('Completed');
  },
  'blocks the other person': async ({ ann }) => {
    await openNearbyGig(ann, 'Fix the fence');
    await ann.tap('Report or block');
    await ann.answer('Options', 'Block user');
    await ann.answer('Block Ben?', 'Block');
    await ann.answer('Blocked');
  },
  'changes their name and distance': async ({ ann }) => {
    await ann.tap('Profile');
    await ann.type('Name', 'Anna');
    await ann.tap('1 km');
    await ann.tap('Save changes');
    await ann.answer('Changes saved');
  },
  'hears that their gig was taken': async ({ ben, open }) => {
    await ben.call('post', `/orders/${open}/accept`);
    await sleep(1500);
  },
  'hears that they were paid': async ({ ann, ben, helping }) => {
    await ann.call('post', `/orders/${helping}/mark-done`);
    await ben.call('post', `/orders/${helping}/complete`);
    await sleep(1500);
  },
  'hears that the helper dropped out': async ({ ben, taken }) => {
    await ben.call('post', `/orders/${taken}/cancel`);
    await sleep(1500);
  },
};

/** All of them take five minutes: ALL=1. */
const USUAL = ['accepts a gig', 'confirms that it is done', 'hears that their gig was taken'];

test.each(process.env.ALL ? Object.keys(THINGS) : USUAL)('Ann %s: every page is as it is after a restart', async (thing) => {
  const world = await setUp();
  const { ann } = world;
  await ann.goHome();
  await lookAround(ann);
  await THINGS[thing](world);
  await settled(ann);
  ann.putAway();
  await ann.goHome();
  const live = await lookAround(ann);
  ann.putAway();
  await ann.closeApp();
  await ann.openApp();
  await ann.sees('Gigs near you');
  expect(live).toEqual(await lookAround(ann));
});
