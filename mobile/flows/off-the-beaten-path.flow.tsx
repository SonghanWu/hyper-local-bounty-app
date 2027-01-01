/** Buttons and messages that the other days never come across: an empty field, a dead end, a slow bank. */
import { type ReactTestInstance } from 'react-test-renderer';
import { database, mailedCode, Network, phoneFor, stripeEvent, type Phone } from './support';
import { ServerTrouble } from './support/server-trouble';
import { chatIsLive, emailFor, logIn, neighbours, newcomer, openMyGig, postGig } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const running: Array<{ stop(): unknown }> = [];
afterEach(() => running.splice(0).forEach((server) => server.stop()));
async function start<T extends { stop(): unknown }>(server: Promise<T>): Promise<T> {
  running.push(await server);
  return server;
}

const EDIT = { title: 'What do you need done?', details: 'Details (optional)', reward: 'Reward in dollars' };
const settingsOpened = (phone: Phone) => phone.device.openedLinks.filter((link) => /settings/i.test(link)).length;

test('My gigs without signal: "Try again" brings them, and an empty list leads to Nearby', async () => {
  const network = await start(Network.start());
  const ann = await newcomer(phoneFor('Ann', network));
  await paidGig(ann, 'Carry a sofa');
  network.cut();
  await ann.tap('My gigs');
  await ann.sees("Couldn't load your gigs");
  await ann.tap('Try again');
  await ann.sees("Couldn't load your gigs");
  network.restore();
  await ann.tap('Try again');
  await ann.sees('Carry a sofa');

  // Later the list stays, also after a look at the empty tab
  network.cut();
  await ann.pullToRefresh();
  await ann.sees("Couldn't refresh. This may be out of date.");
  await ann.tap('Helping (0)');
  await ann.sees("You're not helping with a gig yet");
  await ann.sees("Couldn't refresh. This may be out of date.");
  expect(ann.hasButton('Try again')).toBe(false);
  await ann.tap('Posted (1)');
  await ann.sees('Carry a sofa');
  network.restore();

  const ben = await newcomer(phoneFor('Ben'));
  await ben.tap('My gigs');
  await ben.sees("You haven't posted a gig yet");
  await ben.tap('Go to Nearby');
  await ben.sees('Post a gig');
});

test('"Forgot password" with nothing typed asks for the email, both ways, and sends nothing', async () => {
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann'), undefined, email);
  await ann.tap('Profile');
  await ann.tap('Log out');
  await ann.answer('Log out?', 'Log out');
  await ann.tap('Log in');
  await ann.tap('Forgot password?');
  await ann.tap('Send code');
  await ann.sees('Enter the email of your account.');
  await ann.type('Email', '   ');
  await ann.tap('I have a code');
  await ann.sees('Enter the email of your account.');

  await ann.type('Email', email);
  await ann.tap('Send code');
  await ann.sees(/we sent it an 8-digit code/);
  expect(ann.reads('Enter the email of your account.')).toBe(false);
  await ann.type('8-digit code', await mailedCode(email, 8));
});

test('a name made of spaces is not saved', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await ann.tap('Profile');
  await ann.sees('Delete account');
  await ann.type('Name', '   ');
  await ann.tap('Save changes');
  await ann.answer('Name missing');
  expect((await ann.call('get', '/users/me')).user.name).toBe('Ann');
});

test('a notification about a gig that no longer exists says so and leaves them where they were', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  const id = await paidGig(ann, 'Water the plants');
  database('DELETE FROM orders WHERE id = $1', [id]);
  ann.device.tapNotification(id);
  expect((await ann.answer("Couldn't load this gig")).message).toBe('This gig is no longer available');
  await ann.sees('Post a gig');
});

test('location and notifications refused: both lines open Settings, and go once allowed', async () => {
  const phone = phoneFor('Ann');
  phone.device.notificationsAllowed = false;
  const ann = await newcomer(phone);
  await ann.sees('Notifications are turned off. Allow them in Settings.');
  await ann.tap('Notifications are turned off. Allow them in Settings.');
  expect(settingsOpened(ann)).toBe(1);
  await ann.goTo('background');
  ann.device.notificationsAllowed = true;
  ann.device.locationAllowed = false;
  await ann.goTo('active');
  await ann.doesNotSee(/Notifications are turned off/);
  await ann.sees(/Allow location in Settings/);
  await ann.tap(/Allow location in Settings/);
  expect(settingsOpened(ann)).toBe(2);
  await ann.goTo('background');
  ann.device.locationAllowed = true;
  await ann.goTo('active');
  await ann.doesNotSee(/Allow location in Settings/);
});

