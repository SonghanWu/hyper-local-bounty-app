/** Several people in one building: gigs on the very same spot, and several on the go at once. */
import type { Phone } from './support';
import {
  accept,
  chat,
  neighbours,
  openMyGig,
  openNearbyGig,
  postGig,
} from './support/people';
import { finishedGig, paidGig, setUpPayouts } from './support/seed';
import { PIN } from './support/pin';

/** The gigs on the screen out of these, as they read from top to bottom. */
const shown = (phone: Phone, titles: string[]) => phone.lines().filter((line) => titles.includes(line));

/** Each row of the list on screen: title, then reward and the last line under it. */
function rows(phone: Phone) {
  const found: Record<string, string> = {};
  for (const node of phone.elements()) {
    if (!node.props.onClick) continue;
    const texts = node.findAll((t) => (t.type as string) === 'Text').map((t) => t.children.join(''));
    if (/^\$\d/.test(texts[0] ?? '')) found[texts[1]] = `${texts[0]} ${texts[texts.length - 1]}`;
  }
  return found;
}

const pins = (phone: Phone) =>
  phone.elements().filter((node) => PIN.test(node.props.accessibilityLabel ?? '') && node.props.onClick);

/** The pin as the app gave it to the map. */
function marker(pin: ReturnType<typeof pins>[number]) {
  let node: typeof pin | null = pin;
  while (node && !node.props.coordinate) node = node.parent;
  return node!.props;
}

/** Where the map was told to draw a pin. */
const spot = (pin: ReturnType<typeof pins>[number]) =>
  `${marker(pin).coordinate.latitude},${marker(pin).coordinate.longitude}`;

async function press(phone: Phone, pin: ReturnType<typeof pins>[number]) {
  marker(pin).onPress();
  await phone.rest();
}

/** Look at the map afresh: it searches again each time the tab opens. */
async function freshMap(phone: Phone, count: number) {
  await phone.tap('Nearby');
  await phone.tap('Map');
  await phone.sees(`${count} gig${count === 1 ? '' : 's'} within 2 km`);
}

async function tapNews(phone: Phone, orderId: string) {
  phone.device.tapNotification(orderId);
  await phone.rest();
}

const messages = (phone: Phone, ...all: string[]) => phone.lines().filter((line) => all.includes(line)).sort();

test('eight gigs on one spot: each opens from the list, and the list stays right while four people change them', async () => {
  const [hana, ann, bea, cleo, dan] = await neighbours('Hana', 'Ann', 'Bea', 'Cleo', 'Dan');
  const posted: Array<[Phone, string, number]> = [
    [ann, 'Water plants', 11],
    [ann, 'Take out bins', 12],
    [bea, 'Feed the cat', 13],
    [bea, 'Carry a box', 14],
    [cleo, 'Fix a shelf', 15],
    [cleo, 'Fetch a parcel', 16],
    [dan, 'Walk the dog', 17],
    [dan, 'Hang curtains', 18],
  ];
  const ids: Record<string, string> = {};
  for (const [owner, title, reward] of posted) ids[title] = await paidGig(owner, title, reward);
  const titles = [...Object.keys(ids), 'Feed two cats'];

  await hana.pullToRefresh();
  for (const [owner, title, reward] of posted) {
    await openNearbyGig(hana, title);
    await hana.sees(owner.owner);
    await hana.sees(`Accept for $${reward}`);
    expect(shown(hana, titles)).toEqual([title]);
    await hana.goBack();
  }
  expect(shown(hana, titles).sort()).toEqual(Object.keys(ids).sort());

  // All at once: one reworded, one cancelled, one taken, one more posted
  await setUpPayouts(dan);
  await Promise.all([
    bea.call('post', `/orders/${ids['Carry a box']}/cancel`),
    cleo.call('post', `/orders/${ids['Fix a shelf']}/cancel`),
    dan.call('post', `/orders/${ids['Water plants']}/accept`),
    ann.call('post', '/orders', { title: 'Never paid for', rewardAmount: 19, ...ann.device.location }),
  ]);
  await bea.call('post', `/orders/${ids['Feed the cat']}/cancel`);
  await paidGig(bea, 'Feed two cats', 21);

  // A row that is out of date says why it can't be had, and the list catches up
  await hana.tap('Fix a shelf');
  await hana.answer("Couldn't load this gig");
  await hana.sees('Gigs near you');
  await hana.pullToRefresh();
  await hana.sees('Feed two cats');
  const left = ['Take out bins', 'Fetch a parcel', 'Walk the dog', 'Hang curtains', 'Feed two cats'];
  expect(shown(hana, [...titles, 'Never paid for']).sort()).toEqual(left.sort());
  await openNearbyGig(hana, 'Feed two cats');
  await hana.sees('Accept for $21');
});

