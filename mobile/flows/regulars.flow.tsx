/**
 * The same two or three people, gig after gig over weeks, each posting one week
 * and helping the next. After every step the lists, status badges, gig pages,
 * wallets and profiles on every phone have to agree with each other and with the
 * server. A small book of what happened says what each of them should see.
 */
import fs from 'fs';
import { database, phoneFor, sentToHelper, type Phone } from './support';
import {
  accept,
  chat,
  fillInGig,
  neighbours,
  newcomer,
  openMyGig,
  openNearbyGig,
  somewhere,
} from './support/people';
import { helperShare } from '../src/utils/reward';
import { setUpPayouts } from './support/seed';
import { happenedAt } from './support/time';

type State = 'unpaid' | 'open' | 'taken' | 'done' | 'asked' | 'declined' | 'disputed' | 'completed' | 'cancelled';

interface Gig {
  id: string;
  title: string;
  cents: number;
  by: Phone;
  helper?: Phone;
  state: State;
  /** Settled or not, its chat stays readable. */
  wasDisputed?: boolean;
  /** Money was taken from the poster's card. */
  paid: boolean;
  said: string[];
}

/** Everything these people have done together, per test. */
let book: Gig[] = [];
let names = new Map<Phone, string>();
beforeEach(() => {
  book = [];
  names = new Map();
});

const nameOf = (phone: Phone) => names.get(phone) ?? phone.owner;
const dollars = (cents: number) => (cents / 100).toFixed(2);
/** What the helper is left with after the 15% fee, as the app works it out. */
const share = (cents: number) => helperShare(cents / 100, 15).toFixed(2);
const underWay: State[] = ['taken', 'done', 'asked', 'declined', 'disputed'];
const PILL = (state: State) =>
  underWay.includes(state)
    ? 'In progress'
    : { unpaid: 'Payment needed', open: 'Open', completed: 'Completed', cancelled: 'Cancelled' }[
        state as 'unpaid' | 'open' | 'completed' | 'cancelled'
      ];
