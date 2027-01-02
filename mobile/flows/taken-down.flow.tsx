/**
 * The team acts on a report (backend/src/scripts/moderate.ts) while people have
 * the app in their hands. The script is run as the team runs it, in a process of
 * its own, so the server that the phones talk to only learns of it from the
 * database: nothing in its memory hears that anything happened.
 */
import { execFile, execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { promisify } from 'util';
import { database, mailedCode, Network, phoneFor, stripeEvent, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  fillInGig,
  logIn,
  newcomer,
  openMyGig,
  openNearbyGig,
  PASSWORD,
  postGig,
  somewhere,
} from './support/people';
import { finishedGig, paidGig, setUpPayouts } from './support/seed';
import { happenedAt } from './support/time';

const BACKEND = path.resolve(__dirname, '../../backend');
const SUSPENDED = 'This account is suspended. Questions: team@pin-gig.com.';

afterEach(() => fs.rmSync(process.env.FLOW_MONTH_FILE!, { force: true }));

/** node dist/scripts/moderate.js, with pushes written to its output instead of sent. */
function command(args: string[]) {
  const stand = (file: string) => ['-r', path.join(__dirname, 'support', file)];
  return [
    'node',
    [...stand('month-end.js'), ...stand('pushes.js'), 'dist/scripts/moderate.js', ...args],
    // The deadline sweeps are the server's business, not this short-lived process's
    { cwd: BACKEND, env: { ...process.env, TZ: 'UTC', CANCEL_SWEEP_SECONDS: '86400' }, encoding: 'utf8' as const },
  ] as const;
}
const moderate = async (...args: string[]) => (await promisify(execFile)(...command(args))).stdout;

const row = (id: string) => database('SELECT * FROM orders WHERE id = $1', [id])[0];
const person = (id: string) => database('SELECT * FROM users WHERE id = $1', [id])[0];
const money = (id: string) => ({ status: row(id).status, payment: row(id).paymentStatus });
const REFUNDED = { status: 'CANCELLED', payment: 'REFUNDED' };

/** Time for events, pushes and reloads that might be on their way. */
async function aMoment(...phones: Phone[]) {
  for (let i = 0; i < 25; i++) for (const phone of phones) await phone.rest();
}

async function member(name: string, location = somewhere(), network?: Network) {
  const phone = phoneFor(name, network);
  const email = emailFor(name);
  phone.device.pushToken = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
  await newcomer(phone, location, email);
  const { user } = await phone.call('get', '/users/me');
  return { phone, email, id: user.id as string, location };
}

async function pair() {
  const ann = await member('Ann');
  const ben = await member('Ben', ann.location);
  await setUpPayouts(ben.phone);
  return { ann, ben };
}

/** Ann's gig, taken by Ben, each with its page open. */
async function underWay(title: string) {
  const { ann, ben } = await pair();
  await postGig(ann.phone, title);
  await openNearbyGig(ben.phone, title);
  await accept(ben.phone);
  await openMyGig(ann.phone, title);
  const [{ id }] = await ann.phone.myGigs();
  return { ann, ben, id: id as string };
}

async function thrownOut(phone: Phone) {
  await phone.answer('Please log in again');
  await phone.sees('New to PinGig?');
}

async function toldWhy(phone: Phone, email: string) {
  await logIn(phone, email);
  await phone.sees(SUSPENDED);
  expect(phone.hasButton('Nearby')).toBe(false);
}

describe('a gig is removed', () => {
  test('pages and lists open on three phones: each learns the truth at the next step, the money goes back', async () => {
    const { ann, ben } = await pair();
    const cy = await member('Cy', ann.location);
    const id = await paidGig(ann.phone, 'Sell me your password');
    await openMyGig(ann.phone, 'Sell me your password');
    await openNearbyGig(ben.phone, 'Sell me your password');
    await cy.phone.tap('Map');
    await cy.phone.sees('1 gig within 2 km');

    const out = await moderate('remove-gig', id);
    expect(money(id)).toEqual(REFUNDED);
    expect(row(id).stripeRefundId).toBeTruthy();
    expect(out).toMatch(/took down \\?"Sell me your password\\?".*refunded.*team@pin-gig\.com/);

    // The map asks again by itself every ten seconds
    await cy.phone.sees('0 gigs within 2 km');

    await ben.phone.tap(/^Accept for \$/);
    await ben.phone.answer('Accept this gig?', 'Accept');
    await ben.phone.answer('Could not accept this gig');
    await ben.phone.sees('Gigs near you');
    await ben.phone.doesNotSee('Sell me your password');

    await ann.phone.answer('Gig updated');
    await ann.phone.sees('Cancelled');
    for (const gone of ['Cancel gig', 'Edit gig', 'Edit and reopen']) expect(ann.phone.hasButton(gone)).toBe(false);
    await ann.phone.goBack();
    await ann.phone.tap('Wallet');
    await ann.phone.sees('Refunded: Sell me your password');
  });

  test('the page its poster is looking at changes by itself', async () => {
    const { ann } = await pair();
    const id = await paidGig(ann.phone, 'Looked at while removed');
    await openMyGig(ann.phone, 'Looked at while removed');
    await moderate('remove-gig', id);
    await aMoment(ann.phone);
    expect({ cancelled: ann.phone.reads('Cancelled'), offersCancel: ann.phone.hasButton('Cancel gig') }).toEqual({
      cancelled: true,
      offersCancel: false,
    });
  });

  test('tapping the notification about it shows the gig as cancelled', async () => {
    const { ann } = await pair();
    const id = await paidGig(ann.phone, 'Tap to read');
    await openMyGig(ann.phone, 'Tap to read');
    const out = await moderate('remove-gig', id);
    expect(out).toContain(ann.phone.device.pushToken);
    ann.phone.device.tapNotification(id);
    await ann.phone.sees('Cancelled');
    await ann.phone.sees('Taken down by PinGig');
    expect(ann.phone.hasButton('Cancel gig')).toBe(false);
  });

  test('under way with both in the chat: nothing more can be sent or marked, nobody pays or is paid', async () => {
    const { ann, ben, id } = await underWay('Carry a parcel');
    await ann.phone.tap('Chat with Ben');
    await ben.phone.tap('Chat with Ann');
    await chat(ann.phone, 'It is at the door');
    await ben.phone.sees('It is at the door');

    await moderate('remove-gig', id);
    for (const who of [ann, ben]) expect((await who.phone.answer('Gig updated')).message).toContain('took down');
    for (const who of [ann, ben]) {
      await who.phone.sees('This gig was cancelled, so nobody can write here anymore.');
      expect(who.phone.hasButton('send')).toBe(false);
    }
    await ben.phone.goBack();
    // Still the page from before
    if (ben.phone.hasButton('Mark as done')) {
      await ben.phone.tap('Mark as done');
      await ben.phone.answer('Work finished?', 'Mark as done');
      await ben.phone.answer('Could not mark this gig as done');
    }
    await ben.phone.sees('Cancelled');
    expect(money(id)).toEqual(REFUNDED);
    await ben.phone.goBack();
    await ben.phone.tap('Wallet');
    await ben.phone.sees(/No transactions|Wallet/);
    expect(ben.phone.reads(/Earned:/)).toBe(false);
  });
});

describe('an account is suspended while its app is open', () => {
  test('in the chat: they are sent to the login page, and the other hears that the gig is open again', async () => {
    const { ann, ben } = await underWay('Feed the cat');
    await ann.phone.tap('Chat with Ben');
    await ben.phone.tap('Chat with Ann');
    await chat(ben.phone, 'Where is the key?');
    await ann.phone.sees('Where is the key?');

    await moderate('suspend', ben.id);
    expect((await ann.phone.answer('Gig updated')).message).toContain('Your helper dropped out');
    await thrownOut(ben.phone);
    await toldWhy(ben.phone, ben.email);
  });

  test('the owner of a gig under way: the helper hears that nobody reads the chat, finishes alone and is paid', async () => {
    const { ann, ben, id } = await underWay('Water the garden');
    await ben.phone.tap('Chat with Ann');
    await moderate('suspend', ann.id);
    const { message } = await ben.phone.answer('Gig updated');
    expect(message).toContain("Ann can't use PinGig right now");
    await thrownOut(ann.phone);

    await ben.phone.type('Type a message', 'I am at the gate');
    await ben.phone.tap('send');
    expect((await ben.phone.answer('Message not sent')).message).toContain('would not see this message');
    // What they typed is kept for them. Without it, the chat says so before anything is typed
    await ben.phone.type('Type a message', '');
    await ben.phone.goBack();
    await ben.phone.tap('Chat with Ann');
    await ben.phone.sees("They can't use PinGig right now, so no message can be sent.");
    expect(ben.phone.hasButton('send')).toBe(false);
    await ben.phone.goBack();
    await ben.phone.tap('Mark as done');
    await ben.phone.answer('Work finished?', 'Mark as done');
    await ben.phone.sees(/paid automatically|automatically/i);
    expect(money(id)).toEqual({ status: 'ACCEPTED', payment: 'PAID' });
  });

  test('typing a message: it is not sent', async () => {
    const { ben, id } = await underWay('Water the plants');
    await ben.phone.tap('Chat with Ann');
    await ben.phone.type('Type a message', 'Pay me outside the app');
    await moderate('suspend', ben.id);
    await thrownOut(ben.phone);
    expect(database('SELECT * FROM chat_messages WHERE "orderId" = $1', [id])).toEqual([]);
  });

  test('walking with the app open: the server no longer stores where they are', async () => {
    const ben = await member('Ben');
    await ben.phone.toggle('Share my location');
    // Before: walking is what the server hears about
    const north = ben.location.latitude + 0.01;
    await ben.phone.walkTo({ latitude: north, longitude: ben.location.longitude });
    for (let i = 0; i < 100 && Math.abs(person(ben.id).lastLatitude - north) > 1e-4; i++) await ben.phone.rest();
    expect(Number(person(ben.id).lastLatitude)).toBeCloseTo(north, 4);
    await moderate('suspend', ben.id);
    expect(person(ben.id).lastLatitude).toBeNull();
    await ben.phone.walkTo({ latitude: north + 0.01, longitude: ben.location.longitude });
    // Position reports are spaced out
    for (let i = 0; i < 200 && person(ben.id).lastLatitude === null; i++) await ben.phone.rest();
    expect(person(ben.id).lastLatitude).toBeNull();
  });

  test('in the background: coming back ends at the login page, and logging in says why and where to write', async () => {
    const ben = await member('Ben');
    await ben.phone.tap('My gigs');
    await ben.phone.goTo('background');
    await moderate('suspend', ben.email);
    await ben.phone.goTo('active');
    await thrownOut(ben.phone);
    await toldWhy(ben.phone, ben.email);
  });

  test('in airplane mode: nothing untrue while offline, the login page once the signal is back', async () => {
    const network = await Network.start();
    try {
      const ben = await member('Ben', somewhere(), network);
      network.cut();
      await moderate('suspend', ben.id);
      await ben.phone.tap('Wallet');
      await aMoment(ben.phone);
      expect(ben.phone.reads('Please log in again')).toBe(false);
      ben.phone.putAway();
      network.restore();
      await ben.phone.leaveAndReturn();
      await thrownOut(ben.phone);
      await toldWhy(ben.phone, ben.email);
    } finally {
      network.stop();
    }
  });

  test('posting a gig: nothing is posted, no payment sheet', async () => {
    const ann = await member('Ann');
    await ann.phone.tap('Post a gig');
    await ann.phone.type('What do you need done?', 'Never seen');
    await ann.phone.type('Reward in dollars', '20');
    await moderate('suspend', ann.id);
    await ann.phone.tap('Continue to payment');
    await thrownOut(ann.phone);
    expect(ann.phone.device.sheetsShown).toBe(0);
    expect(database('SELECT id FROM orders WHERE "requesterId" = $1', [ann.id])).toEqual([]);
    await toldWhy(ann.phone, ann.email);
  });

  test('on the payment sheet: the gig is cancelled and a payment that still goes through is given back', async () => {
    const ann = await member('Ann');
    const pay = ann.phone.device.onPaid;
    let out = '';
    ann.phone.device.onPaid = (secret) => {
      // Suspended with the sheet open; they press Pay all the same
      out = execFileSync(...command(['suspend', ann.id]));
      pay(secret);
    };
    ann.phone.device.card = 'pay';
    await fillInGig(ann.phone, 'Paid too late');
    await thrownOut(ann.phone);
    expect(out).toMatch(/: cancelled/);
    const [{ id }] = database('SELECT id FROM orders WHERE "requesterId" = $1', [ann.id]);
    for (let i = 0; i < 40 && row(id).paymentStatus !== 'REFUNDED'; i++) await ann.phone.rest();
    expect(money(id)).toEqual(REFUNDED);
    await toldWhy(ann.phone, ann.email);
  });

  test('in the wallet: pulling to refresh ends at the login page', async () => {
    const ben = await member('Ben');
    await ben.phone.tap('Wallet');
    await aMoment(ben.phone);
    await moderate('suspend', ben.id);
    await ben.phone.pullToRefresh();
    await thrownOut(ben.phone);
    await toldWhy(ben.phone, ben.email);
  });

  test('a new password or a second sign-up gets nobody back in', async () => {
    const ann = await member('Ann');
    await moderate('suspend', ann.id);
    await ann.phone.leaveAndReturn();
    await thrownOut(ann.phone);

    await ann.phone.tap('Forgot password?');
    await ann.phone.type('Email', ann.email);
    await ann.phone.tap(/Send/);
    await ann.phone.type(/code/i, await mailedCode(ann.email, 8));
    await ann.phone.type(/New password/i, 'Rainy456day');
    await ann.phone.tap(/Change password|Set|Save|Reset/);
    await ann.phone.answer('Password changed');
    await logIn(ann.phone, ann.email, 'Rainy456day');
    await ann.phone.sees(SUSPENDED);

    await ann.phone.tap('Create account');
    await ann.phone.type('Name', 'Ann again');
    await ann.phone.type('Email', ann.email.toUpperCase());
    await ann.phone.type('Password', PASSWORD);
    await ann.phone.type('Confirm password', PASSWORD);
    await ann.phone.tap('Create account');
    await ann.phone.sees(/already registered/i);
    expect(database('SELECT id FROM users WHERE LOWER(email) = $1', [ann.email.toLowerCase()])).toHaveLength(1);
  });

  test('lifted again: they log in and find their money, gigs and chat, and hear news again', async () => {
    const { ann, ben, id } = await underWay('Rake leaves');
    await ben.phone.tap('Chat with Ann');
    await chat(ben.phone, 'Starting now');
    await ben.phone.goBack();
    await ann.phone.goBack();
    const open = await paidGig(ann.phone, 'Still open');

    await moderate('suspend', ann.id);
    await ann.phone.leaveAndReturn();
    await thrownOut(ann.phone);
    await toldWhy(ann.phone, ann.email);
    await moderate('unsuspend', ann.id);
    await ann.phone.tap('Log in');
    await ann.phone.sees('Gigs near you');

    await openMyGig(ann.phone, 'Rake leaves');
    await ann.phone.tap('Chat with Ben');
    await ann.phone.sees('Starting now');
    await ann.phone.goBack();
    await ann.phone.goBack();
    await ann.phone.tap('Wallet');
    await ann.phone.sees('Paid: Rake leaves');
    await ann.phone.sees('Refunded: Still open');
    expect(money(open)).toEqual(REFUNDED);
    expect(money(id)).toEqual({ status: 'ACCEPTED', payment: 'PAID' });
    for (let i = 0; i < 40 && !person(ann.id).expoPushToken; i++) await ann.phone.rest();
    expect(person(ann.id).expoPushToken).toBe(ann.phone.device.pushToken);
  });
});

describe('a gig under way with a suspended person', () => {
  test('suspended helper: the gig is open again without paying twice, and someone else takes it', async () => {
    const { ann, ben, id } = await underWay('Assemble a bed');
    const cy = await member('Cy', ann.location);
    await setUpPayouts(cy.phone);
    await moderate('suspend', ben.id);
    await ann.phone.answer('Gig updated');
    expect(money(id)).toEqual({ status: 'PENDING', payment: 'PAID' });
    await openNearbyGig(cy.phone, 'Assemble a bed');
    await cy.phone.tap(/^Accept for \$/);
    await cy.phone.answer('Accept this gig?', 'Accept');
    await cy.phone.sees('Mark as done');
    expect(money(id)).toEqual({ status: 'ACCEPTED', payment: 'PAID' });
  });

  test('suspended requester: the helper finishes and is paid after 72 hours', async () => {
    const { ann, ben, id } = await underWay('Paint a gate');
    await moderate('suspend', ann.id);
    await ben.phone.answer('Gig updated');
    await ben.phone.tap('Mark as done');
    await ben.phone.answer('Work finished?', 'Mark as done');
    await ben.phone.sees(/you are paid automatically/);
    happenedAt(id, 'doneAt', new Date(Date.now() - 73 * 3_600_000));
    for (let i = 0; i < 100 && row(id).status !== 'COMPLETED'; i++) await ben.phone.rest();
    expect(money(id)).toEqual({ status: 'COMPLETED', payment: 'PAID_OUT' });
    await ben.phone.answer('Gig updated');
    await ben.phone.sees('Completed automatically');
    await ben.phone.goBack();
    await ben.phone.tap('Wallet');
    await ben.phone.sees('Earned: Paint a gate');
    await ben.phone.sees('+$17.00');
  });

  test('suspended helper with money waiting: the monthly payout still goes to their bank', async () => {
    const { ann, ben } = await pair();
    // Over the $25 that a payout needs
    await finishedGig(ann.phone, ben.phone, 'Wash a car', 40);
    await moderate('suspend', ben.id);
    const month = `20${40 + Math.floor(Math.random() * 50)}-0${1 + Math.floor(Math.random() * 9)}`;
    fs.writeFileSync(process.env.FLOW_MONTH_FILE!, `${month}-01T12:00:00Z`);
    const paid = () => fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8').includes(`$34.00 to helper ${ben.id}`);
    for (let i = 0; i < 100 && !paid(); i++) await ann.phone.rest();
    expect(paid()).toBe(true);
  });
});

test('the team deletes an account whose app is open: the next step ends at the login page, for good', async () => {
  const ann = await member('Ann');
  const id = await paidGig(ann.phone, 'Refund me first');
  await expect(moderate('delete-account', ann.email)).rejects.toThrow(/open gig/);
  await moderate('remove-gig', id);
  await ann.phone.tap('Profile');
  await aMoment(ann.phone);
  await moderate('delete-account', ann.email);
  await ann.phone.tap('My gigs');
  await thrownOut(ann.phone);
  await logIn(ann.phone, ann.email);
  await ann.phone.sees('Wrong email, phone number or password.');
  expect(person(ann.id)).toMatchObject({ email: null, name: 'Deleted user' });
});