test('gigs posted from the same spot can each be reached from the map', async () => {
  const [hana, ann, bea] = await neighbours('Hana', 'Ann', 'Bea');
  const titles = ['Paint a door', 'Mend a fence', 'Clean an oven', 'Move a desk'];
  // Posted by tapping, so each is placed where its owner's phone is
  await postGig(ann, titles[0]);
  await postGig(ann, titles[1]);
  await postGig(bea, titles[2]);
  await postGig(bea, titles[3]);
  await freshMap(hana, 4);

  // Of pins drawn on exactly the same spot, a finger only ever meets the one on top
  const onTop = new Map(pins(hana).map((pin) => [spot(pin), pin]));
  const reached = new Set<string>();
  for (const pin of onTop.values()) {
    await press(hana, pin);
    shown(hana, titles).forEach((title) => reached.add(title));
  }
  expect([...reached].sort()).toEqual([...titles].sort());
});

test('the card on the map follows its gig: reworded, then taken by someone else', async () => {
  const [hana, ann, bea] = await neighbours('Hana', 'Ann', 'Bea');
  const sofa = await paidGig(ann, 'Lift a sofa', 25);
  await paidGig(ann, 'Sort the post', 10);
  await freshMap(hana, 2);
  for (const pin of pins(hana)) {
    await press(hana, pin);
    if (hana.reads('Lift a sofa')) break;
  }
  await hana.sees('Lift a sofa');

  await openMyGig(ann, 'Lift a sofa');
  await ann.tap('Edit gig');
  await ann.type('What do you need done?', 'Lift two sofas');
  await ann.tap('Save changes');
  await ann.savedChanges();
  await ann.sees('Lift two sofas');
  await freshMap(hana, 2);
  await hana.sees('Lift two sofas');
  expect(hana.reads('Lift a sofa')).toBe(false);

  await setUpPayouts(bea);
  await bea.call('post', `/orders/${sofa}/accept`);
  await freshMap(hana, 1);
  await hana.doesNotSee('Lift two sofas');
  // The other gig at this spot is still on the card
  await hana.sees('Sort the post');
  await hana.tap('Sort the post');
  await hana.sees('Accept for $10');
});

test('four helpers rush a building: one gig each, and everyone’s lists agree', async () => {
  const [ann, ben, cat, dev, eve] = await neighbours('Ann', 'Ben', 'Cat', 'Dev', 'Eve');
  const titles = ['Rush one', 'Rush two', 'Rush three', 'Rush four'];
  for (const title of titles) await paidGig(ann, title);
  const helpers = [ben, cat, dev, eve];
  for (const helper of helpers) await setUpPayouts(helper);
  // Ben and Cat go for the same one
  const wanted = ['Rush one', 'Rush one', 'Rush two', 'Rush three'];
  for (const [i, helper] of helpers.entries()) await openNearbyGig(helper, wanted[i]);
  await Promise.all(
    helpers.map(async (helper) => {
      await helper.tap(/^Accept for \$/);
      await helper.answer('Accept this gig?', 'Accept');
    }),
  );
  await dev.answer('Gig accepted');
  await eve.answer('Gig accepted');
  const [first, second] = [await ben.dialogSays('Gig accepted'), await cat.dialogSays('Gig accepted')];
  expect([first, second].filter(Boolean)).toHaveLength(1);
  const [winner, loser] = first ? [ben, cat] : [cat, ben];
  await winner.answer('Gig accepted');
  await loser.answer('Could not accept this gig');
  await loser.sees('Gigs near you');

  await loser.pullToRefresh();
  for (const gone of titles.slice(0, 3)) await loser.doesNotSee(gone);
  await loser.sees('Rush four');
  expect(shown(loser, titles)).toEqual(['Rush four']);
  await ann.tap('My gigs');
  await ann.sees('Posted (4)');
  await ann.sees('Rush four');
  expect(rows(ann)['Rush one']).toBe('$20 In progress');
  expect(rows(ann)['Rush four']).toBe('$20 Open');
  for (const [title, helper] of [['Rush one', winner], ['Rush two', dev], ['Rush three', eve]] as const) {
    await ann.tap(title);
    await ann.sees(`Chat with ${helper.owner}`);
    await ann.goBack();
  }
});