test('the prices could not be loaded at the start: opening the form asks again', async () => {
  const trouble = await start(ServerTrouble.start());
  trouble.on(/GET \/payments\/config/, { status: 502, times: 50 });
  const ann = await newcomer(phoneFor('Ann', trouble));
  expect(trouble.hits).toBeGreaterThan(0);
  trouble.calm();
  await ann.tap('Post a gig');
  await ann.sees('Continue to payment');
  await ann.sees(/\$10/);
});

test('Stripe is slow to tell us: "being confirmed", and the gig appears by itself later', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  const charge = ann.device.onPaid;
  let secret = '';
  ann.device.onPaid = (given) => void (secret = given);
  await ann.tap('Post a gig');
  await ann.type(EDIT.title, 'Paint the fence');
  await ann.type(EDIT.reward, '20');
  await ann.tap('Continue to payment');
  const said = await ann.answer('Gig posted');
  expect(said.message).toMatch(/being confirmed/);
  await openMyGig(ann, 'Paint the fence');
  expect(database('SELECT "paymentStatus" FROM orders WHERE title = $1', ['Paint the fence'])[0].paymentStatus).toBe('REQUIRES_PAYMENT');
  // No second payment is asked for meanwhile
  expect(ann.hasButton(/^Pay \$/)).toBe(false);
  ann.device.onPaid = charge;
  charge(secret);
  await ann.doesNotSee(/being confirmed/);
});

test('words of the edit form kept over an expired login: details and reward too', async () => {
  const trouble = await start(ServerTrouble.start());
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann', trouble), undefined, email);
  const { order } = await ann.call('post', '/orders', { title: 'Fix a bike', rewardAmount: 20, ...ann.device.location });
  await openMyGig(ann, 'Fix a bike');
  await ann.tap('Edit gig');
  await ann.type(EDIT.details, 'The chain is off');
  await ann.type(EDIT.title, 'x'.repeat(101));
  await ann.tap('Save changes');
  await ann.sees('Shorten the title by 1 character. The most is 100.');
  await ann.type(EDIT.title, 'Fix a bike');
  await ann.type(EDIT.details, 'y'.repeat(1003));
  await ann.tap('Save changes');
  await ann.sees('Shorten the details by 3 characters. The most is 1000.');
  await ann.type(EDIT.details, 'The chain is off');
  trouble.on(new RegExp(`PUT /orders/${order.id}`), { status: 401 });
  await ann.tap('Save changes');
  await ann.sees('Log in');
  ann.putAway();
  await logIn(ann, email);
  await openMyGig(ann, 'Fix a bike');
  await ann.tap('Edit gig');
  expect(ann.typedIn(EDIT.details)).toBe('The chain is off');
  await ann.tap('Save changes');
  await ann.savedChanges();
  expect((await ann.myGigs())[0].description).toBe('The chain is off');
});

test('two gigs wait for an answer under the other tab, and the line leads there', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  for (const title of ['Walk the dog', 'Feed the cat']) {
    const id = await paidGig(ann, title);
    await ben.call('post', `/orders/${id}/accept`);
    await ann.call('post', `/orders/${id}/cancel`);
  }
  await ben.rest();
  ben.putAway();
  await ben.tap('My gigs');
  await ben.sees('2 gigs need your answer under Helping');
  await ben.tap('2 gigs need your answer under Helping');
  await ben.sees('The requester wants to cancel: please answer');
  ben.putAway();
});

test('the bank returns a part of what was paid for a gig nobody did: the requester reads how much', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await postGig(ann, 'Trim a hedge', '40');
  const payment = ann.device.lastPayment;
  await stripeEvent('charge.dispute.created', { id: 'dp_part_1', payment_intent: payment, amount: 1500 });
  await stripeEvent('charge.dispute.closed', { id: 'dp_part_1', payment_intent: payment, amount: 1500, status: 'lost' });
  await ann.rest();
  ann.putAway();
  await openMyGig(ann, 'Trim a hedge');
  await ann.sees('Your bank returned part of your payment');
  await ann.sees(/^\$15\.00 of \$40\.00 is back/);
  ann.putAway();
});

