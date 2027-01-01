import { accept, chat, neighbours, openMyGig, openNearbyGig, postGig } from './support/people';
import { happenedAt, phoneClock, phoneZone } from './support/time';
import type { Phone } from './support';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);

/** A paid gig, posted by tapping, and its id. */
async function posted(requester: Phone, title: string) {
  await postGig(requester, title);
  const gig = (await requester.myGigs()).find((each) => each.title === title);
  return gig!.id as string;
}

/** Accepted by the helper; both are left on the gig's screen. */
async function underway(requester: Phone, helper: Phone, title: string) {
  const id = await posted(requester, title);
  await openNearbyGig(helper, title);
  await openMyGig(requester, title);
  await accept(helper);
  await requester.answer('Gig updated');
  await requester.sees(`Chat with ${helper.owner}`);
  return id;
}

async function markDone(requester: Phone, helper: Phone) {
  await helper.tap('Mark as done');
  await helper.answer('Work finished?', 'Mark as done');
  await requester.answer('Gig updated');
  await requester.sees('Is the work done?');
}

test('New York, Los Angeles and Shanghai each see a New Year gig in their own time', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  const id = await underway(ann, ben, 'Sweep up confetti');
  await ben.goBack();
  await ann.goBack();
  // Posted just before midnight in New York, accepted just after
  happenedAt(id, 'createdAt', new Date('2026-01-01T04:59:00Z'));
  happenedAt(id, 'acceptedAt', new Date('2026-01-01T05:01:00Z'));

  const seen = [
    ['America/New_York', 'Dec 31, 2025, 11:59 PM', 'Jan 1, 2026, 12:01 AM'],
    ['America/Los_Angeles', 'Dec 31, 2025, 8:59 PM', 'Dec 31, 2025, 9:01 PM'],
    ['Asia/Shanghai', 'Jan 1, 2026, 12:59 PM', 'Jan 1, 2026, 1:01 PM'],
  ];
  for (const [zone, postedAt, acceptedAt] of seen) {
    phoneZone(zone);
    await openMyGig(ann, 'Sweep up confetti');
    await ann.sees(postedAt);
    await ann.sees(acceptedAt);
    await ann.goBack();
  }
});

test('the list counts minutes, hours and days without "1 hours" or "60 min"', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  const id = await posted(ann, 'Water the ferns');
  const steps: Array<[number, string]> = [
    [20_000, 'just now'],
    [MINUTE + 5_000, '1 min ago'],
    [59 * MINUTE + 30_000, '59 min ago'],
    [HOUR + 5_000, '1 hour ago'],
    [23 * HOUR + 59 * MINUTE, '23 hours ago'],
    [DAY + 5_000, '1 day ago'],
    [6 * DAY + 23 * HOUR, '6 days ago'],
  ];
  for (const [age, words] of steps) {
    happenedAt(id, 'createdAt', ago(age));
    await ben.pullToRefresh();
    await ben.sees(new RegExp(`posted ${words}$`));
  }
});

test('an older gig: the list and the gig itself give the same date, written properly', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  const id = await posted(ann, 'Paint the fence');
  // Three weeks ago at 2 in the morning UTC: still the evening before in New York
  const when = ago(21 * DAY);
  when.setUTCHours(2, 0, 0, 0);
  happenedAt(id, 'createdAt', when);
  phoneZone('America/New_York');
  const day = when.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

  await ben.pullToRefresh();
  await ben.sees(/posted /);
  const inList = ben.lines().find((line) => line.includes('posted '))!.split('posted ')[1];
  await ben.tap('Paint the fence');
  await ben.sees('Posted');
  const onGig = ben.lines().find((line) => line.startsWith(day.slice(0, 3)));

  expect({ inList, onGig: onGig?.replace(/, \d+:\d+ [AP]M$/, '') }).toEqual({ inList: day, onGig: day });
});

test('a phone clock 9 hours slow: a whole gig still works and reads sensibly', async () => {
  phoneClock(-9);
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await underway(ann, ben, 'Fix the gate');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ann, 'First');
  await ben.sees('First');
  await chat(ben, 'Second');
  await ann.sees('Second');
  // Newest first, whatever the clock says
  expect(await ann.readThrough(/^(First|Second)$/)).toEqual(['Second', 'First']);
  await ann.goBack();
  await ben.goBack();
  await markDone(ann, ben);
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ben.answer('Gig updated');
  await ben.sees('Completed');
  expect(ben.lines().filter((line) => /NaN|Invalid|-\d+ (min|hour|day)/.test(line))).toEqual([]);
});

test('a chat left open past midnight does not keep calling yesterday "Today"', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Late talk');
  await openNearbyGig(ben, 'Late talk');
  await accept(ben);
  await openMyGig(ann, 'Late talk');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ann, 'Good night');
  await ben.sees('Today');

  await ben.goTo('background');
  phoneClock(24);
  await ben.goTo('active');
  await chat(ben, 'Good morning');
  await ben.doesNotSee('Today');
});

test('the 72 hours run out while the requester is about to report a problem', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  const id = await underway(ann, ben, 'Mow the lawn');
  await markDone(ann, ben);
  await ann.tap('Report a problem');

  happenedAt(id, 'doneAt', ago(72 * HOUR + 1000));
  // Both are told the gig was paid
  const paid = await ann.answerWithNews('Gig updated', 'Report a problem?', 'Report problem');
  expect(paid.message).toContain('"Mow the lawn" was completed automatically and the helper was paid');
  await ann.answer('Could not report the problem');
  await ann.sees('Completed');
  for (const gone of ['Report a problem', "Confirm it's done"]) {
    expect(ann.hasButton(gone)).toBe(false);
  }
  await ben.answer('Gig updated');
  await ben.sees('Completed');
  await ben.goBack();
  await ben.tap('Wallet');
  await ben.sees('Earned: Mow the lawn');
  await ben.sees('+$17.00');
});

test('the 48 hours run out while the helper is deciding whether to decline', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  const id = await underway(ann, ben, 'Walk the dog');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ben.answer('Gig updated');
  await ben.tap('Decline');

  happenedAt(id, 'cancelRequestedAt', ago(48 * HOUR + 1000));
  const cancelled = await ben.answerWithNews('Gig updated', 'Decline cancellation?', 'Decline');
  expect(cancelled.message).toContain('"Walk the dog" has been cancelled and the reward refunded');
  await ben.answer('Could not decline');
  await ben.sees('Cancelled');
  for (const gone of ['Decline', 'Agree to cancel', 'Mark as done', /^Chat with/]) {
    expect(ben.hasButton(gone)).toBe(false);
  }
  await ann.answer('Gig updated');
  await ann.sees('Cancelled');
  await ann.goBack();
  await ann.tap('Wallet');
  await ann.sees('Refunded: Walk the dog');
});

test("a phone three days ahead keeps the button to report a problem while the server takes reports", async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await underway(ann, ben, 'Hang the curtains');
  await markDone(ann, ben);
  phoneClock(80);
  await ann.goBack();
  await ann.pullToRefresh();
  await ann.sees("Ben says it's done: please check");
  await openMyGig(ann, 'Hang the curtains');
  await ann.sees(/^Your helper marked this as done. Confirm it or report a problem by/);
  expect(ann.hasButton('Report a problem')).toBe(true);
});