/** Hal helps three neighbours at once. Returns the people and the gigs' ids. */
async function threeAtOnce() {
  const [hal, ann, bea, cleo] = await neighbours('Hal', 'Ann', 'Bea', 'Cleo');
  await setUpPayouts(hal);
  const gigs = {
    lawn: await paidGig(ann, 'Mow the lawn', 20),
    boxes: await paidGig(bea, 'Move boxes', 30),
    bike: await paidGig(cleo, 'Fix the bike', 50),
  };
  await hal.pullToRefresh();
  for (const title of ['Mow the lawn', 'Move boxes', 'Fix the bike']) {
    await openNearbyGig(hal, title);
    await accept(hal);
    await hal.goBack();
  }
  return { hal, ann, bea, cleo, ...gigs };
}

test('three chats at once: each message and half-written reply stays with its own gig', async () => {
  const { hal, ann, bea, cleo, lawn, boxes, bike } = await threeAtOnce();
  for (const [owner, title] of [[ann, 'Mow the lawn'], [bea, 'Move boxes'], [cleo, 'Fix the bike']] as const) {
    await openMyGig(owner, title);
    await owner.tap('Chat with Hal');
  }
  const said = ['Lawn: gate is open', 'Boxes: second floor', 'Bike: bring a pump', 'Lawn: thanks', 'Boxes: thanks', 'Bike: thanks'];

  await openMyGig(hal, 'Mow the lawn', 'Helping');
  await hal.tap('Chat with Ann');
  // All three write while Hal has one chat open
  await Promise.all([chat(ann, said[0]), chat(bea, said[1]), chat(cleo, said[2])]);
  await hal.sees(said[0]);
  await ann.sees(said[0]);
  await bea.sees(said[1]);
  await cleo.sees(said[2]);
  expect(messages(hal, ...said)).toEqual([said[0]]);
  await hal.type('Type a message', 'half a reply about the lawn');

  // A notification about the boxes takes him straight there
  await tapNews(hal, boxes);
  await hal.sees('Move boxes');
  await hal.tap('Chat with Bea');
  await hal.sees(said[1]);
  expect(messages(hal, ...said)).toEqual([said[1]]);
  expect(hal.reads('half a reply about the lawn')).toBe(false);
  await chat(hal, said[4]);
  await bea.sees(said[4]);

  await tapNews(hal, bike);
  await hal.sees('Fix the bike');
  await hal.tap('Chat with Cleo');
  await hal.sees(said[2]);
  await chat(hal, said[5]);
  await cleo.sees(said[5]);

  await tapNews(hal, lawn);
  await hal.sees('Mow the lawn');
  await hal.tap('Chat with Ann');
  await hal.sees(said[0]);
  await hal.sees('half a reply about the lawn');
  await hal.type('Type a message', said[3]);
  await hal.tap('send');
  await ann.sees(said[3]);
  // His own words come back to him from the server
  await hal.sees(said[3]);

  expect(messages(ann, ...said)).toEqual([said[0], said[3]].sort());
  expect(messages(bea, ...said)).toEqual([said[1], said[4]].sort());
  expect(messages(cleo, ...said)).toEqual([said[2], said[5]].sort());
  expect(messages(hal, ...said)).toEqual([said[0], said[3]].sort());
});