const ACTIONS =
  /^(Confirm it's done|Report a problem|Mark as done|Cancel gig|Edit gig|Edit and reopen|Agree to cancel|Decline|Chat with .*|Accept for .*|Pay .*)$/;
const NOTICES = /^(Is the work done\?|Waiting for confirmation|Cancellation requested|Cancellation declined|Problem reported|Payment on hold)$/;

/** What this person may do on this gig's page, and what it says it is waiting for. */
function pageOf(gig: Gig, phone: Phone) {
  const mine = gig.by === phone;
  const chatWith = `Chat with ${nameOf(mine ? gig.helper ?? phone : gig.by)}`;
  const { state } = gig;
  const actions: string[] = [];
  if (mine) {
    if (state === 'unpaid') actions.push('Cancel gig', 'Edit gig', `Pay $${dollars(gig.cents)} to publish`);
    if (state === 'open') actions.push('Cancel gig', 'Edit gig');
    if (state === 'taken') actions.push('Cancel gig');
    if (state === 'done') actions.push('Report a problem');
    if (underWay.includes(state)) actions.push("Confirm it's done", chatWith);
  } else {
    if (state === 'taken') actions.push('Mark as done');
    if (state === 'asked') actions.push('Agree to cancel', 'Decline');
    if (['taken', 'done', 'declined', 'disputed'].includes(state)) actions.push('Cancel gig');
    if (underWay.includes(state)) actions.push(chatWith);
  }
  if (state === 'completed' || (state === 'cancelled' && gig.wasDisputed)) actions.push(chatWith);
  const notice = {
    done: mine ? 'Is the work done?' : 'Waiting for confirmation',
    asked: 'Cancellation requested',
    declined: 'Cancellation declined',
    disputed: 'Problem reported',
  }[state as 'done' | 'asked' | 'declined' | 'disputed'];
  return { actions: actions.sort(), notices: notice ? [notice] : [] };
}

/** The line under it in My gigs: what it waits for from this person, or who the other one is. */
function lineOf({ state, by, helper }: Gig, phone: Phone) {
  if (state === 'disputed' || state === 'declined') return 'In dispute: explain what happened';
  if (by !== phone) return state === 'asked' ? 'The requester wants to cancel: please answer' : `For ${nameOf(by)}`;
  if (state === 'done') return `${nameOf(helper!)} says it's done: please check`;
  return helper && state !== 'cancelled' ? `${nameOf(helper)} is your helper` : 'Posted';
}

const postedBy = (phone: Phone) => book.filter((gig) => gig.by === phone);
const helpedBy = (phone: Phone) => book.filter((gig) => gig.helper === phone);

async function until(phone: Phone, read: () => unknown, expected: unknown) {
  const end = Date.now() + 30_000;
  const wanted = JSON.stringify(expected);
  while (JSON.stringify(read()) !== wanted && Date.now() < end) await phone.rest();
  expect({ who: phone.owner, sees: read() }).toEqual({ who: phone.owner, sees: expected });
}

/** The rows of the open tab: title, the line under it, and the badge. */
const rows = (phone: Phone) => {
  const lines = phone.lines();
  return lines
    .flatMap((line, i) =>
      book.some((gig) => gig.title === line)
        ? [`${line} | ${lines[i + 1].replace(/, posted .*|^Posted .*/, (m) => (m.startsWith(',') ? '' : 'Posted'))} | ${lines[i + 2]}`]
        : [],
    )
    .sort();
};

async function checkLists(phone: Phone) {
  const posted = postedBy(phone);
  const helping = helpedBy(phone);
  await phone.goHome();
  await phone.tap('My gigs');
  await phone.sees(`Posted (${posted.length})`);
  await phone.sees(`Helping (${helping.length})`);
  await phone.tap(/^Posted \(/);
  await until(
    phone,
    () => rows(phone),
    posted
      .map((g) => `${g.title} | ${lineOf(g, phone)} | ${PILL(g.state)}`)
      .sort(),
  );
  await phone.tap(/^Helping \(/);
  await until(phone, () => rows(phone), helping.map((g) => `${g.title} | ${lineOf(g, phone)} | ${PILL(g.state)}`).sort());
}

async function checkWallet(phone: Phone) {
  const expected = [
    ...postedBy(phone)
      .filter((g) => g.paid)
      .flatMap((g) => [
        `Paid: ${g.title} | −$${dollars(g.cents)}`,
        ...(g.state === 'cancelled' ? [`Refunded: ${g.title} | +$${dollars(g.cents)}`] : []),
      ]),
    ...helpedBy(phone)
      .filter((g) => g.state === 'completed')
      .map((g) => `Earned: ${g.title} | +$${share(g.cents)}`),
  ].sort();
  await phone.goHome();
  await phone.tap('Wallet');
  await until(
    phone,
    () => {
      const lines = phone.lines();
      return lines
        .flatMap((line, i) =>
          /^(Paid|Earned|Refunded)[^:]*:/.test(line) ? [`${line} | ${lines.slice(i).find((l) => /^[−+]\$/.test(l))}`] : [],
        )
        .sort();
    },
    expected,
  );
}

async function checkServer(phone: Phone) {
  const STATUS = (s: State) =>
    underWay.includes(s) ? 'ACCEPTED' : s === 'completed' ? 'COMPLETED' : s === 'cancelled' ? 'CANCELLED' : 'PENDING';
  const theirs = (await phone.myGigs()).map((o) => `${o.title} | ${o.status} | ${Number(o.rewardAmount).toFixed(2)}`);
  expect(theirs.sort()).toEqual(
    [...postedBy(phone), ...helpedBy(phone)].map((g) => `${g.title} | ${STATUS(g.state)} | ${dollars(g.cents)}`).sort(),
  );
}

async function checkPage(phone: Phone, gig: Gig) {
  await phone.goHome();
  await openMyGig(phone, gig.title, gig.by === phone ? 'Posted' : 'Helping');
  const read = () => ({
    badge: phone.lines().filter((line) => line === PILL(gig.state)).length > 0,
    actions: phone.buttons().filter((label) => ACTIONS.test(label)).sort(),
    notices: phone.lines().filter((line) => NOTICES.test(line)),
  });
  await until(phone, read, { badge: true, ...pageOf(gig, phone) });
}

/** Lists, badges, wallet and server for everyone, and these gigs' pages. */
async function agree(people: Phone[], ...pages: Gig[]) {
  for (const phone of people) {
    await checkServer(phone);
    await checkLists(phone);
    await checkWallet(phone);
    for (const gig of pages) {
      if (gig.by === phone || gig.helper === phone) await checkPage(phone, gig);
    }
  }
}

// ── What they do ───────────────────────────────────────────────────────

async function regulars<const N extends string[]>(...who: N) {
  const phones = (await neighbours(...who)) as Phone[];
  for (const phone of phones) await setUpPayouts(phone);
  return phones as { [K in keyof N]: Phone };
}

async function open(phone: Phone, gig: Gig) {
  await phone.goHome();
  await openMyGig(phone, gig.title, gig.by === phone ? 'Posted' : 'Helping');
}

async function post(by: Phone, title: string, cents = 2000, { pay = true } = {}) {
  await by.goHome();
  by.device.card = pay ? 'pay' : 'cancel';
  await fillInGig(by, title, dollars(cents));
  await by.answer(pay ? 'Gig posted' : 'Payment needed');
  by.device.card = 'pay';
  const { id } = (await by.myGigs()).find((o) => o.title === title)!;
  const gig: Gig = { id, title, cents, by, state: pay ? 'open' : 'unpaid', paid: pay, said: [] };
  book.push(gig);
  return gig;
}

async function take(helper: Phone, gig: Gig) {
  await helper.goHome();
  await openNearbyGig(helper, gig.title);
  await accept(helper);
  Object.assign(gig, { helper, state: 'taken' });
}

async function markDone(gig: Gig) {
  await open(gig.helper!, gig);
  await gig.helper!.tap('Mark as done');
  await gig.helper!.answer('Work finished?', 'Mark as done');
  await gig.helper!.sees('Waiting for confirmation');
  gig.state = 'done';
}

async function confirm(gig: Gig) {
  await open(gig.by, gig);
  await gig.by.tap("Confirm it's done");
  await gig.by.answer('Is the work done?', 'Complete');
  await gig.by.answer('Gig completed');
  await gig.by.sees('Completed');
  gig.state = 'completed';
  expect(await sentToHelper(gig.id)).toBe(`$${share(gig.cents)}`);
}

async function finish(gig: Gig) {
  await markDone(gig);
  await confirm(gig);
}

/** The poster cancels, or asks to if someone is on it. */
async function cancel(gig: Gig) {
  const asks = gig.state === 'taken';
  await open(gig.by, gig);
  await gig.by.tap('Cancel gig');
  await gig.by.answer('Cancel this gig?', 'Cancel gig');
  await gig.by.answer(asks ? 'Cancellation requested' : 'Gig cancelled');
  gig.state = asks ? 'asked' : 'cancelled';
}

async function answerCancel(gig: Gig, button: 'Agree to cancel' | 'Decline') {
  const helper = gig.helper!;
  await open(helper, gig);
  await helper.tap(button);
  if (button === 'Decline') {
    await helper.answer('Decline cancellation?', 'Decline');
    await helper.sees('Cancellation declined');
    Object.assign(gig, { state: 'declined', wasDisputed: true });
  } else {
    await helper.answer('Agree to cancel?', 'Agree');
    await helper.sees('Cancelled');
    gig.state = 'cancelled';
  }
}

async function dropOut(gig: Gig) {
  const helper = gig.helper!;
  await open(helper, gig);
  await helper.tap('Cancel gig');
  await helper.answer('Drop out of this gig?', 'Drop out');
  await helper.answer('You dropped out');
  Object.assign(gig, { helper: undefined, state: 'open', said: [] });
}

/** The helper gives up where dropping out is no longer possible: the poster is refunded. */
async function giveUp(gig: Gig) {
  const helper = gig.helper!;
  await open(helper, gig);
  await helper.tap('Cancel gig');
  expect((await helper.answer('Cancel this gig?', 'Cancel gig')).message).toMatch(/refunded/);
  await helper.answer('Gig cancelled');
  await helper.sees('Cancelled');
  gig.state = 'cancelled';
}

async function report(gig: Gig) {
  await open(gig.by, gig);
  await gig.by.tap('Report a problem');
  await gig.by.answer('Report a problem?', 'Report problem');
  await gig.by.sees('Problem reported');
  Object.assign(gig, { state: 'disputed', wasDisputed: true });
}

/** Say something from the gig's page; the other reads it in theirs. */
async function talk(from: Phone, gig: Gig, words: string) {
  const to = from === gig.by ? gig.helper! : gig.by;
  await open(from, gig);
  await from.tap(`Chat with ${nameOf(to)}`);
  await chat(from, words);
  await from.sees(words);
  gig.said.push(words);
  await open(to, gig);
  await to.tap(`Chat with ${nameOf(from)}`);
  await to.sees(words);
}

/** Every chat of theirs holds its own words and nobody else's. */
async function checkChats(phone: Phone) {
  const everything = book.flatMap((gig) => gig.said);
  for (const gig of book) {
    if ((gig.by !== phone && gig.helper !== phone) || !gig.helper) continue;
    if (gig.state !== 'completed' && !underWay.includes(gig.state)) continue;
    await open(phone, gig);
    await phone.tap(`Chat with ${nameOf(gig.by === phone ? gig.helper : gig.by)}`);
    await until(phone, () => phone.hasButton('send'), true);
    const read = () => everything.flatMap((words) => phone.lines().filter((line) => line === words)).sort();
    await until(phone, read, [...gig.said].sort());
  }
}

/** A week goes by: all that has happened so far did so seven days earlier. */
function weekPasses() {
  for (const column of ['createdAt', 'acceptedAt', 'doneAt', 'completedAt']) {
    database(
      `UPDATE orders SET "${column}" = "${column}" - interval '7 days'
       WHERE id = ANY($1) AND status IN ('COMPLETED', 'CANCELLED')`,
      [book.map((gig) => gig.id)],
    );
  }
}

const newToken = () => `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
/** The gigs of the notifications this phone has had, oldest first. */
const notificationsTo = (token: string): Array<{ orderId: string; body: string }> =>
  fs
    .readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8')
    .split('\n')
    .slice(0, -1) // The last one may be half written
    .filter((line) => line.startsWith('FLOW push '))
    .map((line) => JSON.parse(line.slice('FLOW push '.length)))
    .filter((push) => push.to === token && push.data.orderId)
    .map((push) => ({ orderId: push.data.orderId, body: push.body }));

async function reopen(phone: Phone) {
  await phone.closeApp();
  await phone.openApp();
  await phone.sees('Gigs near you');
}

// ── The stories ────────────────────────────────────────────────────────

test('three weeks of doing each other favours: every list, badge and cent stays right', async () => {
  const [ann, ben] = await regulars('Ann', 'Ben');
  const rounds = [
    ['Mow Ann’s lawn', 'Fix Ben’s bike'],
    ['Walk Ann’s dog', 'Water Ben’s plants'],
    ['Paint Ann’s shed', 'Move Ben’s boxes'],
  ];
  for (const [week, [hers, his]] of rounds.entries()) {
    const first = await post(ann, hers, 2000 + week * 150);
    const second = await post(ben, his, 1575 + week * 100);
    await take(ben, first);
    await agree([ann, ben]);
    await take(ann, second);
    await markDone(first);
    await agree([ann, ben], first, second);
    await confirm(first);
    await finish(second);
    await agree([ann, ben], first, second);
    weekPasses();
  }
  // What was done three weeks ago is still there to read
  await agree([ann, ben], book[0]);
});

test('cancelled at every stage, both ways round', async () => {
  const [ann, ben] = await regulars('Ann', 'Ben');
  const unpaid = await post(ann, 'Never paid for', 1100, { pay: false });
  await agree([ann, ben], unpaid);
  await cancel(unpaid);
  await agree([ann, ben], unpaid);

  const open_ = await post(ben, 'Nobody took it', 1200);
  await cancel(open_);
  await agree([ann, ben], open_);

  const agreed = await post(ann, 'Called off together', 1300);
  await take(ben, agreed);
  await cancel(agreed);
  await agree([ann, ben], agreed);
  await answerCancel(agreed, 'Agree to cancel');
  await agree([ann, ben], agreed);

  const declined = await post(ben, 'Argued about', 1400);
  await take(ann, declined);
  await cancel(declined);
  await answerCancel(declined, 'Decline');
  await agree([ann, ben], declined);
  await giveUp(declined);
  await agree([ann, ben], declined);

  const late = await post(ann, 'Dropped when done', 1500);
  await take(ben, late);
  await markDone(late);
  await dropOut(late);
  await agree([ann, ben], late);
  await cancel(late);
  await agree([ann, ben], late);

  const dropped = await post(ben, 'Dropped then cancelled', 1600);
  await take(ann, dropped);
  await dropOut(dropped);
  await agree([ann, ben], dropped);
  await cancel(dropped);
  await agree([ann, ben], dropped, late);
});

test('one does not answer for days: the refund and the pay-out reach both phones by themselves', async () => {
  const [ann, ben] = await regulars('Ann', 'Ben');
  const unanswered = await post(ann, 'No reply to cancel', 2200);
  const unconfirmed = await post(ben, 'No reply to done', 2600);
  await take(ben, unanswered);
  await take(ann, unconfirmed);
  await cancel(unanswered);
  await markDone(unconfirmed);
  await agree([ann, ben], unanswered, unconfirmed);

  // Both leave the pages open while the days go by
  await open(ann, unanswered);
  await open(ben, unconfirmed);
  happenedAt(unanswered.id, 'cancelRequestedAt', new Date(Date.now() - 49 * 3_600_000));
  happenedAt(unconfirmed.id, 'doneAt', new Date(Date.now() - 73 * 3_600_000));
  unanswered.state = 'cancelled';
  await ann.sees('Cancelled');
  unconfirmed.state = 'completed';
  // The payout sweep for unanswered gigs runs on a timer of its own
  await ben.leaveAndReturn();
  await ben.sees('Completed');
  await agree([ann, ben], unanswered, unconfirmed);
});

test('a problem reported in the middle of other work, and a second one settled by PinGig', async () => {
  const [ann, ben] = await regulars('Ann', 'Ben');
  const bad = await post(ann, 'Clean the gutters', 3000);
  const fine = await post(ben, 'Sweep the yard', 1800);
  await take(ben, bad);
  await take(ann, fine);
  await talk(ben, bad, 'Gutters are done');
  await markDone(bad);
  await report(bad);
  await agree([ann, ben], bad, fine);

  await finish(fine);
  await agree([ann, ben], bad, fine);
  await talk(ann, bad, 'Half of them are still full');
  await checkChats(ann);
  await checkChats(ben);

  const second = await post(ben, 'Stack the wood', 2400);
  await take(ann, second);
  await markDone(second);
  await talk(ben, second, 'It fell over [fake:payout]');
  await report(second);
  await ben.sees('Completed');
  second.state = 'completed';
  await agree([ann, ben], bad, second);

  await giveUp(bad);
  await agree([ann, ben], bad, second, fine);
});

test('edited while the other is looking, then taken: the new words are everywhere', async () => {
  const [ann, ben] = await regulars('Ann', 'Ben');
  const gig = await post(ann, 'Carry a chair', 1900);
  await ben.goHome();
  await openNearbyGig(ben, 'Carry a chair');

  await open(ann, gig);
  await ann.tap('Edit gig');
  await ann.type('What do you need done?', 'Carry two chairs');
  await ann.type('Details (optional)', 'Third floor, no lift');
  await ann.tap('Save changes');
  await ann.savedChanges();
  await ann.sees('Third floor, no lift');
  gig.title = 'Carry two chairs';

  // Ben says yes to the old wording
  await ben.tap(/^Accept for /);
  await ben.answer('Accept this gig?', 'Accept');
  expect((await ben.answer('Could not accept this gig')).message).toMatch(/just changed/);
  await ben.sees('Carry two chairs');
  await ben.sees('Third floor, no lift');
  await accept(ben);
  Object.assign(gig, { helper: ben, state: 'taken' });
  await agree([ann, ben], gig);
  await talk(ben, gig, 'On my way up');
  await finish(gig);
  await agree([ann, ben], gig);
  await checkChats(ben);

  // Ben's turn to post, unpaid at first, reworded before paying
  const his = await post(ben, 'Hang a mirror', 1750, { pay: false });
  await open(ben, his);
  await ben.tap('Edit gig');
  await ben.type('What do you need done?', 'Hang two mirrors');
  await ben.tap('Save changes');
  await ben.savedChanges();
  await ben.sees('Hang two mirrors');
  his.title = 'Hang two mirrors';
  await ben.tap(/^Pay /);
  await ben.answer('Payment received');
  Object.assign(his, { state: 'open', paid: true });
  await take(ann, his);
  await finish(his);
  await agree([ann, ben], gig, his);
});

test('dropped and reopened: another regular takes it, and the first keeps nothing of it', async () => {
  const [ann, ben, cat] = await regulars('Ann', 'Ben', 'Cat');
  const token = (ben.device.pushToken = newToken());
  await reopen(ben);
  const gig = await post(ann, 'Look after the rabbit', 3500);
  await take(ben, gig);
  await talk(ann, gig, 'Ben, hay is in the hall');
  await dropOut(gig);
  await agree([ann, ben, cat], gig);

  await take(cat, gig);
  await talk(cat, gig, 'Cat here, got the hay');
  await agree([ann, ben, cat], gig);
  await cat.goHome();
  await openMyGig(cat, gig.title, 'Helping');
  await cat.tap('Chat with Ann');
  await cat.sees('Cat here, got the hay');
  expect(cat.reads('Ben, hay is in the hall')).toBe(false);

  await finish(gig);
  const other = await post(ben, 'Return the books', 1300);
  await take(ann, other);
  await finish(other);
  await agree([ann, ben, cat], gig, other);

  // What Ben's phone still holds about the rabbit
  await ben.goHome();
  ben.device.tapNotification(gig.id);
  await ben.answer("Couldn't load this gig");
  expect(notificationsTo(token).some((push) => push.orderId === other.id)).toBe(true);
  await agree([ben]);
});

test('chats on several gigs at once, each switching about: no word lands in another', async () => {
  const [ann, ben] = await regulars('Ann', 'Ben');
  const gigs: Gig[] = [];
  for (const [by, helper, title] of [
    [ann, ben, 'Gig about apples'],
    [ben, ann, 'Gig about bricks'],
    [ann, ben, 'Gig about curtains'],
    [ben, ann, 'Gig about drains'],
  ] as const) {
    const gig = await post(by, title, 2000);
    await take(helper, gig);
    gigs.push(gig);
  }
  const [apples, bricks, curtains, drains] = gigs;
  const say = async (phone: Phone, gig: Gig, words: string) => {
    await chat(phone, words);
    await phone.sees(words);
    gig.said.push(words);
  };
  const enter = async (phone: Phone, gig: Gig) => {
    await open(phone, gig);
    await phone.tap(`Chat with ${nameOf(gig.by === phone ? gig.helper! : gig.by)}`);
  };

  // Each sits in a different chat, then they cross over
  await enter(ann, apples);
  await enter(ben, bricks);
  await say(ann, apples, 'Apples at noon?');
  await say(ben, bricks, 'Bricks by the gate');
  expect(ann.reads('Bricks by the gate')).toBe(false);
  expect(ben.reads('Apples at noon?')).toBe(false);
  await ben.type('Type a message', 'and bring glo');
  await enter(ann, bricks);
  await ann.sees('Bricks by the gate');
  await enter(ben, apples);
  await ben.sees('Apples at noon?');
  expect(ben.reads('and bring glo')).toBe(false);
  await say(ben, apples, 'Noon is fine');
  await say(ann, bricks, 'Found them');
  await enter(ben, bricks);
  await ben.sees('Found them');
  await ben.sees('and bring glo');
  await ben.tap('send');
  bricks.said.push('and bring glo');
  await ben.sees('and bring glo');

  await enter(ann, curtains);
  await enter(ben, curtains);
  await say(ann, curtains, 'Blue curtains');
  await ben.sees('Blue curtains');
  await enter(ann, drains);
  await say(ann, drains, 'Which drain?');
  await say(ben, curtains, 'Blue it is');
  expect(ann.reads('Blue it is')).toBe(false);
  await enter(ben, drains);
  await ben.sees('Which drain?');

  await finish(apples);
  await cancel(curtains);
  await answerCancel(curtains, 'Decline');
  await agree([ann, ben], ...gigs);
  await checkChats(ann);
  await checkChats(ben);
});

test('old notifications tapped newest last, from a chat, a wallet and a closed app', async () => {
  const [ann, ben] = await regulars('Ann', 'Ben');
  const annsToken = (ann.device.pushToken = newToken());
  const bensToken = (ben.device.pushToken = newToken());
  await reopen(ann);
  await reopen(ben);

  const done = await post(ann, 'Already finished', 2100);
  const gone = await post(ben, 'Called off', 2200);
  const going = await post(ann, 'Still going', 2300);
  await take(ben, done);
  await take(ann, gone);
  await take(ben, going);
  await finish(done);
  await cancel(gone);
  await answerCancel(gone, 'Agree to cancel');
  await talk(ann, going, 'Any news?');

  const expectPage = async (phone: Phone, gig: Gig) => {
    await phone.sees(gig.title);
    await until(
      phone,
      () => ({
        title: phone.reads(gig.title),
        badge: phone.reads(PILL(gig.state)),
        actions: phone.buttons().filter((label) => ACTIONS.test(label)).sort(),
      }),
      { title: true, badge: true, actions: pageOf(gig, phone).actions },
    );
  };
  for (const [phone, token] of [[ann, annsToken], [ben, bensToken]] as const) {
    const all = notificationsTo(token).filter((push) => book.some((gig) => gig.id === push.orderId));
    expect(new Set(all.map((push) => push.orderId)).size).toBeGreaterThanOrEqual(2);
    await phone.goHome();
    await phone.tap('Wallet');
    // Oldest news last, and a few twice
    for (const push of [...all].reverse().concat(all.slice(0, 2))) {
      const gig = book.find((g) => g.id === push.orderId)!;
      phone.device.tapNotification(gig.id);
      await expectPage(phone, gig);
      phone.putAway();
    }
    // From inside the chat of another gig
    await open(phone, going);
    await phone.tap(/^Chat with/);
    phone.device.tapNotification(done.id);
    await expectPage(phone, done);
    await phone.goBack();
    // And as what starts the app
    await phone.closeApp();
    phone.device.startedFrom = gone.id;
    await phone.openApp();
    await expectPage(phone, gone);
    phone.device.startedFrom = null;
  }
  await agree([ann, ben], done, gone, going);
});

test('one changes their name and blocks the other for a while; the past stays and work goes on', async () => {
  const [ann, ben] = await regulars('Ann', 'Ben');
  const first = await post(ann, 'Before the quarrel', 2500);
  await take(ben, first);
  await talk(ben, first, 'All good');
  await finish(first);
  const second = await post(ben, 'Still to come', 1900);

  await ben.goHome();
  await ben.tap('Profile');
  await ben.type('Name', 'Benedict');
  await ben.tap('Save changes');
  await ben.answer('Changes saved');
  names.set(ben, 'Benedict');
  await agree([ann, ben], first);

  await open(ann, first);
  await ann.tap('Report or block');
  await ann.answer('Options', 'Block user');
  await ann.answer('Block Benedict?', 'Block');
  await ann.answer('Blocked');
  await agree([ann, ben]);
  await ann.goHome();
  await ann.tap('Profile');
  await ann.sees('Blocked people');
  await ann.sees('Benedict');
  // Neither is shown the other's gigs
  await ann.goHome();
  await ann.pullToRefresh();
  await ann.sees(/^No gigs within/);

  await ann.tap('Profile');
  await ann.tap('Unblock Benedict');
  await ann.answer('Unblock Benedict?', 'Unblock');
  await ann.doesNotSee('Blocked people');
  await take(ann, second);
  await talk(ann, second, 'Friends again');
  await finish(second);
  await agree([ann, ben], first, second);
  await checkChats(ann);
  await checkChats(ben);
});

test('a ring of three, each helping the next, with the app closed between steps', async () => {
  const [ann, ben, cat] = await regulars('Ann', 'Ben', 'Cat');
  const people = [ann, ben, cat];
  for (const week of [1, 2]) {
    const gigs = [
      await post(ann, `Week ${week} for Ann`, 1000 + week),
      await post(ben, `Week ${week} for Ben`, 1099 + week),
      await post(cat, `Week ${week} for Cat`, 9999 - week),
    ];
    await take(ben, gigs[0]);
    await reopen(ann);
    await take(cat, gigs[1]);
    await take(ann, gigs[2]);
    await talk(ann, gigs[2], `Week ${week}, hello Cat`);
    await reopen(cat);
    await agree(people);
    await finish(gigs[0]);
    await reopen(ben);
    if (week === 1) {
      await dropOut(gigs[1]);
      await take(ann, gigs[1]);
      await finish(gigs[1]);
      await finish(gigs[2]);
    } else {
      await cancel(gigs[1]);
      await answerCancel(gigs[1], 'Agree to cancel');
      await markDone(gigs[2]);
      await report(gigs[2]);
    }
    await agree(people, ...gigs);
    weekPasses();
  }
  for (const phone of people) await checkChats(phone);
});
