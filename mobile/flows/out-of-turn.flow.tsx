/** Two loads of the same screen are under way at once, and their answers come in the wrong order. */
import { database, phoneFor, ServerTrouble } from './support';
import { chat, newcomer, openMyGig, openNearbyGig, accept, postGig, somewhere } from './support/people';
import { setUpPayouts } from './support/seed';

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

test('an old answer that comes late does not bring back how the gig was', async () => {
  const { ann, route } = await annWithGig();
  await openMyGig(ann, 'Mow the lawn');
  await ann.sees('Cancel gig');
  const old = trouble.hold(route);
  await ann.leaveAndReturn();
  await ann.until(old.answered, 'the old request');
  const [{ id }] = await ann.myGigs();
  await ann.call('post', `/orders/${id}/cancel`);
  await ann.leaveAndReturn();
  await ann.until(() => !ann.hasButton('Cancel gig'), 'the cancelled gig');
  old();
  await sleep(500);
  expect(ann.hasButton('Cancel gig')).toBe(false);
});

test('a gig that could not be opened does not close the one opened after it', async () => {
  const { ann } = await annWithGig();
  await postGig(ann, 'Walk the dog');
  const gigs = await ann.myGigs();
  const [lawn, dog] = ['Mow the lawn', 'Walk the dog'].map((title) => gigs.find((gig) => gig.title === title)!.id);
  let fail!: () => void;
  const until = new Promise<void>((done) => (fail = done));
  trouble.on(new RegExp(`^GET /orders/${lawn}$`), { status: 404, until });
  ann.device.tapNotification(lawn);
  await ann.until(() => trouble.hits === 1, 'the first gig to be asked for');
  const answer = trouble.hold(new RegExp(`^GET /orders/${dog}$`));
  ann.device.tapNotification(dog);
  await ann.until(answer.answered, 'the second gig to be asked for');
  fail();
  await sleep(500);
  answer();
  await ann.sees('Walk the dog');
  await ann.sees('Cancel gig');
  expect(ann.device.dialogs).toHaveLength(0);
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
  await sleep(300);
  expect(ann.reads('Save changes')).toBe(false);
  first();
  await ann.sees('Save changes');
  expect(ann.typedIn('Name')).toBe('Ann');
  second();
  await sleep(300);
  expect(ann.typedIn('Name')).toBe('Ann');
});

test('Profile opens although the newer of two tries failed', async () => {
  const { ann } = await annWithGig();
  const route = /^GET \/users\/me$/;
  const first = trouble.hold(route);
  trouble.on(route, { status: 500 });
  await ann.tap('Profile');
  await ann.until(first.answered, 'the first request');
  await ann.leaveAndReturn();
  await ann.answer("Couldn't load your profile");
  first();
  await ann.sees('Save changes');
  expect(ann.typedIn('Name')).toBe('Ann');
});

test('a further distance is searched although a reload nobody asked for failed meanwhile', async () => {
  const there = somewhere();
  await postGig(await newcomer(phoneFor('Ann'), there), 'Walk the dog');
  const ben = await newcomer(phoneFor('Ben', trouble), { latitude: there.latitude + 0.0315, longitude: there.longitude });
  await postGig(ben, 'Mow the lawn');
  const [{ id }] = await ben.myGigs();
  const cat = await newcomer(phoneFor('Cat'), there);
  await setUpPayouts(cat);
  await ben.tap('Nearby');
  await ben.tap('1 km');
  await ben.sees('No gigs within 1 km');

  const route = /^GET \/orders\/nearby/;
  const first = trouble.hold(route);
  trouble.on(route, { status: 502 });
  await ben.tap('5 km');
  await ben.until(first.answered, 'the search');
  await cat.call('post', `/orders/${id}/accept`);
  await ben.until(() => trouble.hits === 2, 'the reload');
  await sleep(300);
  first();
  await ben.sees('Walk the dog');
});

test('something done to one gig stays under way while another gig is opened and changed', async () => {
  const { ann } = await annWithGig();
  await postGig(ann, 'Walk the dog');
  const gigs = await ann.myGigs();
  const [lawn, dog] = ['Mow the lawn', 'Walk the dog'].map((title) => gigs.find((gig) => gig.title === title)!.id);
  await openMyGig(ann, 'Mow the lawn');
  let end!: () => void;
  const until = new Promise<void>((resolve) => (end = resolve));
  const cancels = (id: string) => trouble.on(new RegExp(`^POST /orders/${id}/cancel$`), { status: 500, until });
  cancels(lawn);
  await ann.tap('Cancel gig');
  await ann.answer(/^Cancel this gig/, 'Cancel gig');
  await ann.until(() => trouble.hits === 1, 'the first cancel');

  ann.device.tapNotification(dog);
  await ann.sees('Walk the dog');
  cancels(dog);
  await ann.tap('Cancel gig');
  await ann.answer(/^Cancel this gig/, 'Cancel gig');
  await ann.until(() => trouble.hits === 2, 'the second cancel');

  ann.device.tapNotification(lawn);
  await ann.sees('Mow the lawn');
  await ann.sees('Requester');
  await sleep(300);
  expect(ann.buttons()).not.toContain('Cancel gig');
  expect(ann.buttons()).not.toContain('Edit gig');
  end();
  await ann.answer('Could not cancel this gig');
  await ann.answer('Could not cancel this gig');
  await ann.until(() => ann.buttons().includes('Cancel gig'), 'the buttons');
});

test('an answer to the helper who wrote does not reach the new one when the phone cannot tell who is helping', async () => {
  const home = somewhere();
  const ann = await newcomer(phoneFor('Ann', trouble), home);
  await postGig(ann, 'Mow the lawn');
  const [{ id }] = await ann.myGigs();
  const ben = await newcomer(phoneFor('Ben'), home);
  const cat = await newcomer(phoneFor('Cat'), home);
  await setUpPayouts(ben);
  await setUpPayouts(cat);
  await openNearbyGig(ben, 'Mow the lawn');
  await accept(ben);
  await ben.tap('Chat with Ann');
  await chat(ben, 'Where is the key?');
  await openMyGig(ann, 'Mow the lawn');
  await ann.sees('Chat with Ben');

  trouble.on(new RegExp(`^GET /orders/${id}$`), { status: 502, times: 1000 });
  await ben.call('post', `/orders/${id}/cancel`);
  await cat.call('post', `/orders/${id}/accept`);
  await sleep(1000);
  while (ann.device.dialogs.length) await ann.answer(ann.device.dialogs[ann.device.dialogs.length - 1].title);
  await ann.tap('Chat with Ben');
  await ann.sees('Where is the key?');
  await chat(ann, 'Under the pot');
  await ann.answer('Message not sent');
  expect(database('SELECT message FROM chat_messages WHERE "orderId" = $1', [id]).map((m) => m.message)).toEqual(['Where is the key?']);
});