test('three gigs end three ways: each notice, state and payment lands on the right one', async () => {
  const { hal, ann, bea, cleo, lawn, boxes } = await threeAtOnce();
  await openMyGig(ann, 'Mow the lawn');
  await openMyGig(bea, 'Move boxes');
  await openMyGig(cleo, 'Fix the bike');

  // Hal is looking at the lawn while news arrives about the other two
  await openMyGig(hal, 'Mow the lawn', 'Helping');
  await bea.tap('Cancel gig');
  await bea.answer('Cancel this gig?', 'Cancel gig');
  await bea.answer('Cancellation requested');
  await hal.rest();
  expect(hal.device.dialogs).toEqual([]);
  expect(hal.reads('Cancellation requested')).toBe(false);
  expect(hal.hasButton('Agree to cancel')).toBe(false);

  await hal.tap('Mark as done');
  await hal.answer('Work finished?', 'Mark as done');
  await hal.sees('Waiting for confirmation');
  await ann.answer('Gig updated');
  await ann.sees('Is the work done?');
  expect(bea.reads('Is the work done?')).toBe(false);
  expect(cleo.reads('Is the work done?')).toBe(false);

  await tapNews(hal, boxes);
  await hal.sees('Agree to cancel');
  expect(hal.reads('Waiting for confirmation')).toBe(false);
  await hal.tap('Agree to cancel');
  await hal.answer('Agree to cancel?', 'Agree');
  await hal.sees('Cancelled');
  await bea.answer('Gig updated');
  await bea.sees('Cancelled');

  // Ann confirms the lawn while Hal is on the cancelled boxes: no pop-up for him there
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ann.sees('Completed');
  await hal.rest();
  expect(hal.device.dialogs).toEqual([]);
  expect(hal.reads('Completed')).toBe(false);
  await tapNews(hal, lawn);
  await hal.sees('Completed');
  await hal.sees('Mow the lawn');
  await hal.goHome();

  await hal.tap('My gigs');
  await hal.tap('Helping (3)');
  await hal.sees('Mow the lawn');
  for (let i = 0; i < 40 && rows(hal)['Mow the lawn'] !== '$20 Completed'; i++) await hal.rest();
  expect(rows(hal)).toEqual({
    'Mow the lawn': '$20 Completed',
    'Move boxes': '$30 Cancelled',
    'Fix the bike': '$50 In progress',
  });

  // Only the bike still needs him nearby
  hal.device.notified.length = 0;
  hal.device.location = { latitude: hal.device.location.latitude + 0.01, longitude: hal.device.location.longitude };
  await hal.tap('Nearby');
  await hal.toggle('Share my location');
  for (let i = 0; i < 30 && !hal.device.dialogs.length; i++) await hal.rest();
  for (let i = 0; i < 5; i++) await hal.rest();
  expect(hal.device.notified.map((n) => n.body.split(' - ')[0])).toEqual(['"Fix the bike"']);
  expect(hal.device.dialogs).toHaveLength(1);
  await hal.answer('You are far from this gig');

  await hal.tap('Wallet');
  await hal.sees('Earned: Mow the lawn');
  expect(hal.lines().filter((line) => /^(Earned|Paid|Refunded): |^[+−]\$/.test(line))).toEqual([
    'Earned: Mow the lawn',
    '+$17.00',
  ]);
  await bea.goBack();
  await bea.tap('Wallet');
  await bea.sees('Refunded: Move boxes');
  await bea.sees('+$30.00');
  expect(cleo.reads('In progress')).toBe(true);
});

