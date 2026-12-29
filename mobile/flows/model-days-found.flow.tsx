/**
 * Found while building `model-days`. Each test says what should happen.
 */
import { phoneFor, type Phone } from './support';
import { Faulty } from './support/faults';
import { accept, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';

let link: Faulty;
beforeEach(async () => {
  link = await Faulty.start();
});
afterEach(() => link.stop());

/** Bo, whose connection can fail, helps Ann with a gig. */
async function annAndBo(title: string) {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const bo = await newcomer(phoneFor('Bo', link), location);
  await postGig(ann, title);
  await openNearbyGig(bo, title);
  await accept(bo);
  return [ann, bo] as const;
}

/** The signal is gone just as they say yes. Returns what they are told. */
async function answerOffline(phone: Phone, dialog: string, button: string) {
  link.cut();
  await phone.answer(dialog, button);
  await phone.sees('Please try again.');
  // Long enough for whatever the app does next
  for (let i = 0; i < 10; i++) await phone.rest();
  link.restore();
  return phone.device.dialogs.splice(0).map((d) => d.title);
}

// Confirm, accept and cancel keep the gig on screen when this happens; these three don't

test('marking as done without a signal leaves the helper on the gig, ready to try again', async () => {
  const [, bo] = await annAndBo('Rake the yard');
  await bo.tap('Mark as done');
  const told = await answerOffline(bo, 'Work finished?', 'Mark as done');

  expect(bo.hasButton('Mark as done')).toBe(true);
  expect(told).toHaveLength(1);
});

test('agreeing to cancel without a signal leaves the helper on the gig, ready to try again', async () => {
  const [ann, bo] = await annAndBo('Sweep the steps');
  await openMyGig(ann, 'Sweep the steps');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await bo.answer('Gig updated');
  await bo.tap('Agree to cancel');
  const told = await answerOffline(bo, 'Agree to cancel?', 'Agree');

  expect(bo.hasButton('Agree to cancel')).toBe(true);
  expect(told).toHaveLength(1);
});

test('reporting a problem without a signal leaves the requester on the gig, ready to try again', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const bo = await newcomer(phoneFor('Bo', link), location);
  await postGig(bo, 'Fix the latch');
  await openNearbyGig(ann, 'Fix the latch');
  await accept(ann);
  await ann.tap('Mark as done');
  await ann.answer('Work finished?', 'Mark as done');
  await openMyGig(bo, 'Fix the latch');
  await bo.tap('Report a problem');
  const told = await answerOffline(bo, 'Report a problem?', 'Report problem');

  expect(bo.hasButton('Report a problem')).toBe(true);
  expect(told).toHaveLength(1);
});
