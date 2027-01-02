/**
 * One person, several conversations: each message, half-written reply and
 * notification belongs to its own chat, on this phone and the other one.
 */
import fs from 'fs';
import { Network, phoneFor, pushedTo, type Phone } from './support';
import { chat, emailFor, logIn, logOut, newcomer, openMyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const newToken = () => `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;

type Push = { to: string; body: string; data: { type: string; orderId: string } };

/** Every chat message the server has announced to this phone. */
const newsTo = (phone: Phone): Push[] =>
  fs
    .readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8')
    .split('\n')
    .slice(0, -1) // The last one may be half written
    .filter((line) => line.startsWith('FLOW push '))
    .map((line) => JSON.parse(line.slice('FLOW push '.length)) as Push)
    .filter((push) => push.to === phone.device.pushToken && push.data.type === 'CHAT_MESSAGE');

const newsAbout = (phone: Phone) => newsTo(phone).map((push) => push.data.orderId);

async function until(done: () => boolean) {
  for (const end = Date.now() + 20_000; !done() && Date.now() < end; ) await sleep(100);
}

/** The server has announced this many messages to the phone (and, so far, no more). */
async function announced(phone: Phone, count: number) {
  await until(() => newsTo(phone).length >= count);
  expect(newsTo(phone)).toHaveLength(count);
}

async function addressed(phone: Phone, name = phone.owner) {
  await until(() => pushedTo(phone.device.pushToken!).includes(name));
  expect(pushedTo(phone.device.pushToken!)).toEqual([name]);
}

/** A signed-up person whose phone gets notifications. */
async function person(name: string, location: ReturnType<typeof somewhere>, network?: Network, email = emailFor(name)) {
  const phone = phoneFor(name, network);
  phone.device.pushToken = newToken();
  await newcomer(phone, location, email);
  await addressed(phone);
  return phone;
}

async function takenGig(requester: Phone, helper: Phone, title: string) {
  const id = await paidGig(requester, title);
  await helper.call('post', `/orders/${id}/accept`);
  return id;
}

/** Ann with three gigs, each taken by someone else. */
async function threeHelpers(network?: Network) {
  const location = somewhere();
  const ann = await person('Ann', location, network);
  const ben = await person('Ben', location);
  const cat = await person('Cat', location);
  const dan = await person('Dan', location);
  for (const helper of [ben, cat, dan]) await setUpPayouts(helper);
  const lawn = await takenGig(ann, ben, 'Mow the lawn');
  const boxes = await takenGig(ann, cat, 'Move boxes');
  const bike = await takenGig(ann, dan, 'Fix the bike');
  return { location, ann, ben, cat, dan, lawn, boxes, bike };
}

/** From a tab: into the chat of one of their gigs. */
async function openChat(phone: Phone, title: string, other: Phone, tab: 'Posted' | 'Helping' = 'Posted') {
  await phone.goHome();
  await openMyGig(phone, title, tab);
  await phone.tap(`Chat with ${other.owner}`);
  // The chat stays empty until the phone has laid it out, which rest() does
  for (let i = 0; i < 200 && !field(phone); i++) await phone.rest();
}

/** Tap a notification, and go on into that chat. */
async function newsToChat(phone: Phone, orderId: string, title: string, other: Phone) {
  phone.device.tapNotification(orderId);
  await phone.sees(title);
  await phone.tap(`Chat with ${other.owner}`);
}

/** The chat's field. */
const field = (phone: Phone) => phone.elements().find((n) => n.props.placeholder === 'Type a message');
const typed = (phone: Phone): string => field(phone)!.props.value;

/** Which of these are on screen, oldest first. */
const shown = (phone: Phone, ...said: string[]) => phone.lines().filter((line) => said.includes(line)).reverse();

const shows = (phone: Phone, orderId: string) => phone.device.showsNotification({ type: 'CHAT_MESSAGE', orderId });

test('three helpers write at once: each notification leads to its own chat, and only the open chat is quiet', async () => {
  const { ann, ben, cat, dan, lawn, boxes, bike } = await threeHelpers();
  await openChat(ben, 'Mow the lawn', ann, 'Helping');
  await openChat(cat, 'Move boxes', ann, 'Helping');
  await openChat(dan, 'Fix the bike', ann, 'Helping');
  const said = ['Lawn: here', 'Boxes: which floor?', 'Bike: flat tyre', 'Lawn: done soon', 'Gate is open', 'Second floor'];

  // Ann is on the wallet when they all write
  await ann.tap('Wallet');
  await Promise.all([chat(ben, said[0]), chat(cat, said[1]), chat(dan, said[2])]);
  await announced(ann, 3);
  expect(newsAbout(ann).sort()).toEqual([lawn, boxes, bike].sort());
  for (const id of [lawn, boxes, bike]) expect(await shows(ann, id)).toBe(true);

  await newsToChat(ann, lawn, 'Mow the lawn', ben);
  await ann.sees(said[0]);
  expect(shown(ann, ...said)).toEqual([said[0]]);
  expect([await shows(ann, lawn), await shows(ann, boxes), await shows(ann, bike)]).toEqual([false, true, true]);
  await ann.type('Type a message', 'half about the lawn');

  // Another chat's news, tapped with the reply half typed
  await chat(cat, 'Still there?');
  await newsToChat(ann, boxes, 'Move boxes', cat);
  await ann.sees('Still there?');
  expect(typed(ann)).toBe('');
  expect(shown(ann, ...said, 'Still there?')).toEqual([said[1], 'Still there?']);
  expect([await shows(ann, lawn), await shows(ann, boxes)]).toEqual([true, false]);
  await chat(ann, said[5]);
  await cat.sees(said[5]);
  expect(ben.reads(said[5])).toBe(false);

  // Ben writes while Ann is in the boxes chat: it stays out of it
  await chat(ben, said[3]);
  await announced(ann, 5);
  expect(shown(ann, ...said)).toEqual([said[1], said[5]]);

  await newsToChat(ann, lawn, 'Mow the lawn', ben);
  await ann.sees(said[3]);
  expect(typed(ann)).toBe('half about the lawn');
  expect(shown(ann, ...said)).toEqual([said[0], said[3]]);
  await ann.tap('send');
  await ben.sees('half about the lawn');

  // Back from the chat is the gig, back again the tabs, and every chat is loud
  await ann.goBack();
  await ann.sees('Mow the lawn');
  for (const id of [lawn, boxes, bike]) expect(await shows(ann, id)).toBe(true);
  await ann.goBack();
  expect(ann.canGoBack()).toBe(false);
  await openChat(ann, 'Fix the bike', dan);
  await ann.sees(said[2]);
  expect(typed(ann)).toBe('');

  // One push for each message, and none for your own
  await announced(ann, 5);
  await announced(cat, 1);
  await announced(ben, 1);
  await announced(dan, 0);
});

test('written to while on a tab, away, offline and closed: a push per message, and each chat has all of its own', async () => {
  const network = await Network.start();
  try {
    const { ann, ben, cat, lawn, boxes } = await threeHelpers(network);
    await openChat(ben, 'Mow the lawn', ann, 'Helping');
    await openChat(cat, 'Move boxes', ann, 'Helping');

    await ann.tap('Profile');
    await chat(ben, 'lawn 1');
    await ann.goTo('background');
    await chat(cat, 'boxes 1');
    network.cut();
    await chat(ben, 'lawn 2');
    await ann.closeApp();
    await chat(cat, 'boxes 2');
    await ben.sees('lawn 2');
    await cat.sees('boxes 2');
    await announced(ann, 4);
    expect(newsAbout(ann).filter((id) => id === lawn)).toHaveLength(2);
    expect(newsAbout(ann).filter((id) => id === boxes)).toHaveLength(2);

    // The tap on a notification starts the app
    network.restore();
    ann.device.startedFrom = boxes;
    await ann.openApp();
    await ann.sees('Move boxes');
    await ann.tap('Chat with Cat');
    await ann.sees('boxes 2');
    expect(shown(ann, 'lawn 1', 'lawn 2', 'boxes 1', 'boxes 2')).toEqual(['boxes 1', 'boxes 2']);
    ann.device.startedFrom = null;

    await openChat(ann, 'Mow the lawn', ben);
    await ann.sees('lawn 2');
    expect(shown(ann, 'lawn 1', 'lawn 2', 'boxes 1', 'boxes 2')).toEqual(['lawn 1', 'lawn 2']);

    // In the chat when the app goes away, and written to before it is back
    await ann.goTo('background');
    network.cut();
    await chat(ben, 'lawn 3');
    await chat(cat, 'boxes 3');
    await announced(ann, 6);
    network.restore();
    await ann.goTo('active');
    await ann.sees('lawn 3');
    expect(ann.reads('boxes 3')).toBe(false);
    await announced(ann, 6);
  } finally {
    network.stop();
  }
});

test('the answer to a message is lost, another is refused by no signal and sent again: one message and one push each', async () => {
  const network = await Network.start();
  try {
    const { ann, ben, cat, lawn } = await threeHelpers(network);
    await openChat(ben, 'Mow the lawn', ann, 'Helping');
    await openChat(ann, 'Mow the lawn', ben);
    await chat(ann, 'hello');
    await ben.sees('hello');

    // It reaches Ben, but the line breaks before Ann hears so
    network.delayMs = 700;
    await chat(ann, 'The key is under the pot');
    await ben.sees('The key is under the pot');
    network.cut();
    network.delayMs = 0;
    network.restore();
    await ann.sees('The key is under the pot');
    // Back for good, before the next trouble
    await chat(ben, 'thanks');
    await ann.sees('thanks');

    // No signal at all: told, kept in this chat's field, sent once it is back
    network.cut();
    await chat(ann, 'Bring gloves');
    await ann.answer('Message not sent');
    expect(typed(ann)).toBe('Bring gloves');
    network.restore();
    await openChat(ann, 'Move boxes', cat);
    expect(typed(ann)).toBe('');
    await openChat(ann, 'Mow the lawn', ben);
    expect(typed(ann)).toBe('Bring gloves');
    await ann.tap('send');
    await ben.sees('Bring gloves');
    await chat(ann, 'last one');
    await ben.sees('last one');

    const said = ['hello', 'The key is under the pot', 'Bring gloves', 'last one'];
    for (const phone of [ann, ben]) {
      await phone.sees('last one');
      expect(shown(phone, ...said)).toEqual(said);
    }
    await announced(ben, 4);
    expect(newsAbout(ben)).toEqual([lawn, lawn, lawn, lawn]);
    await announced(cat, 0);
  } finally {
    network.stop();
  }
});

// The alert pops up over whatever is open by then. By then that may be another gig
test('a message refused after moving on to another chat: the alert says which chat it was', async () => {
  const network = await Network.start();
  try {
    const { ann, ben, boxes, lawn } = await threeHelpers(network);
    await openChat(ann, 'Mow the lawn', ben);
    // A slow line: Ann taps news about the boxes before the answer is back
    network.delayMs = 1500;
    await chat(ann, 'and bring cocaine');
    ann.device.tapNotification(boxes);
    await ann.sees('Message not sent');
    await ann.sees('Move boxes');
    const { message } = await ann.answer('Message not sent');
    network.delayMs = 0;

    // The words wait in their own chat
    await openChat(ann, 'Mow the lawn', ben);
    expect(typed(ann)).toBe('and bring cocaine');
    expect(newsAbout(ben)).not.toContain(lawn);
    // With three chats, "Message not sent" alone doesn't say to whom
    expect(message).toMatch(/Ben|Mow the lawn/);
  } finally {
    network.stop();
  }
});

test('one account on two phones: both read along, pushes go to one, and come back after it logs out', async () => {
  const location = somewhere();
  const email = emailFor('Ann');
  const ann = await person('Ann', location, undefined, email);
  const ben = await person('Ben', location);
  const cat = await person('Cat', location);
  for (const helper of [ben, cat]) await setUpPayouts(helper);
  const lawn = await takenGig(ann, ben, 'Mow the lawn');
  await takenGig(ann, cat, 'Move boxes');

  const tablet = phoneFor('Ann');
  tablet.device.pushToken = newToken();
  tablet.device.location = { ...location };
  await tablet.openApp();
  await logIn(tablet, email);
  await tablet.sees('Gigs near you');
  await addressed(tablet, 'Ann');

  await openChat(ben, 'Mow the lawn', ann, 'Helping');
  await openChat(cat, 'Move boxes', ann, 'Helping');
  await openChat(ann, 'Mow the lawn', ben);
  await openChat(tablet, 'Move boxes', cat);
  await chat(ben, 'lawn news');
  await chat(cat, 'boxes news');
  await ann.sees('lawn news');
  await tablet.sees('boxes news');
  expect(ann.reads('boxes news')).toBe(false);
  expect(tablet.reads('lawn news')).toBe(false);
  await announced(tablet, 2);
  await announced(ann, 0);

  // Written on one phone, there on the other
  await chat(ann, 'from the phone');
  await openChat(tablet, 'Mow the lawn', ben);
  await tablet.sees('from the phone');
  await chat(tablet, 'from the tablet');
  await ann.sees('from the tablet');
  await ben.sees('from the tablet');
  await announced(ben, 2);

  await tablet.goHome();
  await logOut(tablet);
  await ann.leaveAndReturn();
  await addressed(ann, 'Ann');
  await chat(ben, 'still there?');
  await ann.sees('still there?');
  await announced(ann, 1);
  expect(newsAbout(ann)).toEqual([lawn]);
  await announced(tablet, 2);
});

test('logged out, no chat is announced; the next person on the phone hears only their own', async () => {
  const { location, ann, ben, cat, boxes } = await threeHelpers();
  await openChat(ben, 'Mow the lawn', ann, 'Helping');
  await openChat(cat, 'Move boxes', ann, 'Helping');
  await openChat(ann, 'Mow the lawn', ben);
  await ann.type('Type a message', 'private half reply');
  await ann.goHome();
  await logOut(ann);
  await until(() => pushedTo(ann.device.pushToken!).length === 0);

  await chat(ben, 'lawn after logout');
  await chat(cat, 'boxes after logout');
  await ben.sees('lawn after logout');
  await cat.sees('boxes after logout');
  await announced(ann, 0);

  // Eve takes the phone and taps a notification left from Ann
  const eveEmail = emailFor('Eve');
  await newcomer(phoneFor('Eve'), location, eveEmail);
  await logIn(ann, eveEmail);
  await ann.sees('Gigs near you');
  await addressed(ann, 'Eve');
  ann.device.tapNotification(boxes);
  // Whatever the tap leads to, it has arrived
  await ann.sees(/^(Open in Maps|Couldn't load this gig|No longer available)$/);
  expect(ann.reads('boxes after logout')).toBe(false);
  expect(ann.hasButton(/^Chat with/)).toBe(false);
  await chat(ben, 'still not for Eve');
  await ben.sees('still not for Eve');
  await announced(ann, 0);
});

test('the same two people, a gig each way: two separate chats, and a block from one closes both', async () => {
  const location = somewhere();
  const ann = await person('Ann', location);
  const ben = await person('Ben', location);
  const cat = await person('Cat', location);
  for (const each of [ann, ben, cat]) await setUpPayouts(each);
  const dog = await takenGig(ann, ben, 'Walk the dog');
  const shelf = await takenGig(ben, ann, 'Put up a shelf');
  const car = await takenGig(ann, cat, 'Wash the car');

  await openChat(ann, 'Walk the dog', ben);
  await openChat(ben, 'Walk the dog', ann, 'Helping');
  await chat(ann, 'The lead is in the hall');
  await ben.sees('The lead is in the hall');
  await ann.type('Type a message', 'dog draft');
  await newsToChat(ben, shelf, 'Put up a shelf', ann);
  expect(ben.reads('The lead is in the hall')).toBe(false);
  await chat(ben, 'Which wall?');
  await announced(ann, 1);
  expect(newsAbout(ann)).toEqual([shelf]);
  expect(ann.reads('Which wall?')).toBe(false);
  await newsToChat(ann, shelf, 'Put up a shelf', ben);
  await ann.sees('Which wall?');
  expect(typed(ann)).toBe('');
  await ann.type('Type a message', 'shelf draft');

  // Ann blocks Ben from the shelf chat
  await ann.tap('Report or block');
  await ann.answer('Options', 'Block user');
  await ann.answer('Block Ben?', 'Block');
  await ann.answer('Blocked');
  await ann.sees('Put up a shelf');

  for (const title of ['Walk the dog', 'Put up a shelf']) {
    await openChat(ben, title, ann, title === 'Walk the dog' ? 'Helping' : 'Posted');
    await ben.sees('No message can be sent in this chat.');
  }
  // Words typed before are still there
  await openChat(ann, 'Walk the dog', ben);
  expect(typed(ann)).toBe('dog draft');
  await ann.tap('send');
  await ann.answer('Message not sent');
  expect(typed(ann)).toBe('dog draft');
  expect(ben.reads('dog draft')).toBe(false);
  await announced(ben, 1);
  await announced(ann, 1);
  expect(newsAbout(ben)).toEqual([dog]);

  // Cat's chat is as it was
  await openChat(cat, 'Wash the car', ann, 'Helping');
  await openChat(ann, 'Wash the car', cat);
  expect(typed(ann)).toBe('');
  await chat(cat, 'Where is the hose?');
  await ann.sees('Where is the hose?');
  await chat(ann, 'By the tap');
  await cat.sees('By the tap');
  await announced(cat, 1);
  expect(newsAbout(cat)).toEqual([car]);
});

test('one gig confirmed, one cancelled, one helper gone: old notifications and the other chats stay right', async () => {
  const { ann, ben, cat, dan, lawn, boxes, bike } = await threeHelpers();
  await openChat(ben, 'Mow the lawn', ann, 'Helping');
  await openChat(cat, 'Move boxes', ann, 'Helping');
  await openChat(dan, 'Fix the bike', ann, 'Helping');
  await chat(ben, 'lawn talk');
  await chat(cat, 'boxes talk');
  await chat(dan, 'bike talk');
  await announced(ann, 3);

  // The lawn is done, the boxes are called off with Cat's agreement, Dan drops out
  await ben.call('post', `/orders/${lawn}/mark-done`);
  await ann.call('post', `/orders/${lawn}/complete`);
  await ann.call('post', `/orders/${boxes}/cancel`);
  await cat.answer('Gig updated');
  await cat.goBack();
  await cat.tap('Agree to cancel');
  await cat.answer('Agree to cancel?', 'Agree');
  await cat.sees('Cancelled');
  expect(cat.hasButton(/^Chat with/)).toBe(false);
  await dan.call('post', `/orders/${bike}/cancel`);

  // Dan still has the chat open
  await chat(dan, 'sorry about the bike');
  await dan.answer('Message not sent');

  ann.device.tapNotification(boxes);
  await ann.sees('Move boxes');
  await ann.sees('Open in Maps');
  expect(ann.hasButton(/^Chat with/)).toBe(false);
  ann.device.tapNotification(bike);
  await ann.sees('Fix the bike');
  await ann.sees('Open in Maps');
  expect(ann.hasButton(/^Chat with/)).toBe(false);

  // The finished gig can still be talked about, and it is announced
  await newsToChat(ann, lawn, 'Mow the lawn', ben);
  await ann.sees('lawn talk');
  expect(shown(ann, 'lawn talk', 'boxes talk', 'bike talk')).toEqual(['lawn talk']);
  await chat(ann, 'You left the rake');
  await ben.sees('You left the rake');
  await announced(ben, 1);
  expect(newsAbout(ben)).toEqual([lawn]);
  await announced(cat, 0);
  await announced(dan, 0);
  await announced(ann, 3);
});
