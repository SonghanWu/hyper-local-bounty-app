/**
 * Every notification the server sends, tapped wherever the person happens to
 * be: the right gig as it is now, nothing half-written lost, nobody else's
 * things, and Back leading somewhere sensible. What is tapped is what the server
 * really sent, read from its log.
 */
import fs from 'fs';
import { database, Network, phoneFor, stripeEvent, type Phone } from './support';
import type { Tapped } from './support/device';
import { chat, emailFor, fillInGig, logIn, logOut, neighbours, newcomer, openMyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const jwt = require('../../backend/node_modules/jsonwebtoken');

const NONSENSE = /undefined|NaN|Invalid Date|\bnull\b|\[object/;
const TITLE_FIELD = 'What do you need done?';

interface Push {
  to: string;
  title: string;
  body: string;
  data: { type: string; orderId?: string };
}

const pushesTo = (token: string): Push[] =>
  fs
    .readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8')
    .split('\n')
    .slice(0, -1) // The last one may be half written
    .filter((line) => line.startsWith('FLOW push '))
    .map((line) => JSON.parse(line.slice('FLOW push '.length)) as Push)
    .filter((push) => push.to === token);

async function until(phone: Phone, done: () => boolean, tries = 120) {
  for (let i = 0; i < tries && !done(); i++) await phone.rest();
}

/** The notification with these words, once the server has sent it. */
async function pushed(phone: Phone, words: RegExp): Promise<Push> {
  const find = () => pushesTo(phone.device.pushToken!).find((push) => words.test(push.body));
  await until(phone, () => !!find());
  const push = find();
  if (!push) throw new Error(`${phone.owner} got no push like ${words}: ${pushesTo(phone.device.pushToken!).map((p) => p.body)}`);
  return push;
}

afterEach(() => fs.rmSync(process.env.FLOW_MONTH_FILE!, { force: true }));

const unique = (words: string) => `${words} ${Math.random().toString(36).slice(2, 7)}`;

/** Signed up, with notifications the server can send here. */
async function person(name: string, spot = somewhere(), network?: Network, email = emailFor(name)) {
  const phone = phoneFor(name, network);
  phone.device.pushToken = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
  await newcomer(phone, spot, email);
  const known = 'SELECT 1 FROM users WHERE "expoPushToken" = $1';
  await until(phone, () => database(known, [phone.device.pushToken]).length > 0, 40);
  return phone;
}

/** Ann posts, Bo helps. */
async function pair(network?: Network) {
  const spot = somewhere();
  const ann = await person('Ann', spot, network);
  const bo = await person('Bo', spot);
  return { ann, bo, spot };
}

const row = (id: string) => database('SELECT * FROM orders WHERE id = $1', [id])[0];
const statusWord = (id: string) => {
  const { status, paymentStatus } = row(id);
  if (status === 'PENDING') return paymentStatus === 'REQUIRES_PAYMENT' ? 'Payment needed' : 'Open';
  return { ACCEPTED: 'In progress', COMPLETED: 'Completed', CANCELLED: 'Cancelled' }[status as string]!;
};

async function taken(title: string, network?: Network) {
  const { ann, bo, spot } = await pair(network);
  await setUpPayouts(bo);
  const id = await paidGig(ann, title);
  await bo.call('post', `/orders/${id}/accept`);
  return { ann, bo, id, spot };
}

/** A chat message sent from a socket of the sender's own, without opening their screens. */
async function says(phone: Phone, orderId: string, message: string) {
  const { io } = require('socket.io-client');
  const socket = io(`${process.env.FLOW_URL}/chat`, {
    auth: { token: phone.device.keychain.get('token') },
    transports: ['websocket'],
    forceNew: true,
  });
  await new Promise((resolve) => socket.on('connect', resolve));
  const answer: any = await socket.timeout(5000).emitWithAck('send_message', { orderId, message });
  socket.disconnect();
  expect(answer.error).toBeUndefined();
}

/** The notification starts the app. */
async function tapClosed(phone: Phone, orderId?: Tapped) {
  await phone.closeApp();
  phone.device.startedFrom = orderId ?? null;
  await phone.openApp();
  phone.device.startedFrom = null;
}

/** The app is behind another one when the notification is tapped. */
async function tapAway(phone: Phone, orderId: string) {
  await phone.goTo('background');
  phone.device.tapNotification(orderId);
  await phone.goTo('active');
}

const settle = async (phone: Phone, times = 8) => {
  for (let i = 0; i < times; i++) await phone.rest();
};

/** The gig page for this gig, saying what the server says now. */
async function showsGig(phone: Phone, id: string) {
  const { title } = row(id);
  const right = () => phone.reads(title) && phone.reads('Requester') && phone.reads(statusWord(id));
  await until(phone, () => {
    // News that arrives while looking is read and put away
    if (phone.reads('Gig updated')) phone.putAway();
    return right();
  });
  expect({ title: phone.reads(title), page: phone.reads('Requester'), state: phone.reads(statusWord(id)), lines: right() ? [] : phone.lines() }).toEqual({
    title: true,
    page: true,
    state: true,
    lines: [],
  });
  expect(phone.lines().filter((line) => NONSENSE.test(line))).toEqual([]);
}

/** One Back, and they are on the tabs. */
async function backToTabs(phone: Phone) {
  phone.putAway();
  await phone.goBack();
  await until(phone, () => phone.hasButton('My gigs'));
  expect(phone.hasButton('My gigs')).toBe(true);
  expect(phone.reads('Requester')).toBe(false);
}

// ── Every kind of notification ──────────────────────────────────────

interface Told {
  phone: Phone;
  push: Push;
  id: string;
  /** What the page must offer, or must no longer offer. */
  has?: Array<string | RegExp>;
  lacks?: Array<string | RegExp>;
}

async function stripePayment(id: string) {
  return row(id).paymentIntentId as string;
}

const KINDS: Array<[string, string, () => Promise<Told>]> = [
  [
    'your gig was taken',
    'ORDER_UPDATE',
    async () => {
      const { ann, id } = await taken(unique('Taken'));
      return { phone: ann, id, push: await pushed(ann, /Bo accepted/), has: ['Chat with Bo'], lacks: [/^Accept for/] };
    },
  ],
  [
    'your helper dropped out',
    'ORDER_UPDATE',
    async () => {
      const { ann, bo, id } = await taken(unique('Dropped'));
      await bo.call('post', `/orders/${id}/cancel`);
      return { phone: ann, id, push: await pushed(ann, /dropped out/), has: ['Edit gig'], lacks: ['Chat with Bo'] };
    },
  ],
  [
    'the work is done, confirm it',
    'ORDER_UPDATE',
    async () => {
      const { ann, bo, id } = await taken(unique('Done'));
      await bo.call('post', `/orders/${id}/mark-done`);
      return { phone: ann, id, push: await pushed(ann, /finished/), has: ["Confirm it's done", 'Report a problem'] };
    },
  ],
  [
    'you were paid',
    'ORDER_UPDATE',
    async () => {
      const { ann, bo, id } = await taken(unique('Paid'));
      await bo.call('post', `/orders/${id}/mark-done`);
      await ann.call('post', `/orders/${id}/complete`);
      return { phone: bo, id, push: await pushed(bo, /you were paid/), lacks: ['Mark as done', 'Cancel gig'] };
    },
  ],
  [
    'a problem was reported',
    'ORDER_UPDATE',
    async () => {
      const { ann, bo, id } = await taken(unique('Problem'));
      await bo.call('post', `/orders/${id}/mark-done`);
      await ann.call('post', `/orders/${id}/dispute`);
      return { phone: bo, id, push: await pushed(bo, /reported a problem/), lacks: ['Mark as done'] };
    },
  ],
  [
    'the requester wants to cancel',
    'ORDER_UPDATE',
    async () => {
      const { ann, bo, id } = await taken(unique('Cancel asked'));
      await ann.call('post', `/orders/${id}/cancel`);
      return { phone: bo, id, push: await pushed(bo, /wants to cancel/), has: ['Agree to cancel', 'Decline'] };
    },
  ],
  [
    'your helper declined to cancel',
    'ORDER_UPDATE',
    async () => {
      const { ann, bo, id } = await taken(unique('Declined'));
      await ann.call('post', `/orders/${id}/cancel`);
      await bo.call('post', `/orders/${id}/cancel-request/decline`);
      return { phone: ann, id, push: await pushed(ann, /declined to cancel/), lacks: ['Cancel gig'] };
    },
  ],
  [
    'the cancellation went through',
    'ORDER_UPDATE',
    async () => {
      const { ann, bo, id } = await taken(unique('Called off'));
      await ann.call('post', `/orders/${id}/cancel`);
      await bo.call('post', `/orders/${id}/cancel-request/approve`);
      return { phone: ann, id, push: await pushed(ann, /has been cancelled/), lacks: ['Chat with Bo', 'Cancel gig'] };
    },
  ],
  [
    'payment on hold',
    'ORDER_UPDATE',
    async () => {
      const { bo, id } = await taken(unique('Held'));
      await stripeEvent('charge.dispute.created', { id: `dp_${id}`, payment_intent: await stripePayment(id) });
      return { phone: bo, id, push: await pushed(bo, /on hold/), has: ['Payment on hold'] };
    },
  ],
  [
    'your refund did not reach your card',
    'ORDER_UPDATE',
    async () => {
      const { ann } = await pair();
      const id = await paidGig(ann, unique('Refund'));
      await ann.call('post', `/orders/${id}/cancel`);
      await stripeEvent('refund.failed', { payment_intent: await stripePayment(id) });
      return { phone: ann, id, push: await pushed(ann, /did not reach your card/), lacks: [/^Pay /, 'Cancel gig'] };
    },
  ],
  [
    'a new message',
    'CHAT_MESSAGE',
    async () => {
      const { ann, bo, id } = await taken(unique('Message'));
      await says(bo, id, 'At your gate now');
      return { phone: ann, id, push: await pushed(ann, /sent you a message/), has: ['Chat with Bo'] };
    },
  ],
  [
    'a new gig nearby',
    'NEW_ORDER',
    async () => {
      const { ann, bo } = await pair();
      const title = unique('Fresh');
      const id = await paidGig(ann, title);
      return { phone: bo, id, push: await pushed(bo, new RegExp(title)), has: [/^Accept for \$20/] };
    },
  ],
];

test.each(KINDS)('%s (%s): tapped with the app closed, then again from the background', async (_, type, happens) => {
  const { phone, id, push, has = [], lacks = [] } = await happens();
  expect(push.data).toMatchObject({ type, orderId: id });
  const check = async () => {
    await showsGig(phone, id);
    for (const thing of has) expect({ thing, there: phone.hasButton(thing) || phone.reads(thing) }).toEqual({ thing, there: true });
    for (const thing of lacks) expect({ thing, there: phone.hasButton(thing) }).toEqual({ thing, there: false });
  };
  await tapClosed(phone, push.data.orderId);
  await check();
  if (type === 'CHAT_MESSAGE') {
    await phone.tap('Chat with Bo');
    await phone.sees('At your gate now');
    await phone.goBack();
  }
  await backToTabs(phone);
  await phone.sees('Gigs near you');
  await phone.tap('Profile');
  await tapAway(phone, push.data.orderId!);
  await check();
  await backToTabs(phone);
  await phone.sees('Save changes');
});

test('a gig opens nearby while Nearby is on screen: the list has what the banner tells of', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await ben.sees('Gigs near you');
  const title = 'Hold the ladder';
  const id = await paidGig(ann, title, 20);
  await ben.rest();
  expect(ben.reads(title)).toBe(false);
  ben.device.pushListeners.forEach((listener) => listener({ request: { content: { data: { type: 'NEW_ORDER', orderId: id } } } }));
  await ben.sees(title);
});

test('"your payout was returned" names no gig: tapping it leaves them where they were, app closed or open', async () => {
  const { ann, bo } = await pair();
  await setUpPayouts(bo);
  const id = await paidGig(ann, unique('Payday'), 40);
  await bo.call('post', `/orders/${id}/accept`);
  await bo.call('post', `/orders/${id}/mark-done`);
  await ann.call('post', `/orders/${id}/complete`);
  const [{ stripeAccountId: account }] = database(
    'SELECT "stripeAccountId" FROM users WHERE "expoPushToken" = $1',
    [bo.device.pushToken],
  );
  await fetch(`${process.env.FLOW_URL}/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'payout.failed', account, data: { object: { id: `po_${account}`, amount: 3400 } } }),
  });
  const push = await pushed(bo, /returned your payout of \$34\.00/);
  expect(push.data).toEqual({ type: 'PAYOUT_RETURNED' });
  // The Wallet calls it the Stripe balance
  expect(push.body).toContain('safe in your Stripe balance');
  await bo.goTo('background');
  bo.device.tapNotification(push.data);
  await bo.goTo('active');
  await bo.sees('History');
  await tapClosed(bo, push.data);
  // The message says to open Wallet
  await bo.sees('History');
  expect(bo.device.dialogs).toEqual([]);
});

test('"Payout not sent" says to open Wallet: tapping it does, app closed or open', async () => {
  const { ann, bo } = await pair();
  await setUpPayouts(bo);
  const id = await paidGig(ann, unique('Paused'), 40);
  await bo.call('post', `/orders/${id}/accept`);
  await bo.call('post', `/orders/${id}/mark-done`);
  await ann.call('post', `/orders/${id}/complete`);
  const { stripeAccountId: account } = (await bo.call('get', '/users/me')).user;
  await bo.tap('Wallet');
  await bo.sees('History');
  await bo.rest();
  await bo.doesNotSee(/on hold/);
  await stripeEvent('account.updated', { id: account, payouts_enabled: false });
  fs.writeFileSync(process.env.FLOW_MONTH_FILE!, '2039-05-01T12:00:00Z');
  const push = await pushed(bo, /Stripe has paused payouts/);
  expect(push.data).toEqual({ type: 'PAYOUTS_OFF' });
  expect(push.body).toContain('safe in your Stripe balance');
  // It arrives while the Wallet is in front of them
  bo.device.pushListeners.forEach((listener) => listener({ request: { content: { data: push.data } } }));
  await bo.sees(/on hold/);
  await bo.goTo('background');
  bo.device.tapNotification(push.data);
  await bo.goTo('active');
  await bo.sees('History');
  await tapClosed(bo, push.data);
  await bo.sees('History');
  expect(bo.device.dialogs).toEqual([]);
});

// ── What they were doing at the time ────────────────────────────────

test('a new gig half written when news is tapped: the gig opens, and the words are still in the form', async () => {
  const { ann, id } = await taken(unique('News over a form'));
  await ann.tap('Post a gig');
  await ann.type(TITLE_FIELD, 'Half written: fix the gate');
  await ann.type('Reward in dollars', '35');
  ann.device.tapNotification(id);
  await showsGig(ann, id);
  await backToTabs(ann);
  await ann.tap('Post a gig');
  await ann.sees('Half written: fix the gate');
  await ann.sees('35');
});

test('a new gig half written when news of an unpaid one is tapped: that one can be paid', async () => {
  const { ann } = await pair();
  ann.device.card = 'cancel';
  await fillInGig(ann, unique('Not paid yet'));
  await ann.answer('Payment needed');
  const [{ id }] = await ann.myGigs();
  await ann.goHome();
  await ann.tap('Post a gig');
  await ann.type(TITLE_FIELD, 'Half written: fix the gate');
  ann.device.tapNotification(id);
  ann.device.card = 'pay';
  await ann.tap(/^Pay \$/);
  await ann.until(() => ann.device.dialogs.length > 0, 'an answer to paying');
  await ann.doesNotSee(/^Pay \$/);
});

test('news of an unpaid gig is tapped while another is being posted, which then fails: the unpaid one can be paid, the words stay', async () => {
  const { ann } = await pair();
  ann.device.card = 'cancel';
  await fillInGig(ann, unique('Not paid yet'));
  await ann.answer('Payment needed');
  const [{ id }] = await ann.myGigs();
  await ann.goHome();
  await ann.tap('Post a gig');
  await ann.type(TITLE_FIELD, 'On its way: fix the gate');
  await ann.type('Reward in dollars', '500');
  ann.device.gpsMs = 3000;
  await ann.tap('Continue to payment');
  ann.device.tapNotification(id);
  await ann.answer('Could not post your gig');
  ann.device.gpsMs = 0;
  // An iPhone keeps the form on top, Android shows the gig that was tapped
  if (ann.device.os === 'ios') await ann.tap('Close');
  ann.device.card = 'pay';
  await ann.tap(/^Pay \$/);
  await ann.until(() => ann.device.dialogs.length > 0, 'an answer to paying');
  await ann.doesNotSee(/^Pay \$/);
  await ann.answer(/Payment/);
  await ann.goHome();
  await ann.tap('Post a gig');
  await ann.sees('On its way: fix the gate');
});

test('a gig half reworded when news about that gig is tapped: the words stay, and there is still only one page', async () => {
  const { ann } = await pair();
  const title = unique('Reword');
  const id = await paidGig(ann, title);
  await openMyGig(ann, title);
  await ann.tap('Edit gig');
  await ann.type(TITLE_FIELD, `${title} and the hedge`);
  ann.device.tapNotification(id);
  await settle(ann);
  await ann.sees(`${title} and the hedge`);
  await ann.tap('Save changes');
  await until(ann, () => row(id).title !== title);
  expect(row(id).title).toBe(`${title} and the hedge`);
});

test('a gig half reworded when news about another gig is tapped: the words are not thrown away', async () => {
  const { ann, bo } = await pair();
  const [edited, other] = [unique('Being reworded'), unique('Other news')];
  const editedId = await paidGig(ann, edited);
  const otherId = await paidGig(ann, other);
  await openMyGig(ann, edited);
  await ann.tap('Edit gig');
  await ann.type(TITLE_FIELD, 'A long careful rewording');
  await setUpPayouts(bo);
  await bo.call('post', `/orders/${otherId}/accept`);
  await pushed(ann, /Bo accepted/);
  ann.device.tapNotification(otherId);
  await settle(ann);

  // Either the form is still in front of the new page, or it comes back with the gig it was for
  if (!ann.reads('A long careful rewording')) {
    await showsGig(ann, otherId);
    await backToTabs(ann);
    await openMyGig(ann, edited);
    await ann.tap('Edit gig');
  }
  expect(ann.lines()).toContain('A long careful rewording');
  expect(row(editedId).title).toBe(edited);
});

test('a name half changed on Profile when news is tapped: Back returns to Profile with it', async () => {
  const { ann, id } = await taken(unique('Over profile'));
  await ann.tap('Profile');
  await ann.type('Name', 'Ann-Marie half typed');
  ann.device.tapNotification(id);
  await showsGig(ann, id);
  await backToTabs(ann);
  await ann.sees('Ann-Marie half typed');
});

test('a message half typed when news about the same gig is tapped: the gig opens, the words are still in the chat', async () => {
  const { ann, bo, id } = await taken(unique('Chat then news'));
  await openMyGig(ann, row(id).title);
  await ann.tap('Chat with Bo');
  await ann.type('Type a message', 'The key is under the');
  await bo.call('post', `/orders/${id}/mark-done`);
  await pushed(ann, /finished/);
  ann.device.tapNotification(id);
  await showsGig(ann, id);
  await ann.tap('Chat with Bo');
  await ann.sees('The key is under the');
  await ann.goBack();
  await backToTabs(ann);
});

test("a message half typed when another chat's news is tapped: the other gig opens; the words wait in their own chat", async () => {
  const { ann, bo, id } = await taken(unique('First chat'));
  const second = unique('Second chat');
  const secondId = await paidGig(ann, second);
  await bo.call('post', `/orders/${secondId}/accept`);
  await openMyGig(ann, row(id).title);
  await ann.tap('Chat with Bo');
  await ann.type('Type a message', 'For the first gig only');
  await says(bo, secondId, 'About the second one');
  const push = await pushed(ann, new RegExp(second));
  expect(await ann.device.showsNotification(push.data)).toBe(true);
  ann.device.tapNotification(push.data.orderId!);
  await showsGig(ann, secondId);
  await ann.tap('Chat with Bo');
  await ann.sees('About the second one');
  expect(ann.reads('For the first gig only')).toBe(false);
  await ann.goBack();
  await backToTabs(ann);
  await openMyGig(ann, row(id).title);
  await ann.tap('Chat with Bo');
  await ann.sees('For the first gig only');
});

test('two notifications in a row: the second gig is shown, one Back leaves, and tapping one twice makes no pile of pages', async () => {
  const { ann, id } = await taken(unique('In a row one'));
  const secondId = await paidGig(ann, unique('In a row two'));
  ann.device.tapNotification(id);
  ann.device.tapNotification(secondId);
  await showsGig(ann, secondId);
  await backToTabs(ann);
  ann.device.tapNotification(id);
  ann.device.tapNotification(id);
  await showsGig(ann, id);
  await settle(ann);
  ann.device.tapNotification(id);
  await showsGig(ann, id);
  await backToTabs(ann);
});

test('news tapped while "Accept this gig?" is up for another gig: what they accept is what was asked, and it says which', async () => {
  const { ann, bo } = await pair();
  const [asked, other] = [unique('Asked about'), unique('Tapped meanwhile')];
  const askedId = await paidGig(ann, asked);
  const otherId = await paidGig(ann, other);
  await setUpPayouts(bo);
  await bo.pullToRefresh();
  await bo.tap(asked);
  await bo.tap(/^Accept for/);
  bo.device.tapNotification(otherId);
  await settle(bo);
  await bo.answer('Accept this gig?', 'Accept');
  await until(bo, () => bo.device.dialogs.length > 0);
  expect(bo.device.dialogs.map((d) => `${d.title}: ${d.message}`)).toEqual([
    `Gig accepted: About "${asked}": Use the chat to agree on the details.`,
  ]);
  bo.putAway();
  await showsGig(bo, otherId);
  expect([row(askedId).status, row(otherId).status]).toEqual(['ACCEPTED', 'PENDING']);
});

// ── Nobody, or somebody else ────────────────────────────────────────

test.each(['closed', 'open on the login screen'])(
  'logged out, tapped with the app %s: nothing of the gig is shown, then or after logging in, and typing stays',
  async (where) => {
    const email = emailFor('Ann');
    const spot = somewhere();
    const ann = await person('Ann', spot, undefined, email);
    const bo = await person('Bo', spot);
    const title = unique('Private');
    const id = await paidGig(ann, title);
    await setUpPayouts(bo);
    await bo.call('post', `/orders/${id}/accept`);
    await logOut(ann);
    if (where === 'closed') await tapClosed(ann, id);
    await ann.sees('New to PinGig?');
    await ann.type('Email or phone', email);
    if (where !== 'closed') ann.device.tapNotification(id);
    await settle(ann);
    expect({ gig: ann.reads(title), dialogs: ann.device.dialogs, typed: ann.reads(email) }).toEqual({
      gig: false,
      dialogs: [],
      typed: true,
    });
    await logIn(ann, email);
    await ann.sees('Gigs near you');
    await settle(ann);
    expect(ann.reads('Requester')).toBe(false);
    expect(ann.canGoBack()).toBe(false);
  },
);

test.each([
  ['your gig was taken', /Bo accepted/, async () => undefined],
  ['a new message', /sent you a message/, async (bo: Phone, id: string) => says(bo, id, 'Only for Ann to read')],
  ['the work is done', /finished/, async (bo: Phone, id: string) => void (await bo.call('post', `/orders/${id}/mark-done`))],
])("Ann's old notification (%s) tapped after Cat has logged in: nothing of Ann's is shown", async (_, words, more) => {
  const { ann, bo, id, spot } = await taken(unique("Ann's own"));
  await more(bo, id);
  const push = await pushed(ann, words);
  const title = row(id).title;
  await logOut(ann);
  const cat = await (async () => {
    ann.device.location = spot;
    await ann.tap('Create account');
    await ann.type('Name', 'Cat');
    await ann.type('Email', emailFor('Cat'));
    await ann.type('Password', 'Sunny123day');
    await ann.type('Confirm password', 'Sunny123day');
    await ann.tap('Create account');
    await ann.sees('Check your email');
    await ann.tap("I'll do this later");
    await ann.sees('Gigs near you');
    return ann;
  })();
  for (const tap of [() => tapAway(cat, push.data.orderId!), () => tapClosed(cat, push.data.orderId)]) {
    await tap();
    await cat.answer("Couldn't load this gig");
    await cat.sees('Gigs near you');
    expect(cat.lines().filter((l) => l.includes(title) || /Only for Ann|Chat with/.test(l))).toEqual([]);
    expect(cat.canGoBack()).toBe(false);
  }
});

test('the login ran out weeks ago and a notification starts the app: asked to log in, no gig, and everything is there afterwards', async () => {
  const email = emailFor('Ann');
  const ann = await person('Ann', somewhere(), undefined, email);
  const title = unique('Waiting weeks');
  const id = await paidGig(ann, title);
  await ann.closeApp();
  const { iat, exp, ...claims } = jwt.decode(ann.device.keychain.get('token'));
  const longAgo = Math.floor(Date.now() / 1000) - 30 * 86400;
  ann.device.keychain.set('token', jwt.sign({ ...claims, iat: longAgo, exp: longAgo + 7 * 86400 }, 'flow-secret'));
  await tapClosed(ann, id);
  await ann.sees('New to PinGig?');
  expect(ann.reads(title)).toBe(false);
  ann.putAway();
  await logIn(ann, email);
  await ann.sees('Gigs near you');
  await openMyGig(ann, title);
});

// ── No signal ───────────────────────────────────────────────────────

test('no signal, tapped with the app closed: it says so, leaves them signed in, and opens by itself once the signal is back', async () => {
  const network = await Network.start();
  const { ann, id } = await taken(unique('Offline tap'), network);
  await ann.closeApp();
  network.cut();
  await tapClosed(ann, id);
  await ann.sees("Couldn't load this gig");
  await ann.sees("Can't reach PinGig. Check your connection and try again.");
  expect({ stuck: !ann.canGoBack(), login: ann.reads('New to PinGig?'), dialogs: ann.device.dialogs }).toEqual({
    stuck: false,
    login: false,
    dialogs: [],
  });
  network.restore();
  await showsGig(ann, id);
  await backToTabs(ann);
  network.stop();
});

test('no signal, tapped for the gig already open: the page stays, and catches up when the signal returns', async () => {
  const network = await Network.start();
  const { ann, bo, id } = await taken(unique('Offline same'), network);
  await openMyGig(ann, row(id).title);
  network.cut();
  await bo.call('post', `/orders/${id}/mark-done`);
  await pushed(ann, /finished/);
  ann.device.tapNotification(id);
  await settle(ann);
  expect({ page: ann.reads('Requester'), dialogs: ann.device.dialogs }).toEqual({ page: true, dialogs: [] });
  network.restore();
  await ann.sees("Confirm it's done");
  await backToTabs(ann);
  network.stop();
});

// ── The world moved on ──────────────────────────────────────────────

test.each([
  ['cancelled', async (ann: Phone, _: Phone, id: string) => void (await ann.call('post', `/orders/${id}/cancel`))],
  [
    'taken by someone else',
    async (_: Phone, __: Phone, id: string) => {
      const dan = await person('Dan');
      await setUpPayouts(dan);
      await dan.call('post', `/orders/${id}/accept`);
    },
  ],
  [
    'finished by someone else',
    async (ann: Phone, _: Phone, id: string) => {
      const dan = await person('Dan');
      await setUpPayouts(dan);
      await dan.call('post', `/orders/${id}/accept`);
      await dan.call('post', `/orders/${id}/mark-done`);
      await ann.call('post', `/orders/${id}/complete`);
    },
  ],
  [
    'hidden by a block',
    async (ann: Phone, bo: Phone) => {
      const { user } = await bo.call('get', '/users/me');
      await ann.call('post', `/users/${user.id}/block`);
    },
  ],
])('"New gig nearby" tapped after the gig was %s: said once, nothing of it shown, back on the list', async (_, then) => {
  const { ann, bo } = await pair();
  const title = unique('Gone since');
  const id = await paidGig(ann, title);
  const push = await pushed(bo, new RegExp(title));
  await then(ann, bo, id);
  for (const tap of [() => tapAway(bo, push.data.orderId!), () => tapClosed(bo, push.data.orderId)]) {
    await tap();
    await bo.answer("Couldn't load this gig");
    await bo.sees('Gigs near you');
    await settle(bo);
    expect({ dialogs: bo.device.dialogs, deeper: bo.canGoBack(), accept: bo.hasButton(/^Accept for/) }).toEqual({
      dialogs: [],
      deeper: false,
      accept: false,
    });
  }
});

test.each([
  ['cancelled', 'Cancelled'],
  ['finished', 'Completed'],
])('a message notification tapped after the gig was %s: the gig as it is now', async (how, word) => {
  const { ann, bo, id } = await taken(unique('Old message'));
  await says(bo, id, 'Written before the end');
  const push = await pushed(ann, /sent you a message/);
  if (how === 'cancelled') {
    await ann.call('post', `/orders/${id}/cancel`);
    await bo.call('post', `/orders/${id}/cancel-request/approve`);
  } else {
    await bo.call('post', `/orders/${id}/mark-done`);
    await ann.call('post', `/orders/${id}/complete`);
  }
  await tapClosed(ann, push.data.orderId);
  await showsGig(ann, id);
  await ann.sees(word);
  expect(ann.hasButton("Confirm it's done")).toBe(false);
  if (how === 'finished') {
    await ann.tap('Chat with Bo');
    await chat(ann, 'Thanks again');
    await ann.sees('Thanks again');
    await ann.goBack();
  } else {
    expect(ann.hasButton('Chat with Bo')).toBe(false);
  }
  await backToTabs(ann);
});
