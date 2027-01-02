/** One gig that passes through several helpers: nothing of an earlier one's clings to the next. */
import fs from 'fs';
import { phoneFor, pushedTo, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  logIn,
  logOut,
  newcomer,
  neighbours,
  openMyGig,
  openNearbyGig,
  postGig,
  signUp,
  somewhere,
} from './support/people';
import { happenedAt } from './support/time';

const newToken = () => `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;

/** What the server has pushed to this phone, oldest first. */
const pushesTo = (token: string): Array<{ body: string; data: { orderId: string } }> =>
  fs
    .readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8')
    .split('\n')
    .slice(0, -1) // The last one may be half written
    .filter((line) => line.startsWith('FLOW push '))
    .map((line) => JSON.parse(line.slice('FLOW push '.length)))
    .filter((push) => push.to === token);

/** Wait for the server to write this line. */
async function logged(phone: Phone, pattern: RegExp) {
  for (let i = 0; i < 400; i++) {
    if (pattern.test(fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8'))) return;
    await phone.rest();
  }
  throw new Error(`The server never wrote ${pattern}`);
}

const money = (phone: Phone) => phone.lines().filter((line) => /^[−+]\$/.test(line));

/** The requester is on the gig's page, or on its chat, and is told. */
async function takes(helper: Phone, requester: Phone, title: string) {
  await openNearbyGig(helper, title);
  await accept(helper);
  expect((await requester.answer('Gig updated')).message).toBe(`${helper.owner} accepted "${title}".`);
}

/** From the gig's page. */
async function dropsOut(helper: Phone, requester: Phone) {
  await helper.tap('Cancel gig');
  await helper.answer('Drop out of this gig?', 'Drop out');
  await helper.answer('You dropped out');
  expect((await requester.answer('Gig updated')).message).toMatch(/dropped out/);
}

/** From the gig's page, say something and hear something back, and return to the page. */
async function talk(helper: Phone, requester: Phone, question: string, reply: string) {
  await requester.tap(`Chat with ${helper.owner}`);
  await helper.tap(`Chat with ${requester.owner}`);
  await chat(requester, question);
  await helper.sees(question);
  await chat(helper, reply);
  await requester.sees(reply);
  await helper.sees(reply);
  await requester.goBack();
  await helper.goBack();
}

async function marksDone(helper: Phone, requester: Phone) {
  await helper.tap('Mark as done');
  await helper.answer('Work finished?', 'Mark as done');
  await helper.sees('Waiting for confirmation');
  await requester.answer('Gig updated');
}

async function confirms(requester: Phone, helper: Phone) {
  await requester.tap("Confirm it's done");
  await requester.answer('Is the work done?', 'Complete');
  await requester.answer('Gig completed');
  await requester.sees('Completed');
  await helper.answer('Gig updated');
  await helper.sees('Completed');
}

async function helpingNothing(phone: Phone) {
  await phone.goHome();
  await phone.tap('My gigs');
  await phone.tap(/^Helping \(/);
  await phone.sees("You're not helping with a gig yet");
  await phone.sees('Helping (0)');
  await phone.tap('Wallet');
  await phone.sees('No payments yet');
}

test('three helpers in turn: each reads only their own talk, and only the last is in the lists and paid', async () => {
  const [ann, ben, cat, dan] = await neighbours('Ann', 'Ben', 'Cat', 'Dan');
  const title = 'Rake the leaves';
  await postGig(ann, title);
  await openMyGig(ann, title);

  const said: string[] = [];
  for (const helper of [ben, cat, dan]) {
    await takes(helper, ann, title);
    await ann.sees(`Chat with ${helper.owner}`);
    await talk(helper, ann, `Hello ${helper.owner}`, `${helper.owner} here`);

    await helper.tap(`Chat with Ann`);
    await helper.sees(`${helper.owner} here`);
    for (const earlier of said) expect(helper.reads(earlier)).toBe(false);
    await helper.goBack();
    said.push(`Hello ${helper.owner}`, `${helper.owner} here`);
    if (helper === dan) break;

    await dropsOut(helper, ann);
    await ann.sees('Open');
    expect(ann.hasButton(/^Chat with/)).toBe(false);
    expect(ann.reads(helper.owner)).toBe(false);
    await helper.until(() => !helper.hasButton(/^Chat with/), 'the page to catch up');
    expect(helper.hasButton('Mark as done')).toBe(false);
  }
  await ann.tap('Chat with Dan');
  for (const line of said) await ann.sees(line);
  await ann.goBack();

  await marksDone(dan, ann);
  await confirms(ann, dan);
  await ann.goHome();
  await ann.tap('My gigs');
  await ann.sees('Dan is your helper');
  expect(ann.reads(/(Ben|Cat) is your helper/)).toBe(false);
  await ann.tap('Wallet');
  await ann.sees(`Paid: ${title}`);
  expect(money(ann)).toEqual(['−$20.00']);
  await dan.goHome();
  await dan.tap('Wallet');
  await dan.sees(`Earned: ${title}`);
  expect(money(dan)).toEqual(['+$17.00']);
  await helpingNothing(ben);
  await helpingNothing(cat);
});

test("an earlier helper's old notification: shut while another helps, open again when free, and they start afresh", async () => {
  const [ann, ben, cat] = await neighbours('Ann', 'Ben', 'Cat');
  const title = 'Water the tomatoes';
  await postGig(ann, title);
  await openMyGig(ann, title);
  const [{ id }] = await ann.myGigs();
  await takes(ben, ann, title);
  await talk(ben, ann, 'Ben, the tap is behind the shed', 'Found it');
  await dropsOut(ben, ann);
  await takes(cat, ann, title);
  await talk(cat, ann, 'Cat, the can is by the door', 'Got the can');

  // Ben has moved on to the wallet when he taps what is still in his notifications
  await ben.goHome();
  await ben.tap('Wallet');
  await ben.sees('No payments yet');
  ben.device.tapNotification(id);
  expect((await ben.answer("Couldn't load this gig")).message).toBe('This gig is no longer available');
  await ben.sees('No payments yet');
  expect(ben.hasButton(/^Chat with|^Accept|^Mark as done/)).toBe(false);

  await dropsOut(cat, ann);
  ben.device.tapNotification(id);
  await ben.sees('Requester');
  await ben.sees('Open');
  expect(ben.hasButton(/^Chat with/)).toBe(false);
  expect(ben.reads('Cat')).toBe(false);
  expect(ben.reads('Accepted')).toBe(false);
  await accept(ben);
  expect((await ann.answer('Gig updated')).message).toBe(`Ben accepted "${title}".`);
  await talk(ben, ann, 'Welcome back', 'Back again');
  await ben.tap('Chat with Ann');
  await ben.sees('Back again');
  for (const earlier of ['Ben, the tap is behind the shed', 'Found it', 'Cat, the can is by the door', 'Got the can']) {
    expect(ben.reads(earlier)).toBe(false);
  }
  await ben.goBack();
  await marksDone(ben, ann);
  await confirms(ann, ben);
  await ben.goHome();
  await ben.tap('My gigs');
  await ben.tap(/^Helping \(/);
  await ben.sees('Helping (1)');
  await ben.tap('Wallet');
  await ben.sees(`Earned: ${title}`);
  expect(money(ben)).toEqual(['+$17.00']);
  await helpingNothing(cat);
});

test("an earlier helper's second phone, left in the chat, can't reach or change the next helper's gig", async () => {
  const location = somewhere();
  const email = emailFor('Ben');
  const ann = await newcomer(phoneFor('Ann'), location);
  const ben = await newcomer(phoneFor('Ben'), location, email);
  const cat = await newcomer(phoneFor('Cat'), location);
  const title = 'Carry the boxes';
  await postGig(ann, title);
  await openMyGig(ann, title);
  await takes(ben, ann, title);

  const tablet = phoneFor('Ben');
  tablet.device.location = { ...location };
  await tablet.openApp();
  await logIn(tablet, email);
  await tablet.sees('Gigs near you');
  await openMyGig(tablet, title, 'Helping');
  await tablet.tap('Chat with Ann');
  await tablet.type('Type a message', 'I am at your door');

  await dropsOut(ben, ann);
  await takes(cat, ann, title);
  await cat.tap('Chat with Ann');
  await ann.tap('Chat with Cat');

  await tablet.tap('send');
  expect((await tablet.answer('Message not sent')).message).toMatch(/only send messages in gigs you are involved in/);
  await tablet.sees('I am at your door');
  await chat(ann, 'Come on up');
  await cat.sees('Come on up');
  expect(cat.reads('I am at your door')).toBe(false);
  expect(ann.reads('I am at your door')).toBe(false);
  expect(tablet.reads('Come on up')).toBe(false);

  // The gig page under that chat still offers what Ben could do before
  await tablet.goBack();
  await tablet.tap('Mark as done');
  await tablet.answer('Work finished?', 'Mark as done');
  // Both at once: why it failed, and that the gig is gone. An iPhone puts the newest
  // on top, Android shows them in the order they came
  const why = async () =>
    expect((await tablet.answer('Could not mark this gig as done')).message).toBe('Only the helper can mark this gig as done');
  const gone = () => tablet.answer('No longer available');
  for (const next of process.env.FLOW_OS === 'android' ? [why, gone] : [gone, why]) await next();
  await tablet.doesNotSee('Requester');

  await ann.goBack();
  await cat.goBack();
  await ann.sees('In progress');
  expect(ann.reads('Is the work done?')).toBe(false);
  expect(ann.device.dialogs).toEqual([]);
  await cat.sees('In progress');
  expect(cat.hasButton('Mark as done')).toBe(true);
});

test('the requester never leaves the chat: each message and the menu are for whoever helps now', async () => {
  const [ann, ben, cat, dan] = await neighbours('Ann', 'Ben', 'Cat', 'Dan');
  const title = 'Fix the fence';
  await postGig(ann, title);
  await openMyGig(ann, title);
  await takes(ben, ann, title);
  await ann.tap('Chat with Ben');

  let previous: Phone | undefined;
  const menuNames = async (name: string) => {
    await ann.tap('Report or block');
    // Earlier helpers wrote here too, but whoever helps now comes first
    if (previous) await ann.answer('Who is this about?', name);
    await ann.answer('Options', 'Block user');
    await ann.answer(`Block ${name}?`, 'Cancel');
  };

  for (const helper of [ben, cat, dan]) {
    if (previous) {
      await previous.goBack();
      await dropsOut(previous, ann);
      await chat(ann, `Anyone there after ${previous.owner}?`);
      expect((await ann.answer('Message not sent')).message).toMatch(/Nobody is helping/);
      // Theirs to send later or to rub out
      await ann.sees(`Anyone there after ${previous.owner}?`);
      await ann.type('Type a message', '');
      await takes(helper, ann, title);
    }
    await helper.tap('Chat with Ann');
    await chat(helper, `${helper.owner} reporting`);
    await ann.sees(`${helper.owner} reporting`);
    await chat(ann, `Thanks ${helper.owner}`);
    await helper.sees(`Thanks ${helper.owner}`);
    expect(helper.lines().filter((line) => /reporting|^Thanks|^Anyone/.test(line)).sort()).toEqual(
      [`${helper.owner} reporting`, `Thanks ${helper.owner}`].sort(),
    );
    await menuNames(helper.owner);
    previous = helper;
  }
  for (const name of ['Ben', 'Cat', 'Dan']) await ann.sees(`${name} reporting`);
  await ann.goBack();
  await ann.sees('Chat with Dan');
  await ann.sees('In progress');
});

test("a problem and its deadlines are the current helper's alone: what an earlier one said decides nothing", async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const benPhone = phoneFor('Ben');
  benPhone.device.pushToken = newToken();
  const ben = await newcomer(benPhone, location);
  const catPhone = phoneFor('Cat');
  catPhone.device.pushToken = newToken();
  const cat = await newcomer(catPhone, location);
  const title = 'Paint the gate';
  await postGig(ann, title);
  await openMyGig(ann, title);
  const [{ id }] = await ann.myGigs();
  await takes(ben, ann, title);
  // Would settle a problem for the helper, were it read
  await talk(ben, ann, 'Both sides please [fake:payout]', 'I did it all [fake:payout]');
  await dropsOut(ben, ann);
  await takes(cat, ann, title);
  await talk(cat, ann, 'The blue paint please', 'Blue it is');
  await marksDone(cat, ann);
  await ann.sees('Is the work done?');
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ann.sees('Problem reported');
  expect((await cat.answer('Gig updated')).message).toMatch(/payment is on hold.*within 24 hours/);
  await cat.sees('Problem reported');

  await logged(ann, new RegExp(`AI_DISPUTE order=${id} decision=needs_human`));
  await ann.leaveAndReturn();
  await cat.leaveAndReturn();
  for (const phone of [ann, cat]) {
    await phone.sees('Problem reported');
    expect(phone.reads('Completed')).toBe(false);
  }
  // Both can be pushed to; news of the problem went to Cat only
  expect(pushedTo(ben.device.pushToken!)).toEqual(['Ben']);
  const about = (token: string) =>
    pushesTo(token).filter((push) => push.data.orderId === id && /reported a problem/.test(push.body));
  expect(about(cat.device.pushToken!)).toHaveLength(1);
  expect(about(ben.device.pushToken!)).toEqual([]);
  ben.device.tapNotification(id);
  await ben.answer('No longer available');
  await ben.doesNotSee('Requester');
  expect(ben.reads('Problem reported')).toBe(false);
  await helpingNothing(ben);

  await confirms(ann, cat);
  await cat.goHome();
  await cat.tap('Wallet');
  await cat.sees(`Earned: ${title}`);
  expect(money(cat)).toEqual(['+$17.00']);
});

/** A tester account: free gigs, which can be cancelled and opened again. */
async function tester(name: string, number: number, location: { latitude: number; longitude: number }) {
  const phone = phoneFor(name);
  phone.device.location = { ...location };
  await phone.openApp();
  await signUp(phone, `team+tester${number}@pin-gig.com`);
  await phone.sees('Gigs near you');
  return phone;
}

async function postFree(phone: Phone, title: string) {
  await phone.tap('Nearby');
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', title);
  await phone.type('Reward in dollars', '20');
  await phone.tap('Post gig');
  await phone.answer('Gig posted');
}

async function reopen(requester: Phone, title: string) {
  await requester.tap('Edit and reopen');
  await requester.type('What do you need done?', title);
  await requester.tap('Save changes');
  await requester.savedChanges();
  await requester.sees('Open');
}

test('declined, given up, reworded and reopened: the next helper starts with no cancellation left over', async () => {
  const spot = somewhere();
  const vic = await tester('Vic', 811, spot);
  const ben = await tester('Ben', 812, spot);
  const cat = await tester('Cat', 813, spot);
  await postFree(vic, 'Move a sofa');
  await openMyGig(vic, 'Move a sofa');
  await takes(ben, vic, 'Move a sofa');
  await talk(ben, vic, 'Third floor, Ben', 'No lift?');

  await vic.tap('Cancel gig');
  await vic.answer('Cancel this gig?', 'Cancel gig');
  await vic.answer('Cancellation requested');
  await ben.answer('Gig updated');
  await ben.tap('Decline');
  await ben.answer('Decline cancellation?', 'Decline');
  await vic.answer('Gig updated');
  await vic.sees('Cancellation declined');
  await ben.sees('Cancellation declined');
  await ben.tap('Cancel gig');
  await ben.answer('Cancel this gig?', 'Cancel gig');
  await ben.answer('Gig cancelled');
  await vic.answer('Gig updated');
  await vic.sees('Cancelled');

  await reopen(vic, 'Move two sofas');
  expect(vic.reads('Cancellation declined')).toBe(false);
  expect(vic.hasButton(/^Chat with/)).toBe(false);
  await takes(cat, vic, 'Move two sofas');
  for (const phone of [vic, cat]) {
    await phone.sees('In progress');
    expect(phone.reads(/^Cancellation|^Problem|^Is the work|^Waiting for/)).toBe(false);
  }
  expect(vic.hasButton('Cancel gig')).toBe(true);
  expect(cat.hasButton('Mark as done')).toBe(true);
  await talk(cat, vic, 'Third floor, Cat', 'Coming up');
  await cat.tap('Chat with Vic');
  await cat.sees('Coming up');
  expect(cat.reads(/Third floor, Ben|No lift/)).toBe(false);
  await cat.goBack();

  // Ben's page still says how it ended for him, until he looks again
  await ben.sees('Cancelled');
  await ben.leaveAndReturn();
  await ben.answer('No longer available');
  await ben.goHome();
  await ben.tap('My gigs');
  await ben.tap(/^Helping \(/);
  await ben.sees('Helping (0)');

  await marksDone(cat, vic);
  await confirms(vic, cat);
  await vic.goHome();
  await vic.tap('My gigs');
  await vic.sees('Cat is your helper');
  expect(vic.reads('Ben is your helper')).toBe(false);
});

test("the 48 hours end the first helper's gig while they are typing; reopened, it takes nothing more from them", async () => {
  const spot = somewhere();
  const wim = await tester('Wim', 814, spot);
  const ben = await tester('Ben', 815, spot);
  const dan = await tester('Dan', 816, spot);
  await postFree(wim, 'Sweep the yard');
  await openMyGig(wim, 'Sweep the yard');
  const [{ id }] = (await wim.myGigs()).filter((gig) => gig.title === 'Sweep the yard' && gig.status === 'PENDING');
  await takes(ben, wim, 'Sweep the yard');
  await ben.tap('Chat with Wim');
  await ben.type('Type a message', 'Shall I still come?');

  await wim.tap('Cancel gig');
  await wim.answer('Cancel this gig?', 'Cancel gig');
  await wim.answer('Cancellation requested');
  // Ben's gig page is under the chat, and says so there
  await ben.answer('Gig updated');
  happenedAt(id, 'cancelRequestedAt', new Date(Date.now() - 49 * 3_600_000));
  expect((await wim.answer('Gig updated')).message).toMatch(/cancelled/);
  await ben.answer('Gig updated');
  await reopen(wim, 'Sweep both yards');
  await takes(dan, wim, 'Sweep both yards');
  await dan.tap('Chat with Wim');
  await wim.tap('Chat with Dan');

  // His chat closed when the gig ended, so what he typed can't be sent any more
  await ben.sees('This gig was cancelled, so nobody can write here anymore.');
  expect(ben.hasButton('send')).toBe(false);
  await chat(wim, 'Broom is outside');
  await dan.sees('Broom is outside');
  expect(dan.reads('Shall I still come?')).toBe(false);
  expect(wim.reads('Shall I still come?')).toBe(false);
  expect(ben.reads('Broom is outside')).toBe(false);
});

test('a half-written message is not handed to the next person who takes the gig on the same phone', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const catEmail = emailFor('Cat');
  await (await newcomer(phoneFor('Cat'), location, catEmail)).closeApp();
  const phone = await newcomer(phoneFor('Ben'), location);
  const title = 'Feed the cat';
  await postGig(ann, title);
  await openMyGig(ann, title);
  await takes(phone, ann, title);
  await phone.tap('Chat with Ann');
  await phone.type('Type a message', 'My number is 555 0100, call me');
  await phone.goBack();
  await dropsOut(phone, ann);
  await phone.goHome();
  await logOut(phone);

  await logIn(phone, catEmail);
  await phone.sees('Gigs near you');
  await openNearbyGig(phone, title);
  await accept(phone);
  expect((await ann.answer('Gig updated')).message).toBe(`Cat accepted "${title}".`);
  await phone.tap('Chat with Ann');
  await ann.tap('Chat with Cat');
  await chat(ann, 'The food is in the hall');
  await phone.sees('The food is in the hall');
  expect(phone.reads(/555 0100/)).toBe(false);
});

// The gig page offers "Report or block" for whoever helps now, and nothing else does for an earlier one
test('a helper who was nasty can still be blocked after someone else has already taken the gig', async () => {
  const [ann, ben, cat] = await neighbours('Ann', 'Ben', 'Cat');
  const title = 'Assemble a bed';
  await postGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await ben.tap('Chat with Ann');
  await chat(ben, 'Do it yourself, loser');
  await ben.sees('Do it yourself, loser');
  await ben.goBack();
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  await openNearbyGig(cat, title);
  await accept(cat);

  // Ann comes to it an hour later, reads the insult and wants Ben gone
  await openMyGig(ann, title);
  await ann.tap('Chat with Cat');
  await ann.sees('Do it yourself, loser');
  const offered: string[] = [];
  for (const where of ['the chat', 'the gig page']) {
    for (const name of ['Ben', 'Cat']) {
      await ann.tap('Report or block');
      await ann.answer('Who is this about?', name);
      await ann.answer('Options', 'Block user');
      const asked = ann.lines().find((line) => /^Block .+\?$/.test(line))!;
      offered.push(`${where}: ${asked}`);
      await ann.answer(asked, 'Cancel');
    }
    if (where === 'the chat') await ann.goBack();
  }
  expect(offered).toEqual([
    'the chat: Block Ben?',
    'the chat: Block Cat?',
    'the gig page: Block Ben?',
    'the gig page: Block Cat?',
  ]);
});
