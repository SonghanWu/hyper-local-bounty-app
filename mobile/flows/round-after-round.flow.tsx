import type { Phone } from './support';
import { accept, chat, neighbours, openMyGig, openNearbyGig, postGig } from './support/people';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const rows = (phone: Phone, pattern: RegExp) => phone.lines().filter((line) => pattern.test(line));

/** Accept, both open the chat, say one thing each, and go back to the gig. */
async function takeAndTalk(requester: Phone, helper: Phone, word: string) {
  await accept(helper);
  await requester.answer('Gig updated');
  await requester.tap(`Chat with ${helper.owner}`);
  await helper.tap(`Chat with ${requester.owner}`);
  await chat(requester, `${word}?`);
  await helper.sees(`${word}?`);
  await chat(helper, `${word}!`);
  await requester.sees(`${word}!`);
  // The helper's phone hears of it separately, maybe a moment later
  await helper.sees(`${word}!`);
}

async function finish(requester: Phone, helper: Phone) {
  await helper.tap('Mark as done');
  await helper.answer('Work finished?', 'Mark as done');
  await requester.answer('Gig updated');
  await requester.tap("Confirm it's done");
  await requester.answer('Is the work done?', 'Complete');
  await requester.answer('Gig completed');
  await requester.sees('Completed');
  await helper.answer('Gig updated');
  await helper.sees('Completed');
}

async function counts(phone: Phone, posted: number, helping: number) {
  await phone.tap('My gigs');
  await phone.sees(`Posted (${posted})`);
  await phone.sees(`Helping (${helping})`);
}

test('the same errand six times, roles swapping: counts, chats, wallets and lists stay right', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  const posted = new Map([[ann, 0], [ben, 0]]);
  const history = new Map<Phone, string[]>([[ann, []], [ben, []]]);
  for (let round = 1; round <= 6; round++) {
    const [requester, helper] = round % 2 ? [ann, ben] : [ben, ann];
    await postGig(requester, 'Take out bins');
    await openNearbyGig(helper, 'Take out bins');
    // The newest of several gigs with this name is at the top
    await requester.tap('My gigs');
    await requester.tap(/^Posted \(/);
    await requester.sees(`Posted (${posted.get(requester)! + 1})`);
    const unaccepted = requester.lines().filter((line) => line === 'Open');
    expect(unaccepted).toHaveLength(1);
    await requester.tap(/^Open$/);
    await requester.sees('Requester');

    await takeAndTalk(requester, helper, `Round ${round}`);
    // Nothing said in an earlier round shows up here
    for (const phone of [ann, ben]) {
      expect(rows(phone, /^Round \d+[?!]$/).sort()).toEqual([`Round ${round}!`, `Round ${round}?`]);
    }
    await requester.goBack();
    await helper.goBack();
    await finish(requester, helper);
    await requester.goBack();
    await helper.goBack();

    posted.set(requester, posted.get(requester)! + 1);
    history.get(requester)!.unshift('−$20.00');
    history.get(helper)!.unshift('+$17.00');
    for (const [phone, other] of [[ann, ben], [ben, ann]]) {
      await counts(phone, posted.get(phone)!, posted.get(other)!);
      await phone.tap('Wallet');
      await phone.sees(history.get(phone)![0]);
      await phone.pullToRefresh();
      const amounts = () => rows(phone, /^[−+]\$/);
      for (let i = 0; i < 50 && amounts().length < history.get(phone)!.length; i++) await sleep(100);
      expect(amounts()).toEqual(history.get(phone));
      await phone.tap('Nearby');
      await phone.pullToRefresh();
      await phone.sees(/^No gigs within/);
    }
  }
});

test('taken and dropped three times before it gets done: one payment, one gig, no leftovers', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Assemble a shelf');
  await openMyGig(ann, 'Assemble a shelf');
  for (let round = 1; round <= 3; round++) {
    await openNearbyGig(ben, 'Assemble a shelf');
    await takeAndTalk(ann, ben, `Try ${round}`);
    await ann.goBack();
    await ben.goBack();
    await ben.tap('Cancel gig');
    await ben.answer('Drop out of this gig?', 'Drop out');
    await ben.answer('You dropped out');
    await ann.answer('Gig updated');
    await ann.sees('Open');
    expect(ann.hasButton(/^Chat with/)).toBe(false);
    await ben.goHome();
    await counts(ben, 0, 0);
  }
  await openNearbyGig(ben, 'Assemble a shelf');
  await takeAndTalk(ann, ben, 'Last try');
  // It was Ben every time, so what the two said before is still there
  const all = ['Last try', 'Try 1', 'Try 2', 'Try 3'].flatMap((words) => [`${words}!`, `${words}?`]);
  expect(rows(ben, /^(Try \d|Last try)[?!]$/).sort()).toEqual(all);
  await ann.goBack();
  await ben.goBack();
  await finish(ann, ben);
  await ann.goBack();
  await ben.goBack();
  await counts(ann, 1, 0);
  await counts(ben, 0, 1);
  await ann.tap('Wallet');
  await ann.sees('Paid: Assemble a shelf');
  expect(rows(ann, /^[−+]\$/)).toEqual(['−$20.00']);
  await ben.tap('Wallet');
  await ben.sees('Earned: Assemble a shelf');
  expect(rows(ben, /^[−+]\$/)).toEqual(['+$17.00']);
});
