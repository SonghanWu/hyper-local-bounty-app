import { phoneFor, sentToHelper, ServerTrouble } from './support';
import {
  accept,
  chat,
  fillInGig,
  finishPayoutSetup,
  newcomer,
  openMyGig,
  openNearbyGig,
  postGig,
  somewhere,
} from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Words meant for programmers, not for the person holding the phone. */
const JARGON = /status code|timeout of \d|Network Error|<html|Internal server error|\b(ACCEPTED|COMPLETED|PENDING)\b|undefined|\[object/;

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

/** Ann's requests go through the troubled server; Ben next door is unaffected. */
async function annAndBen() {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann', server), location);
  const ben = await newcomer(phoneFor('Ben'), location);
  return [ann, ben] as const;
}

test('a 502 page while posting: said in plain words, and the second try posts one gig', async () => {
  const [ann] = await annAndBen();
  server.on(/^POST \/orders$/, { status: 502 });
  await fillInGig(ann, 'Carry boxes');
  const told = await ann.answer('Could not post your gig');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');

  expect(await ann.myGigs()).toHaveLength(1);
  expect(told.message).not.toMatch(JARGON);
});

test('a 502 page while the payment opens: said in plain words, and paid once later', async () => {
  const [ann] = await annAndBen();
  server.on(/payment-sheet$/, { status: 502 });
  await fillInGig(ann, 'Fix a shelf');
  const [told] = await ann.answerBoth('Payment failed', 'Payment needed');
  await openMyGig(ann, 'Fix a shelf');
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');

  expect(ann.device.sheetsShown).toBe(1);
  expect(await ann.myGigs()).toHaveLength(1);
  expect(told.message).not.toMatch(JARGON);
});

test('the gig is saved but the server answers too late: trying again does not post it twice', async () => {
  const [ann] = await annAndBen();
  // The app gives up after 15 seconds
  server.on(/^POST \/orders$/, { delayMs: 16_000 });
  await fillInGig(ann, 'Water the garden');
  await sleep(15_500);
  const told = await ann.answer('Could not post your gig');
  // Told it failed, they press the same button again
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');

  expect((await ann.myGigs()).map((gig) => gig.title)).toEqual(['Water the garden']);
  expect(told.message).not.toMatch(JARGON);
});

test('accepted, but the answer was a 502: nobody says someone else took it', async () => {
  const [ann, ben] = await annAndBen();
  await ann.tap('Wallet');
  await ann.tap('Set up payouts');
  await finishPayoutSetup(ann);
  await ann.goHome();
  await postGig(ben, 'Walk the dog');
  await openNearbyGig(ann, 'Walk the dog');

  server.on(/\/accept$/, { status: 502, afterDoingIt: true });
  await ann.tap(/^Accept for /);
  await ann.answer('Accept this gig?', 'Accept');
  await ann.answer('Could not accept this gig');
  await ann.sees('In progress');
  expect(ann.device.dialogs).toEqual([]);
  expect(server.hits).toBe(1);
});

test('confirmed, but the server answered 500: the helper is paid once and the page says completed', async () => {
  const [ann, ben] = await annAndBen();
  await postGig(ann, 'Paint the fence');
  await openNearbyGig(ben, 'Paint the fence');
  await accept(ben);
  await openMyGig(ann, 'Paint the fence');
  const [{ id }] = await ann.myGigs();

  server.on(/\/complete$/, { status: 500, afterDoingIt: true });
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  const told = [(await ann.answer('Could not complete this gig')).message];
  // The server's own live update may already have refreshed the page
  for (let i = 0; i < 5; i++) await ann.rest();
  if (ann.hasButton("Confirm it's done")) {
    await ann.tap("Confirm it's done");
    await ann.answer('Is the work done?', 'Complete');
    told.push((await ann.answer('Could not complete this gig')).message);
    if (ann.hasButton("Confirm it's done")) {
      await ann.goBack();
      await openMyGig(ann, 'Paint the fence');
    }
  }
  await ann.sees('Completed');
  expect(await sentToHelper(id)).toBe('$17.00');
  expect(told.join(' | ')).not.toMatch(JARGON);
});

test('the profile met a busy server: it comes back by itself, and a refused save is explained', async () => {
  const [ann] = await annAndBen();
  server.on(/^GET \/users\/me$/, { status: 500 });
  await ann.tap('Profile');
  await ann.answer("Couldn't load your profile");
  // Not an empty name to be saved, and a way on that is right there
  expect(ann.buttons()).not.toContain('Save changes');
  expect(ann.buttons()).toContain('Log out');
  await ann.tap('Try again');
  await ann.sees('Save changes');
  expect(ann.reads("Couldn't load your profile")).toBe(false);

  // Later, with the server fine again
  await ann.tap('Nearby');
  await ann.tap('Profile');
  for (let i = 0; i < 10; i++) await ann.rest();
  const shown = ann.lines();

  server.on(/^PATCH \/users\/me$/, { status: 429 });
  await ann.type('Name', 'Ann Lee');
  await ann.tap('Save changes');
  expect((await ann.answer('Could not save your changes')).message).toMatch(/Try again in 15 minutes/);
  await ann.tap('Save changes');
  await ann.answer('Changes saved');

  expect(shown).toContain('Ann');
});

test("the server would not say what PinGig's fee is: a helper reads what they get as soon as it does", async () => {
  server.on(/^GET \/payments\/config$/, { status: 502, times: 100 });
  const [ann, ben] = await annAndBen();
  await setUpPayouts(ann);
  await paidGig(ben, 'Fix the fence');
  await openNearbyGig(ann, 'Fix the fence');
  await ann.sees(/^Accept/);
  expect(server.hits).toBeGreaterThan(0);
  server.heal();
  await ann.sees(/^You get \$17\.00 after PinGig's 15% fee/);
  await ann.tap(/^Accept/);
  expect((await ann.answer('Accept this gig?', 'Cancel')).message).toMatch(/^You receive \$17\.00/);
});

test('the server restarts in the middle of a chat: every message arrives, once', async () => {
  const [ann, ben] = await annAndBen();
  await postGig(ann, 'Bring a ladder');
  await openNearbyGig(ben, 'Bring a ladder');
  await accept(ben);
  await openMyGig(ann, 'Bring a ladder');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ann, 'Hello');
  await ben.sees('Hello');
  // The server's receipt for it has to get back before the lights go out
  for (let i = 0; i < 5; i++) await ann.rest();

  // Longer than the app keeps trying
  const back = server.restart(12_000);
  await sleep(500);
  await chat(ben, 'Outside now');
  await chat(ann, 'Coming down');
  await ann.answer('Message not sent');
  await back;

  await ann.sees('Outside now');
  await ann.tap('send');
  await ben.sees('Coming down');
  await ann.sees('Coming down');
  for (const phone of [ann, ben]) {
    for (const message of ['Hello', 'Outside now', 'Coming down']) {
      expect(phone.lines().filter((line) => line === message)).toHaveLength(1);
    }
    expect(phone.lines().join(' | ')).not.toMatch(JARGON);
  }
});
