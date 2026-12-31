/**
 * The main buttons under three habits of someone in a hurry: tapping twice,
 * putting the app away right after the tap, and going back before the answer
 * has come. Answers are slow here, so all three happen while it is on its way.
 */
import { database, mailedCode, Network, phoneFor, type Phone } from './support';
import { chat, emailFor, newcomer, openMyGig, openNearbyGig, PASSWORD, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const SLOW_MS = 300;

type Habit = 'twice' | 'away' | 'back';
const HABITS: Array<[Habit, 'ios' | 'android']> = [
  ['twice', 'ios'],
  ['away', 'ios'],
  ['back', 'ios'],
  ['back', 'android'],
];

let network: Network;
beforeEach(async () => {
  network = await Network.start();
});
afterEach(() => network.stop());

/** Every dialog a phone has shown, by title. */
const shown = new Map<Phone, string[]>();
function watched(phone: Phone) {
  const titles: string[] = [];
  shown.set(phone, titles);
  const push = phone.device.dialogs.push.bind(phone.device.dialogs);
  phone.device.dialogs.push = (...more) => {
    titles.push(...more.map((dialog) => dialog.title));
    return push(...more);
  };
  return phone;
}

const rest = async (phone: Phone, times = 10) => {
  for (let i = 0; i < times; i++) await phone.rest();
};
const goBack = (phone: Phone) => (phone.device.os === 'android' ? phone.back() : phone.goBack());

/** Tap, and again if the button still takes it. */
async function press(phone: Phone, label: string | RegExp, habit: Habit) {
  await phone.tap(label);
  if (habit !== 'twice') return;
  const again = phone.buttons().find((button) => (typeof label === 'string' ? button === label : label.test(button)));
  if (again) await phone.tapNow(again);
}

const row = (id: string) => database('SELECT * FROM orders WHERE id = $1', [id])[0];

async function until(phone: Phone, done: () => boolean) {
  await phone.until(done, 'for the server');
}

/** Ann behind a good connection or a slow one, Ben likewise, and a paid gig. */
async function gig(actor: 'Ann' | 'Ben', os: 'ios' | 'android') {
  const spot = somewhere();
  const [ann, ben] = (['Ann', 'Ben'] as const).map((name) =>
    watched(phoneFor(name, name === actor ? network : undefined, name === actor ? os : 'ios')),
  );
  await newcomer(ann, spot);
  await newcomer(ben, spot);
  await setUpPayouts(ben);
  const id = await paidGig(ann, 'Carry a box');
  return { ann, ben, id };
}

interface GigButton {
  button: string | RegExp;
  actor: 'Ann' | 'Ben';
  /** What happened before, as requests of Ann ('a') and Ben ('b'). */
  before: Array<['a' | 'b', string]>;
  dialog: [string, string];
  /** What the one who tapped is told, if anything. */
  told?: string;
  done: (order: Record<string, any>) => boolean;
  /** What the gig's page says afterwards, to the one who tapped and to the other. */
  shows: [string | RegExp, string | RegExp];
}

const accepted: GigButton['before'] = [['b', 'accept']];
const BUTTONS: Record<string, GigButton> = {
  accept: {
    button: /^Accept for \$/,
    actor: 'Ben',
    before: [],
    dialog: ['Accept this gig?', 'Accept'],
    told: 'Gig accepted',
    done: (o) => o.status === 'ACCEPTED',
    shows: ['In progress', 'In progress'],
  },
  'mark as done': {
    button: 'Mark as done',
    actor: 'Ben',
    before: accepted,
    dialog: ['Work finished?', 'Mark as done'],
    done: (o) => !!o.doneAt,
    shows: ['Waiting for confirmation', 'Is the work done?'],
  },
  confirm: {
    button: "Confirm it's done",
    actor: 'Ann',
    before: accepted,
    dialog: ['Is the work done?', 'Complete'],
    told: 'Gig completed',
    done: (o) => o.status === 'COMPLETED',
    shows: ['Completed', 'Completed'],
  },
  'report a problem': {
    button: 'Report a problem',
    actor: 'Ann',
    before: [...accepted, ['b', 'mark-done']],
    dialog: ['Report a problem?', 'Report problem'],
    done: (o) => !!o.disputedAt,
    shows: [/on hold/, /on hold/],
  },
  'ask to cancel': {
    button: 'Cancel gig',
    actor: 'Ann',
    before: accepted,
    dialog: ['Cancel this gig?', 'Cancel gig'],
    told: 'Cancellation requested',
    done: (o) => !!o.cancelRequestedAt && o.status === 'ACCEPTED',
    shows: [/^Waiting for your helper/, 'Agree to cancel'],
  },
  agree: {
    button: 'Agree to cancel',
    actor: 'Ben',
    before: [...accepted, ['a', 'cancel']],
    dialog: ['Agree to cancel?', 'Agree'],
    done: (o) => o.status === 'CANCELLED' && o.paymentStatus === 'REFUNDED',
    shows: ['Cancelled', 'Cancelled'],
  },
  decline: {
    button: 'Decline',
    actor: 'Ben',
    before: [...accepted, ['a', 'cancel']],
    dialog: ['Decline cancellation?', 'Decline'],
    done: (o) => !!o.cancelDeclinedAt && o.status === 'ACCEPTED',
    shows: ['In progress', 'In progress'],
  },
  'cancel a paid gig': {
    button: 'Cancel gig',
    actor: 'Ann',
    before: [],
    dialog: ['Cancel this gig?', 'Cancel gig'],
    told: 'Gig cancelled',
    done: (o) => o.status === 'CANCELLED' && o.paymentStatus === 'REFUNDED',
    shows: ['Cancelled', 'Cancelled'],
  },
};

describe.each(Object.entries(BUTTONS))('%s', (name, the) => {
  // Back is pressed on an iPhone for one button and on an Android phone for the next
  const os = Object.keys(BUTTONS).indexOf(name) % 2 ? 'android' : 'ios';
  test.each(HABITS.filter(([habit, on]) => habit !== 'back' || on === os))('%s (%s)', async (habit, os) => {
    const { ann, ben, id } = await gig(the.actor, os);
    for (const [who, action] of the.before) {
      await (who === 'a' ? ann : ben).call('post', action === 'cancel' ? `/orders/${id}/cancel` : `/orders/${id}/${action}`);
    }
    const [me, other] = the.actor === 'Ann' ? [ann, ben] : [ben, ann];
    // The other one first: a gig nobody has taken yet is only in the list
    if (me === ben && !the.before.length) await openNearbyGig(ben, 'Carry a box');
    else await openMyGig(me, 'Carry a box', me === ann ? 'Posted' : 'Helping');
    if (other === ann) await openMyGig(ann, 'Carry a box');
    else if (the.before.length) await openMyGig(ben, 'Carry a box', 'Helping');
    else await openNearbyGig(ben, 'Carry a box');
    for (const titles of [shown.get(me)!, shown.get(other)!]) titles.length = 0;
    me.device.dialogs.length = other.device.dialogs.length = 0;

    network.delayMs = SLOW_MS;
    await press(me, the.button, habit);
    await me.answer(...the.dialog);
    if (habit === 'away') await me.leaveAndReturn();
    if (habit === 'back') await goBack(me);

    await until(me, () => the.done(row(id)));
    await rest(me, 20);
    // Said once, and by name once they have left the gig
    expect(shown.get(me)!.filter((title) => title !== 'Gig updated')).toEqual(
      [the.dialog[0], the.told].filter(Boolean),
    );
    if (habit === 'back' && the.told) {
      expect(me.device.dialogs.map((dialog) => dialog.message).join()).toContain('About "Carry a box"');
    }
    expect(shown.get(other)!.filter((title) => title !== 'Gig updated')).toEqual([]);
    expect(shown.get(other)!.length).toBeLessThanOrEqual(1);
    me.device.dialogs.length = other.device.dialogs.length = 0;
    network.delayMs = 0;

    if (habit === 'back') {
      // No page came or went by itself: one step back was the list
      expect(me.canGoBack()).toBe(false);
      await openMyGig(me, 'Carry a box', me === ann ? 'Posted' : 'Helping');
    }
    await me.sees(the.shows[0]);
    if (the.before.length || the.actor === 'Ben') return other.sees(the.shows[1]);
    // A passer-by is not told; coming back to a gig that was cancelled says so
    await other.leaveAndReturn();
    await other.answer('No longer available');
    await other.sees('Gigs near you');
  });
});

/** Watch for a while, noting what pops up. */
const only = async (phone: Phone, titles: string[]) => {
  await rest(phone, 20);
  expect(shown.get(phone)).toEqual(titles);
  phone.device.dialogs.length = 0;
  shown.get(phone)!.length = 0;
};

test.each(['ios', 'android'] as const)('back right after signing up, verifying and asking for a code (%s)', async (os) => {
  const ann = watched(phoneFor('Ann', network, os));
  ann.device.location = somewhere();
  await ann.openApp();
  const email = emailFor('Ann', 'example.com');
  await ann.tap('Create account');
  await ann.type('Name', 'Ann');
  await ann.type('Email', email);
  await ann.type('Password', PASSWORD);
  await ann.type('Confirm password', PASSWORD);
  network.delayMs = SLOW_MS;
  await ann.tap('Create account');
  await goBack(ann);
  // The account is made all the same, so the phone must not stay signed out
  await ann.sees('Check your email');
  const code = await mailedCode(email);
  await ann.type('6-digit code', code);
  await press(ann, 'Verify email', 'twice');
  await ann.leaveAndReturn();
  await ann.tap("I'll do this later");
  await ann.sees('Gigs near you');
  // The answer comes to the list: said once, and they stay where they are
  await ann.dialogSays('Email verified');
  await only(ann, ['Email verified']);
  await ann.sees('Gigs near you');
  expect(ann.canGoBack()).toBe(false);
  expect(database('SELECT "emailVerified" FROM users WHERE email = $1', [email])).toEqual([{ emailVerified: true }]);
});

test.each(HABITS)('send a message: %s (%s)', async (habit, os) => {
  const { ann, ben, id } = await gig('Ben', os);
  await ben.call('post', `/orders/${id}/accept`);
  await openMyGig(ann, 'Carry a box');
  await ann.tap('Chat with Ben');
  await openMyGig(ben, 'Carry a box', 'Helping');
  await ben.tap('Chat with Ann');
  await chat(ann, 'Ready?');
  await ben.sees('Ready?');
  network.delayMs = SLOW_MS;
  await ben.type('Type a message', 'On my way');
  await press(ben, 'send', habit);
  if (habit === 'away') await ben.leaveAndReturn();
  if (habit === 'back') await goBack(ben);
  await ann.sees('On my way');
  await rest(ben, 20);
  expect(database('SELECT message FROM chat_messages WHERE "orderId" = $1 AND message = $2', [id, 'On my way'])).toHaveLength(1);
  expect(shown.get(ben)).toEqual([]);
  if (habit === 'back') await ben.tap('Chat with Ann');
  await ben.sees('On my way');
  expect(ben.lines().filter((line) => line === 'On my way')).toHaveLength(1);
});

test.each(HABITS)('block and unblock: %s (%s)', async (habit, os) => {
  const { ann, ben, id } = await gig('Ann', os);
  await ben.call('post', `/orders/${id}/accept`);
  await openMyGig(ann, 'Carry a box');
  await ann.tap('Chat with Ben');
  await ann.tap('Report or block');
  if (await ann.dialogSays('Who is this about?')) await ann.answer('Who is this about?', 'Ben');
  await ann.answer('Options', 'Block user');
  shown.get(ann)!.length = 0;
  const blocks = () => database('SELECT b.* FROM user_blocks b JOIN orders o ON o."requesterId" = b."blockerId" WHERE o.id = $1', [id]);
  network.delayMs = SLOW_MS;
  await ann.answer('Block Ben?', 'Block');
  if (habit === 'away') await ann.leaveAndReturn();
  if (habit === 'back') await goBack(ann);
  await until(ann, () => blocks().length === 1);
  await ann.dialogSays('Blocked');
  await only(ann, ['Blocked']);
  // Blocking leaves the chat, once: the gig is still there, also if they had left already
  await ann.sees('Requester');
  await goBack(ann);
  expect(ann.canGoBack()).toBe(false);
  network.delayMs = 0;

  await ann.tap('Profile');
  await ann.sees('Unblock');
  network.delayMs = SLOW_MS;
  await press(ann, 'Unblock', habit);
  await ann.answer('Unblock Ben?', 'Unblock');
  if (habit === 'away') await ann.leaveAndReturn();
  if (habit === 'back') await ann.tap('Nearby');
  await until(ann, () => blocks().length === 0);
  await only(ann, ['Unblock Ben?']);
  if (habit === 'back') await ann.tap('Profile');
  await ann.doesNotSee('Unblock');
});

test.each(HABITS)('save the profile, change the password, delete the account: %s (%s)', async (habit, os) => {
  const ann = watched(phoneFor('Ann', network, os));
  const email = emailFor('Ann');
  await newcomer(ann, somewhere(), email);
  await ann.tap('Profile');
  await ann.type('Name', 'Annie');
  const meanwhile = async () => {
    if (habit === 'away') await ann.leaveAndReturn();
    if (habit === 'back') await ann.tap('Nearby');
  };
  const name = () => database('SELECT name FROM users WHERE email = $1', [email])[0]?.name;
  network.delayMs = SLOW_MS;
  await press(ann, 'Save changes', habit);
  await meanwhile();
  await until(ann, () => name() === 'Annie');
  await ann.dialogSays('Changes saved');
  await only(ann, ['Changes saved']);

  if (habit === 'back') await ann.tap('Profile');
  await ann.tap('Change password');
  await ann.type('Current password', PASSWORD);
  await ann.type('New password', 'Rainy456day');
  await ann.type('Confirm new password', 'Rainy456day');
  await press(ann, 'Save changes', habit);
  await meanwhile();
  await ann.dialogSays('Changes saved');
  await only(ann, ['Changes saved']);
  if (habit === 'back') await ann.tap('Profile');
  // The new login is the one kept, so the phone is still signed in
  await ann.sees('Delete account');
  await ann.closeApp();
  await ann.openApp();
  await ann.sees('Gigs near you');

  await ann.tap('Profile');
  await press(ann, 'Delete account', habit);
  await ann.answer('Delete account?', 'Delete');
  await meanwhile();
  await ann.sees('New to PinGig?');
  await ann.dialogSays('Account deleted');
  await only(ann, ['Delete account?', 'Account deleted']);
  expect(name()).toBeUndefined();
});

test('the chat menu tapped while the chat is still loading still offers to block', async () => {
  const { ann, ben, id } = await gig('Ann', 'ios');
  await ben.call('post', `/orders/${id}/accept`);
  await openMyGig(ann, 'Carry a box');
  network.delayMs = SLOW_MS;
  await ann.tap('Chat with Ben');
  await ann.tap('Report or block');
  await ann.answer('Options', 'Block user');
  await ann.answer('Block Ben?', 'Cancel');
});
