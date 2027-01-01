/** Two loads of the same screen are under way at once, and their answers come in the wrong order. */
import { phoneFor, ServerTrouble } from './support';
import { newcomer, openMyGig, postGig, somewhere } from './support/people';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let trouble: ServerTrouble;
beforeEach(async () => {
  trouble = await ServerTrouble.start();
});
afterEach(() => trouble.stop());

async function annWithGig() {
  const ann = await newcomer(phoneFor('Ann', trouble), somewhere());
  await postGig(ann, 'Mow the lawn');
  const [{ id }] = await ann.myGigs();
  return { ann, route: new RegExp(`^GET /orders/${id}$`) };
}

test('back in the app while a gig still loads: no "Gig not found" when the second try fails', async () => {
  const { ann, route } = await annWithGig();
  const first = trouble.hold(route);
  trouble.on(route, { status: 500 });
  await ann.tap('My gigs');
  await ann.tap(/Mow the lawn/);
  await ann.until(first.answered, 'the first request');
  await ann.leaveAndReturn();
  await ann.until(() => trouble.hits === 2, 'the second request');
  await sleep(300);
  expect(ann.reads('Gig not found')).toBe(false);
  first();
  await ann.sees('Cancel gig');
  expect(ann.device.dialogs).toHaveLength(0);
});

test('an old request that fails late does not call a fresh gig out of date', async () => {
  const { ann, route } = await annWithGig();
  await openMyGig(ann, 'Mow the lawn');
  await ann.sees('Cancel gig');
  let fail!: () => void;
  trouble.on(route, { status: 502, afterDoingIt: true, until: new Promise<void>((done) => (fail = done)) });
  await ann.leaveAndReturn();
  await ann.until(() => trouble.hits === 1, 'the old request');
  await ann.leaveAndReturn();
  await sleep(500);
  fail();
  await sleep(500);
  expect(ann.reads(/may be out of date/)).toBe(false);
  await ann.sees('Cancel gig');
});

test('Profile shows no empty form while the newest answer is on its way', async () => {
  const { ann } = await annWithGig();
  const route = /^GET \/users\/me$/;
  const first = trouble.hold(route);
  const second = trouble.hold(route);
  await ann.tap('Profile');
  await ann.until(first.answered, 'the first request');
  await ann.leaveAndReturn();
  await ann.until(second.answered, 'the second request');
  first();
  await sleep(500);
  expect(ann.reads('Save changes')).toBe(false);
  second();
  await ann.sees('Save changes');
});