test('Nearby without signal: the gigs seen before stay, and say that they are old', async () => {
  const network = await start(Network.start());
  const [ann] = await neighbours('Ann');
  const ben = await newcomer(phoneFor('Ben', network), ann.device.location);
  await paidGig(ann, 'Clean the windows');
  await ben.pullToRefresh();
  await ben.sees('Clean the windows');

  const old = "Couldn't refresh. Some of these gigs may be taken.";
  network.cut();
  await ben.pullToRefresh();
  await ben.sees(old);
  await ben.sees('Clean the windows');
  await ben.tap('Wallet');
  await ben.answer("Couldn't load your wallet");
  await ben.tap('Nearby');
  await ben.sees('Clean the windows');
  expect(ben.reads("Couldn't load gigs")).toBe(false);

  // Further away they are of no use
  await ben.walkTo({ ...ann.device.location, latitude: ann.device.location.latitude + 0.05 });
  await ben.pullToRefresh();
  await ben.sees("Couldn't load gigs");
  expect(ben.reads('Clean the windows')).toBe(false);
  expect(ben.reads(old)).toBe(false);

  await ben.walkTo(ann.device.location);
  network.restore();
  await ben.isLive();
  await ben.pullToRefresh();
  await ben.sees('Clean the windows');
  expect(ben.reads(old)).toBe(false);
});

/** WCAG's contrast between two colours, from 1 to 21. */
function contrast(one: string, other: string) {
  const light = (hex: string) => {
    const full = hex.length === 4 ? hex.replace(/[^#]/g, '$&$&') : hex;
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(full.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [low, high] = [light(one), light(other)].sort((a, b) => a - b);
  return (high + 0.05) / (low + 0.05);
}

test('in a chat, who wrote and when can be read as well as the words', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  const id = await paidGig(ann, 'Hang a shelf');
  await ben.call('post', `/orders/${id}/accept`);
  ann.putAway();
  for (const phone of [ann, ben]) {
    await openMyGig(phone, 'Hang a shelf', phone === ann ? 'Posted' : 'Helping');
    await phone.tap(phone === ann ? 'Chat with Ben' : 'Chat with Ann');
    await chatIsLive(phone);
  }
  await ann.until(() => ann.lines().filter((line) => line === 'Hello').length === 2, 'both messages');

  const styleOf = (node: ReactTestInstance | null) => Object.assign({}, ...[node?.props.style].flat(Infinity).filter(Boolean));
  const seen: string[] = [];
  for (const text of ann.elements().filter((node) => (node.type as string) === 'Text')) {
    const words = [text.props.children].flat(Infinity).filter((part) => typeof part === 'string').join('');
    let around = text.parent;
    while (around && !/^#/.test(styleOf(around).backgroundColor ?? '')) around = around.parent;
    const { color, fontSize } = styleOf(text);
    if (!around || !/^#/.test(color ?? '') || !/^(Hello|Ben|\d+:\d\d [AP]M)$/.test(words)) continue;
    seen.push(words.replace(/\d.*/, 'time'));
    expect([words, contrast(color, styleOf(around).backgroundColor) >= 4.5, fontSize >= 12]).toEqual([words, true, true]);
  }
  expect(new Set(seen)).toEqual(new Set(['Hello', 'Ben', 'time']));
});

test('while someone types, the send button and the messages stay the same ones', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  const id = await paidGig(ann, 'Hang a shelf');
  await ben.call('post', `/orders/${id}/accept`);
  ann.putAway();
  await openMyGig(ann, 'Hang a shelf');
  await ann.tap('Chat with Ben');
  await chatIsLive(ann);
  const find = (label: RegExp) => ann.elements().find((node) => label.test(node.props.accessibilityLabel ?? ''))!;
  for (let i = 0; i < 10; i++) await ann.rest();
  const before = [find(/^send$/), find(/^You: Hello/)];
  await ann.type('Type a message', 'On m');
  await ann.type('Type a message', 'On my way');
  // Drawn anew they would be others: a tap under way is lost, and the button fades in again
  expect(find(/^send$/) === before[0]).toBe(true);
  expect(find(/^You: Hello/) === before[1]).toBe(true);
});