test('a requester with gigs at every stage: counts, tabs and wallet agree on both phones', async () => {
  const [rita, hal, ned] = await neighbours('Rita', 'Hal', 'Ned');
  await setUpPayouts(hal);
  const unpaid = async (title: string, reward: number) =>
    (await rita.call('post', '/orders', { title, rewardAmount: reward, ...rita.device.location })).order.id as string;
  const taken = async (title: string, reward: number) => {
    const id = await paidGig(rita, title, reward);
    await hal.call('post', `/orders/${id}/accept`);
    return id;
  };

  await unpaid('Not paid yet', 11);
  await paidGig(rita, 'Still open', 12);
  await taken('Being done', 13);
  const marked = await taken('Marked done', 14);
  await hal.call('post', `/orders/${marked}/mark-done`);
  await finishedGig(rita, hal, 'All finished', 15);
  const dropped = await paidGig(rita, 'Called off', 16);
  await rita.call('post', `/orders/${dropped}/cancel`);
  const never = await unpaid('Never paid', 17);
  await rita.call('post', `/orders/${never}/cancel`);
  const asked = await taken('Asked to stop', 18);
  await rita.call('post', `/orders/${asked}/cancel`);

  await rita.tap('My gigs');
  await rita.sees('Posted (8)');
  await rita.sees('Helping (0)');
  expect(rows(rita)).toEqual({
    'Not paid yet': '$11 Payment needed',
    'Still open': '$12 Open',
    'Being done': '$13 In progress',
    'Marked done': '$14 In progress',
    'All finished': '$15 Completed',
    'Called off': '$16 Cancelled',
    'Never paid': '$17 Cancelled',
    'Asked to stop': '$18 In progress',
  });

  const money = (phone: Phone) =>
    phone.lines().filter((line) => /^(Earned|Paid|Refunded): |^[+−]\$/.test(line));
  /** Each line of the wallet with its amount, once the newest expected one is there. */
  const history = async (phone: Phone, newest: string) => {
    await phone.tap('Wallet');
    await phone.sees(newest);
    const lines = money(phone);
    return Object.fromEntries(lines.flatMap((line, i) => (/:/.test(line) ? [[line, lines[i + 1]]] : [])));
  };
  expect(await history(rita, 'Paid: Asked to stop')).toEqual({
    'Paid: Still open': '−$12.00',
    'Paid: Being done': '−$13.00',
    'Paid: Marked done': '−$14.00',
    'Paid: All finished': '−$15.00',
    'Paid: Called off': '−$16.00',
    'Refunded: Called off': '+$16.00',
    'Paid: Asked to stop': '−$18.00',
  });
  expect(await history(hal, 'Earned: All finished')).toEqual({ 'Earned: All finished': '+$12.75' });

  // Each line of the wallet opens its own gig, with what that stage allows
  for (const [line, title, can, cannot] of [
    ['Paid: Marked done', 'Marked done', "Confirm it's done", 'Cancel gig'],
    ['Paid: Still open', 'Still open', 'Edit gig', "Confirm it's done"],
    ['Refunded: Called off', 'Called off', 'Back', 'Edit and reopen'],
  ] as const) {
    await rita.tap(new RegExp(`^${line}$`));
    await rita.sees(title);
    await rita.sees('Requester');
    if (can !== 'Back') expect(rita.hasButton(can)).toBe(true);
    expect(rita.hasButton(cannot)).toBe(false);
    await rita.goBack();
  }

  // Everything moves on: she pays, confirms, and Hal agrees to stop
  await openMyGig(rita, 'Not paid yet');
  await rita.tap('Pay $11.00 to publish');
  await rita.answer('Payment received');
  await rita.sees('Open');
  await rita.goBack();
  await rita.tap('Marked done');
  await rita.tap("Confirm it's done");
  await rita.answer('Is the work done?', 'Complete');
  await rita.answer('Gig completed');
  await rita.sees('Completed');
  await rita.goBack();
  await openMyGig(hal, 'Asked to stop', 'Helping');
  await hal.tap('Agree to cancel');
  await hal.answer('Agree to cancel?', 'Agree');
  await hal.sees('Cancelled');
  await hal.goBack();

  await rita.tap('Wallet');
  await rita.sees('Refunded: Asked to stop');
  await rita.sees('Paid: Not paid yet');
  await rita.tap('My gigs');
  await rita.sees('Posted (8)');
  for (let i = 0; i < 40 && rows(rita)['Asked to stop'] !== '$18 Cancelled'; i++) await rita.rest();
  expect(rows(rita)).toMatchObject({
    'Not paid yet': '$11 Open',
    'Marked done': '$14 Completed',
    'Asked to stop': '$18 Cancelled',
  });
  await hal.sees('Helping (4)');
  for (let i = 0; i < 40 && rows(hal)['Marked done'] !== '$14 Completed'; i++) await hal.rest();
  expect(rows(hal)).toEqual({
    'Being done': '$13 In progress',
    'Marked done': '$14 Completed',
    'All finished': '$15 Completed',
    'Asked to stop': '$18 Cancelled',
  });
  expect(await history(hal, 'Earned: Marked done')).toEqual({
    'Earned: All finished': '+$12.75',
    'Earned: Marked done': '+$11.90',
  });

  // A neighbour sees only what is up for grabs
  await ned.pullToRefresh();
  await ned.sees('Still open');
  const all = ['Not paid yet', 'Still open', 'Being done', 'Marked done', 'All finished', 'Called off', 'Never paid', 'Asked to stop'];
  expect(shown(ned, all).sort()).toEqual(['Not paid yet', 'Still open']);
});
