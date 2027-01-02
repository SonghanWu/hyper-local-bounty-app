/**
 * Long stories with one walker reading the screen after every tap, wait and
 * dialog: everything has a name to be read out, no "undefined", raw code or
 * stack trace shows, amounts and plurals are right, no time lies ahead, and
 * large text is not switched off.
 */
import { Network, phoneFor, ServerTrouble, stripeEvent, type Phone } from './support';
import { accept, chat, emailFor, fillInGig, logIn, logOut, newcomer, openMyGig, openNearbyGig, PASSWORD, postGig, signUp, somewhere } from './support/people';
import { finishedGig, paidGig, setUpPayouts } from './support/seed';
import { happenedAt, phoneClock } from './support/time';
import { unclear } from './support/walker';
import { PIN } from './support/pin';

// ── The walker ───────────────────────────────────────────────────────

const problems = new Set<string>();
/** Text that never grows with the phone's text size, seen in this story. */
const unscaled = new Set<string>();
/** Money or dates in text that is cut to a line or two. */
const cutOff = new Set<string>();
/** What people typed into chats: bubbles are read, not tapped. */
let said: string[] = [];
beforeEach(() => {
  problems.clear();
  unscaled.clear();
  cutOff.clear();
  said = [];
});

const NONSENSE: Array<[RegExp, string]> = [
  [/\bundefined\b|\bnull\b|\bNaN\b|\[object |Invalid Date|Infinity/, 'nonsense'],
  [/\b[A-Z]{2,}(_[A-Z]+)+\b|\b(PENDING|ACCEPTED|COMPLETED|CANCELLED|REFUNDED|FAILED)\b/, 'a raw code'],
  [/TypeError|ReferenceError|\bError:|status code \d|\n\s+at |Internal server error|ECONN|ETIMEDOUT|<html|AxiosError|Network Error/i, "programmer's words"],
  [/\uFFFD/, 'a broken character'],
  [/\b1 (gigs|hours|days|mins|minutes|messages|people)\b|\b([02-9]|\d{2,}) (gig|hour|day|message|minute)\b(?![\w-])/, 'singular and plural'],
  [/(^|\s)-\d+ ?(s|min|hour|day|m|km)\b|\$-|\bin \d+ (seconds?|min|minutes?|hours?|days?) *$/, 'a negative or future time'],
];
const DATE = /[A-Z][a-z]{2} \d{1,2}, \d{4}(,| at) \d{1,2}:\d{2}\s?[AP]M/g;

const TABS = ['Nearby', 'Map', 'My gigs', 'Wallet', 'Profile'];
const textIn = (node: any): string => (typeof node === 'string' ? node : node.children.map(textIn).join(''));

function walk(phone: Phone, where: string, { clockIsRight = true } = {}) {
  const texts: string[] = [];
  for (const node of phone.elements()) {
    const { props } = node;
    const type = node.type as string;
    if (type === 'Text') {
      const text = textIn(node);
      texts.push(text);
      if (props.allowFontScaling === false) {
        unscaled.add(text);
        // The tab bar keeps its size on purpose, as iOS's own apps do; the reward
        // coins have a story of their own below
        if (!TABS.includes(text) && !/^\$[\d.]+$/.test(text)) {
          problems.add(`${where}: "${text}" never grows with the phone's text size`);
        }
      }
      // About 45 characters fit on one line of a row, at the normal text size
      if (props.numberOfLines) {
        for (const match of text.matchAll(/\$\d[\d.,]*|[A-Z][a-z]{2} \d{1,2}, \d{4}, \d{1,2}:\d{2}\s?[AP]M/g)) {
          if (match.index! + match[0].length > 45 * props.numberOfLines) {
            cutOff.add(`${where}: "${match[0]}" is cut off in "${text}" (${props.numberOfLines} line)`);
          }
        }
      }
    }
    for (const key of ['accessibilityLabel', 'accessibilityHint', 'placeholder', 'value', 'title']) {
      if (typeof props[key] === 'string') texts.push(props[key]);
    }
  }
  for (const dialog of phone.device.dialogs) {
    texts.push(dialog.title, dialog.message ?? '', ...dialog.buttons.map((b) => b.text ?? 'OK'));
    if (!dialog.title?.trim()) problems.add(`${where}: a dialog without a title`);
  }
  for (const text of texts) {
    for (const [pattern, what] of NONSENSE) {
      if (pattern.test(text)) problems.add(`${where}: ${what} in "${text}"`);
    }
    // "$20" is how the app writes whole dollars; anything after the point must be two digits
    for (const [amount, decimals] of text.matchAll(/\$\d[\d,]*(\.\d+)?/g)) {
      if (decimals && decimals.length !== 3) problems.add(`${where}: ${amount} in "${text}"`);
    }
    for (const [when] of text.matchAll(DATE)) {
      const longest = text.startsWith('If nobody takes it by') ? 30 * 24 : 72;
      const at = Date.parse(when.replace(' at ', ', ').replace(/\u202f/g, ' '));
      if (Number.isNaN(at)) problems.add(`${where}: can't read the date "${when}"`);
      else if (clockIsRight && text.includes(`by ${when}`) && at < Date.now() + (longest + 1) * 3_600_000) continue; // a deadline
      else if (clockIsRight && at > Date.now() + 60_000) problems.add(`${where}: ${when} has not happened yet`);
    }
  }
  if (!phone.device.dialogs.length) {
    unclear(phone, where, said).forEach((problem) => problems.add(problem));
  }
}

/** From now on, read the screen after everything this person does or waits for. */
function watched(phone: Phone, options: { clockIsRight?: boolean } = {}) {
  let steps = 0;
  const look = (after: string) => walk(phone, `${phone.owner} #${++steps} ${after}`, options);
  for (const name of ['sees', 'doesNotSee', 'tap', 'type', 'goBack', 'back', 'openApp', 'pullToRefresh', 'toggle', 'leaveAndReturn'] as const) {
    const real = (phone[name] as any).bind(phone);
    (phone as any)[name] = async (...args: any[]) => {
      await real(...args);
      look(`${name} ${args[0] ?? ''}`);
    };
  }
  const answer = phone.answer.bind(phone);
  phone.answer = async (title, button) => {
    await phone.dialogSays(title);
    look(`dialog ${title}`);
    const dialog = await answer(title, button);
    look(`answered ${title}`);
    return dialog;
  };
  return phone;
}

function allRead() {
  expect([...problems]).toEqual([]);
  expect([...cutOff]).toEqual([]);
}

const someone = async (name: string, spot = somewhere(), os: 'ios' | 'android' = 'ios', network?: { url: string }) =>
  // A long name with spaces makes no email address
  newcomer(watched(phoneFor(name, network, os)), spot, emailFor('p'));

async function rests(phone: Phone, times = 6) {
  for (let i = 0; i < times; i++) await phone.rest();
}

async function tapPin(phone: Phone) {
  const pin = () => phone.elements().find((n) => PIN.test(n.props.accessibilityLabel ?? '') && n.props.onClick);
  for (let i = 0; i < 100 && !pin(); i++) await phone.rest();
  pin()!.props.onClick({ nativeEvent: {} });
  await rests(phone, 3);
}

/** Every tab in turn, as far as it can be read without tapping further. */
async function everyTab(phone: Phone) {
  for (const tab of ['Nearby', 'Map', 'My gigs', 'Wallet', 'Profile']) {
    await phone.tap(tab);
    await rests(phone);
    walk(phone, `${phone.owner} tab ${tab}`);
    while (phone.device.dialogs.length) await phone.answer(/./);
    if (tab === 'My gigs') {
      await phone.tap(/^Helping \(/);
      await phone.tap(/^Posted \(/);
    }
  }
}

const say = async (phone: Phone, message: string) => {
  // The bubble reads as its words and time; a link in it is a part of its own
  said.push(message.split(' ')[0], 'pin-gig.com');
  await chat(phone, message);
};

const LONG_NAME = 'Maximiliana Wolfeschlegelsteinhausenberger-Smith';
const LONG_TITLE = 'Carry the enormous antique walnut wardrobe up four narrow flights of stairs before the movers leave';
const RTL_TITLE = 'اصلاح السياج في الحديقة 🛠️ לתקן את הגדר';
const EMOJI = '🐕‍🦺👨‍👩‍👧‍👦 Walk Bo 🐾';

// ── Stories ──────────────────────────────────────────────────────────

test('getting in: every sign-up and log-in screen, with everything filled in badly first', async () => {
  const ann = watched(phoneFor('Ann'));
  ann.device.location = somewhere();
  const email = emailFor('Ann', 'example.com');
  await ann.openApp();
  await ann.tap('Log in');
  await rests(ann);
  while (ann.device.dialogs.length) await ann.answer(/./);
  await logIn(ann, emailFor('Nobody'), 'Wrong123pass');
  await ann.sees('Wrong email, phone number or password.');
  await ann.tap('Forgot password?');
  await ann.type('Email', 'not-an-address');
  await ann.tap('Send code');
  await rests(ann);
  while (ann.device.dialogs.length) await ann.answer(/./);
  await ann.type('Email', emailFor('Nobody'));
  await ann.tap('Send code');
  await ann.sees(/we sent it an 8-digit code/);
  await ann.type('8-digit code', '12345678');
  await ann.type('New password', 'short');
  await ann.tap('Change password');
  await rests(ann);
  await ann.type('New password', 'Sunny123day');
  await ann.tap('Change password');
  await rests(ann, 10);
  while (ann.device.dialogs.length) await ann.answer(/./);
  await ann.goBack();

  await ann.tap('Create account');
  await ann.tap('Create account');
  await rests(ann);
  while (ann.device.dialogs.length) await ann.answer(/./);
  await ann.type('Name', 'Ann');
  await ann.type('Email', email);
  await ann.type('Password', PASSWORD);
  await ann.type('Confirm password', 'Different123');
  await ann.tap('Create account');
  await rests(ann);
  while (ann.device.dialogs.length) await ann.answer(/./);
  await ann.type('Confirm password', PASSWORD);
  await ann.tap('Create account');
  await ann.sees('Check your email');
  await ann.type('6-digit code', '000000');
  await ann.tap('Verify email');
  await rests(ann, 10);
  while (ann.device.dialogs.length) await ann.answer(/./);
  await ann.tap('Send a new code');
  await rests(ann, 10);
  while (ann.device.dialogs.length) await ann.answer(/./);
  await ann.tap("I'll do this later");
  await ann.sees('Gigs near you');

  // Unverified, trying to post
  await fillInGig(ann, 'Too early');
  await ann.answer('Verify your email first', 'Not now');
  allRead();
});

test.each(['ios', 'android'] as const)('%s: an account with nothing in it, loading, failing and trying again on every tab', async (os) => {
  const network = await Network.start();
  try {
    const ann = await someone('Ann', somewhere(), os, network);
    await everyTab(ann);
    network.delayMs = 700;
    await everyTab(ann);
    network.delayMs = 0;

    network.cut();
    await ann.tap('Nearby');
    await ann.pullToRefresh();
    await rests(ann, 10);
    await ann.tap('Map');
    await ann.sees("Can't load gigs, trying again");
    await everyTab(ann);
    while (ann.device.dialogs.length) await ann.answer(/./);
    // Saving and deleting with no signal
    await ann.tap('Profile');
    await ann.type('Name', 'Anne');
    await ann.tap('Save changes');
    await ann.answer('Could not save your changes');
    await ann.tap('Delete account');
    await ann.answer('Delete account?', 'Delete');
    await ann.answer('Could not delete account');
    await ann.closeApp();
    await ann.openApp();
    await rests(ann, 20);
    while (ann.device.dialogs.length) await ann.answer(/./);
    await everyTab(ann);
    while (ann.device.dialogs.length) await ann.answer(/./);

    network.restore();
    await ann.tap('Nearby');
    await ann.sees(/^No gigs within/);
    await everyTab(ann);
    allRead();
  } finally {
    network.stop();
  }
});

test('posting: a bad form, long, emoji and right-to-left titles, $10.00 and $200.00, paid late', async () => {
  const spot = somewhere();
  const ann = await someone('Ann', spot);
  await ann.tap('Post a gig');
  await ann.tap('Continue to payment');
  await ann.sees('Give your gig a title.');
  await ann.type('What do you need done?', LONG_TITLE);
  for (const reward of ['abc', '0', '0.5', '99999', '12.345']) {
    await ann.type('Reward in dollars', reward);
    await ann.tap('Continue to payment');
    await rests(ann, 10);
    while (ann.device.dialogs.length) await ann.answer(/./);
    if (!ann.hasButton('Continue to payment')) await ann.tap('Post a gig');
  }
  await ann.tap('Close');

  ann.device.card = 'cancel';
  await fillInGig(ann, LONG_TITLE, '200.00');
  await ann.answer('Payment needed');
  ann.device.card = 'decline';
  await fillInGig(ann, RTL_TITLE, '10.00');
  await ann.answerBoth('Payment failed', 'Payment needed');
  await postGig(ann, EMOJI, '10.5');
  await ann.tap('My gigs');
  await ann.sees('Posted (3)');
  await ann.tap(LONG_TITLE);
  await ann.sees('Requester');
  ann.device.card = 'pay';
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.goBack();

  const ben = await someone('Ben', spot);
  await ben.tap('Map');
  await ben.sees(/^2 gigs within/);
  await tapPin(ben);
  await ben.tap('Nearby');
  await ben.pullToRefresh();
  await ben.sees(LONG_TITLE);
  await openNearbyGig(ben, EMOJI);
  await ben.sees('Accept for $10.50');
  await ann.tap('Wallet');
  await ann.sees(`Paid: ${LONG_TITLE}`);
  allRead();
});

test('one gig from both sides, chat and wallets and all, then the second', async () => {
  const spot = somewhere();
  const ann = await someone('Ann', spot);
  const ben = await someone('Ben', spot, 'android');
  await postGig(ann, 'Mow the lawn', '10');
  await openNearbyGig(ben, 'Mow the lawn');
  await openMyGig(ann, 'Mow the lawn');
  await accept(ben);
  await ann.answer('Gig updated');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await rests(ben);
  await say(ann, 'مرحبا 👋 see pin-gig.com');
  await ben.sees('مرحبا 👋 see pin-gig.com');
  await say(ben, 'On my way 🚶');
  await ann.sees('On my way 🚶');
  await ann.tap('Report or block');
  await ann.answer('Options', 'Cancel');
  await ann.goBack();
  await ben.back();
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  await ann.answer('Gig updated');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ben.answer('Gig updated');
  await ben.sees('Completed');
  for (const phone of [ann, ben]) {
    await phone.tap(/^Chat with/);
    await rests(phone);
    await phone.goBack();
    await phone.goBack();
    await everyTab(phone);
    await phone.tap('Wallet');
    await phone.tap('How payouts work');
    await phone.answer('How payouts work');
  }
  await ben.sees('+$8.50');
  await ben.tap('Earned: Mow the lawn');
  await ben.sees('Requester');
  allRead();
});

test('every way a gig goes wrong for the person who asked: cancel asked, declined, disputed, on hold', async () => {
  const spot = somewhere();
  const ann = await someone('Ann', spot);
  const ben = await someone('Ben', spot);
  await setUpPayouts(ben);
  const taken = async (title: string) => {
    const id = await paidGig(ann, title, 200);
    await ben.call('post', `/orders/${id}/accept`);
    return id;
  };
  await taken('Cancel asked');
  const problem = await taken('Problem job');
  const held = await taken('Held job');

  await openMyGig(ann, 'Cancel asked');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ann.sees('Cancellation requested');
  await openMyGig(ben, 'Cancel asked', 'Helping');
  await ben.sees('Agree to cancel');
  await ben.tap('Decline');
  await ben.answer('Decline cancellation?', 'Decline');
  await ben.sees('Cancellation declined');
  await ann.answer('Gig updated');
  await ann.sees('Cancellation declined');
  await ben.tap('Cancel gig');
  await ben.answer('Cancel this gig?', 'Cancel gig');
  await ben.answer(/./);
  await ann.answer('Gig updated');
  await ann.goHome();
  await ben.goHome();

  await ben.call('post', `/orders/${problem}/mark-done`);
  await openMyGig(ann, 'Problem job');
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ann.sees('Problem reported');
  await openMyGig(ben, 'Problem job', 'Helping');
  await ben.sees('Problem reported');
  await ben.tap('Cancel gig');
  await ben.answer('Cancel this gig?', 'Keep it');
  await ann.goHome();
  await ben.goHome();

  const gig = (await ann.myGigs()).find((o) => o.id === held)!;
  const bank = { id: `dp_${held}`, payment_intent: gig.paymentIntentId };
  await stripeEvent('charge.dispute.created', bank);
  await openMyGig(ann, 'Held job');
  await ann.sees('Payment on hold');
  await openMyGig(ben, 'Held job', 'Helping');
  await ben.sees('Payment on hold');
  await ann.goBack();
  await ben.goBack();
  for (const phone of [ann, ben]) await everyTab(phone);
  allRead();
});

test('money that came back: refunded, never paid for, and taken back by the bank after payout', async () => {
  const spot = somewhere();
  const ann = await someone('Ann', spot);
  const ben = await someone('Ben', spot);
  await setUpPayouts(ben);
  const done = await finishedGig(ann, ben, 'Paid out job', 200);
  await paidGig(ann, 'Refunded job', 10);
  await ann.call('post', '/orders', { title: 'Never paid', rewardAmount: 12.5, ...spot });
  await openMyGig(ann, 'Refunded job');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');
  await ann.sees('Cancelled');
  await ann.goBack();
  await openMyGig(ann, 'Never paid');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');
  await ann.goBack();

  const gig = (await ann.myGigs()).find((o) => o.id === done)!;
  await ben.tap('Wallet');
  await ben.sees('Earned: Paid out job');
  await ben.sees('+$170.00');
  await stripeEvent('charge.dispute.created', { id: `dp_${done}`, payment_intent: gig.paymentIntentId });
  await ben.pullToRefresh();
  await ben.sees('On hold while the bank reviews it: Paid out job');
  await ben.tap('On hold while the bank reviews it: Paid out job');
  await ben.sees('Requester');
  await ben.goBack();
  await ann.tap('Wallet');
  await ann.sees('Refunded: Refunded job');
  await everyTab(ann);
  await openMyGig(ann, 'Paid out job');
  allRead();
});

test.each(['ios', 'android'] as const)('%s: a 50-letter name and the longest title, everywhere both show up', async (os) => {
  const spot = somewhere();
  const max = await someone(LONG_NAME, spot, os);
  const zed = await someone('نور الهدى 🌟', spot, os);
  await setUpPayouts(zed);
  await paidGig(max, LONG_TITLE, 200);
  await openNearbyGig(zed, LONG_TITLE);
  await zed.sees(LONG_NAME);
  await accept(zed);
  await zed.goBack();
  await openMyGig(max, LONG_TITLE);
  await max.tap(/^Chat with/);
  await rests(max);
  await say(max, 'x'.repeat(300));
  await zed.tap('My gigs');
  await zed.tap(/^Helping \(/);
  await zed.sees(LONG_TITLE);
  await max.goBack();
  await max.goBack();
  await max.sees(/is your helper/);
  await max.tap('Wallet');
  await max.sees(`Paid: ${LONG_TITLE}`);
  allRead();
});

test.each(['ios', 'android'] as const)('%s: report, block, profile, unblock, log out and delete the account', async (os) => {
  const spot = somewhere();
  const ann = await someone('Ann', spot, os);
  const ben = await someone('Ben', spot, os);
  await paidGig(ben, 'Ben needs a hand');
  await openNearbyGig(ann, 'Ben needs a hand');
  await ann.tap('Report or block');
  await ann.answer('Options', 'Report');
  if (os === 'android') {
    await ann.answer('Why are you reporting this?', 'More…');
    await ann.answer('Why are you reporting this?', 'More…');
    await ann.answer('Why are you reporting this?', 'Spam');
  } else await ann.answer('Why are you reporting this?', 'Spam');
  await ann.answer('Report sent');
  await ann.tap('Report or block');
  await ann.answer('Options', 'Block user');
  await ann.answer('Block Ben?', 'Block');
  await ann.answer('Blocked');
  await ann.tap('Profile');
  await ann.sees('Blocked people');
  await ann.tap('Change password');
  await ann.tap('Show current password');
  await ann.type('Current password', 'Wrong123pass');
  await ann.type('New password', 'weak');
  await ann.tap('Save changes');
  await ann.answer('Password not changed');
  await ann.type('Confirm new password', 'weak');
  await ann.tap('Save changes');
  await ann.answer('Choose a stronger password');
  await ann.type('New password', 'Better123pass');
  await ann.type('Confirm new password', 'Better123pass');
  await ann.tap('Save changes');
  await ann.answer('Could not save your changes');
  await ann.tap('Unblock Ben');
  await ann.answer('Unblock Ben?', 'Unblock');
  await ann.doesNotSee('Blocked people');
  await logOut(ann);

  // Ben can't delete while a gig is open, and can afterwards
  await ben.tap('Profile');
  await ben.tap('Delete account');
  await ben.answer('Delete account?', 'Delete');
  await ben.answer('Could not delete account');
  await openMyGig(ben, 'Ben needs a hand');
  await ben.tap('Cancel gig');
  await ben.answer('Cancel this gig?', 'Cancel gig');
  await ben.answer('Gig cancelled');
  await ben.goBack();
  await ben.tap('Profile');
  await ben.tap('Delete account');
  await ben.answer('Delete account?', 'Delete');
  await ben.answer('Account deleted');
  await ben.sees('New to PinGig?');
  allRead();
});

test('the two demo accounts: a free gig from start to finish, practice wording and all', async () => {
  const spot = somewhere();
  const open = async (name: string, email: string) => {
    const phone = watched(phoneFor(name));
    phone.device.location = { ...spot };
    await phone.openApp();
    // Made by whichever run of this comes first
    await signUp(phone, email);
    await phone.sees('Gigs near you');
    return phone;
  };
  const rae = await open('Rae', 'team+review_flow18@pin-gig.com');
  const sam = await open('Sam', 'team+review_flow19@pin-gig.com');
  await everyTab(rae);
  await rae.tap('Nearby');
  await rae.tap('Post a gig');
  await rae.type('What do you need done?', 'Demo errand');
  await rae.type('Reward in dollars', '10');
  await rae.tap('Post gig');
  await rae.answer('Gig posted');
  await openNearbyGig(sam, 'Demo errand');
  await openMyGig(rae, 'Demo errand');
  await sam.tap(/^Accept for \$/);
  await sam.answer('Accept this gig?', 'Accept');
  await sam.answer('Gig accepted');
  await rae.answer('Gig updated');
  await sam.tap('Mark as done');
  await sam.answer('Work finished?', 'Mark as done');
  await rae.answer('Gig updated');
  await rae.tap("Confirm it's done");
  await rae.answer('Is the work done?', 'Complete');
  await rae.answer('Gig completed');
  await sam.answer('Gig updated');
  await rae.goBack();
  await sam.goBack();
  await everyTab(rae);
  await everyTab(sam);
  allRead();
});

test.each([0, -3])('gigs from minutes to a year old, read on a phone whose clock is %i hours out', async (hours) => {
  const spot = somewhere();
  const ann = await someone('Ann', spot);
  const ages = [0.5, 61, 25 * 60, 49 * 60, 8 * 24 * 60, 400 * 24 * 60];
  const ids: string[] = [];
  for (const [i, minutes] of ages.entries()) {
    const id = await paidGig(ann, `Aged ${i}`);
    happenedAt(id, 'createdAt', new Date(Date.now() - minutes * 60_000));
    ids.push(id);
  }
  if (hours) phoneClock(hours);
  const ben = watched(phoneFor('Ben'), { clockIsRight: !hours });
  await newcomer(ben, spot);
  await ben.sees('Aged 0');
  const rows = await ben.readThrough(/ away, posted /);
  expect(rows.length).toBeGreaterThan(3);
  rows.forEach((row) => expect(row).toMatch(/posted (just now|1 (min|hour|day) ago|\d+ min ago|([2-9]|1\d|2[0-3]) hours ago|[2-6] days ago|[A-Z][a-z]{2} \d+, \d{4})$/i));
  await openNearbyGig(ben, 'Aged 5');
  allRead();
});

test('the server in trouble at every button: what is said stays in plain words', async () => {
  const server = await ServerTrouble.start();
  try {
    const spot = somewhere();
    const ann = await someone('Ann', spot, 'ios', server);
    const ben = await someone('Ben', spot, 'ios', server);
    await setUpPayouts(ben);
    for (const status of [500, 502, 429]) {
      await paidGig(ann, `Trouble ${status}`);
      server.on(/^GET \/orders\/nearby/, { status, times: 2 });
      await ben.tap('Nearby');
      await ben.pullToRefresh();
      await rests(ben, 10);
      await ben.tap('Map');
      await rests(ben, 10);
      await openNearbyGig(ben, `Trouble ${status}`);
      server.on(/^POST \/orders\/[^/]+\/accept/, { status });
      await ben.tap(/^Accept for \$/);
      await ben.answer('Accept this gig?', 'Accept');
      await ben.answer('Could not accept this gig');
      await ben.goBack();
      server.on(/^GET \/(wallet|orders\/my-orders|users\/me)/, { status, times: 6 });
      for (const tab of ['My gigs', 'Wallet', 'Profile']) {
        await ben.tap(tab);
        await rests(ben, 8);
        while (ben.device.dialogs.length) await ben.answer(/./);
      }
      server.on(/^POST \/orders$/, { status });
      await fillInGig(ann, `Never ${status}`);
      await ann.answer('Could not post your gig');
      await ann.tap('Close');
    }
    allRead();
  } finally {
    server.stop();
  }
});

// A person who has turned their phone's text size up sees every other word grow
test('large text: no text has font scaling switched off', async () => {
  const spot = somewhere();
  const ann = await someone('Ann', spot);
  await paidGig(ann, 'How much is it', 200);
  const ben = await someone('Ben', spot);
  await ben.sees('How much is it');
  await openMyGig(ann, 'How much is it');
  // The only place the reward is written on the requester's own gig
  expect([...unscaled].filter((text) => text === '$200')).toEqual([]);
});
