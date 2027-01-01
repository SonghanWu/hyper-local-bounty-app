/**
 * A gig that ends, or changes hands, while someone sits in its chat: the chat
 * must say so without being left, and both phones and the books must agree.
 */
import { database, Network, phoneFor, type Phone } from './support';
import { accept, chat, neighbours, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';

const CLOSED = 'This gig was cancelled, so nobody can write here anymore.';

const canWrite = (phone: Phone) => phone.elements().some((n) => n.props.placeholder === 'Type a message');

/** What the database has for this person's gig of this title. Other files have an Ann with the same gig. */
async function gig(title: string, requester: Phone) {
  const { id } = (await requester.myGigs()).find((mine) => mine.title === title)!;
  return database(
    'SELECT o.status, o."paymentStatus", h.name AS helper FROM orders o LEFT JOIN users h ON h.id = o."helperId" WHERE o.id = $1',
    [id],
  )[0];
}

/** Both on the gig's page, talked a little, and back. */
async function start(requester: Phone, helper: Phone, title: string, reward = '20') {
  await requester.goHome();
  await helper.goHome();
  await postGig(requester, title, reward);
  await openNearbyGig(helper, title);
  await openMyGig(requester, title);
  await accept(helper);
  await requester.answer('Gig updated');
  await requester.sees(`Chat with ${helper.owner}`);
}

async function openChats(requester: Phone, helper: Phone) {
  await requester.tap(`Chat with ${helper.owner}`);
  await helper.tap(`Chat with ${requester.owner}`);
}

async function asksToCancel(requester: Phone) {
  await requester.tap('Cancel gig');
  await requester.answer('Cancel this gig?', 'Cancel gig');
  await requester.answer('Cancellation requested');
}

async function money(phone: Phone, expected: string[]) {
  await phone.goHome();
  await phone.tap('Wallet');
  for (const row of expected) await phone.sees(row.split(' | ')[0]);
  const lines = phone.lines();
  const rows = lines.flatMap((line, i) =>
    /^(Paid|Earned|Refunded)[^:]*:/.test(line) ? [`${line} | ${lines.slice(i).find((l) => /^[−+]\$/.test(l))}`] : [],
  );
  expect(rows.sort()).toEqual([...expected].sort());
}

test('the helper agrees to cancel while the requester is in the middle of typing', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await start(ann, ben, 'Walk the dog');
  await asksToCancel(ann);
  await ben.answer('Gig updated');
  await ann.tap('Chat with Ben');
  await ann.type('Type a message', 'One more thing');

  await ben.tap('Agree to cancel');
  await ben.answer('Agree to cancel?', 'Agree');
  await ben.sees('Cancelled');

  await ann.answer('Gig updated');
  await ann.sees(CLOSED);
  expect(canWrite(ann)).toBe(false);
  await ann.goBack();
  await ann.sees('Cancelled');
  expect(ann.hasButton('Chat with Ben')).toBe(false);
  expect(ben.hasButton('Chat with Ann')).toBe(false);
  expect(await gig('Walk the dog', ann)).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED' });
  await money(ann, ['Paid: Walk the dog | −$20.00', 'Refunded: Walk the dog | +$20.00']);
  await money(ben, []);
});

test('the helper gives up a disputed gig while both chats are open to it', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await start(ann, ben, 'Fix the gate');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.answer('Gig updated');
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ann.sees('Problem reported');
  await ben.answer('Gig updated');
  await openChats(ann, ben);
  await chat(ben, 'You know what, keep your money');
  await ann.sees('You know what, keep your money');
  await ben.goBack();

  await ben.tap('Cancel gig');
  await ben.answer('Cancel this gig?', 'Cancel gig');
  await ben.answer('Gig cancelled');
  await ann.answer('Gig updated');

  await ann.sees(CLOSED);
  expect(canWrite(ann)).toBe(false);
  // What was said stays readable, for both, also after leaving and returning
  await ann.sees('You know what, keep your money');
  await ann.goBack();
  await ann.tap('Chat with Ben');
  await ann.sees(CLOSED);
  await ben.tap('Chat with Ann');
  await ben.sees(CLOSED);
  await ben.sees('You know what, keep your money');
  expect(await gig('Fix the gate', ann)).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED' });
  await money(ann, ['Paid: Fix the gate | −$20.00', 'Refunded: Fix the gate | +$20.00']);
  await money(ben, []);
});

test('the verdict refunds while both sit in the chat', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await start(ann, ben, 'Mow the lawn');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.answer('Gig updated');
  await openChats(ann, ben);
  await chat(ann, 'Nothing was mown [fake:refund]');
  await ben.sees('Nothing was mown [fake:refund]');
  await ann.goBack();
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ann.tap('Chat with Ben');

  for (const phone of [ann, ben]) {
    await phone.sees(CLOSED);
    while (phone.device.dialogs.length) await phone.answer('Gig updated');
    await phone.sees(CLOSED);
    expect(canWrite(phone)).toBe(false);
  }
  await ben.goBack();
  await ben.sees('Cancelled');
  await ben.sees('The dispute is settled');
  expect(await gig('Mow the lawn', ann)).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED' });
  await money(ann, ['Paid: Mow the lawn | −$20.00', 'Refunded: Mow the lawn | +$20.00']);
  await money(ben, []);
});

test('the gig is cancelled while the requester is without signal with the chat open', async () => {
  const location = somewhere();
  const network = await Network.start();
  try {
    const ann = await newcomer(phoneFor('Ann', network), location);
    const ben = await newcomer(phoneFor('Ben'), location);
    await start(ann, ben, 'Carry boxes');
    await asksToCancel(ann);
    await ben.answer('Gig updated');
    await ann.tap('Chat with Ben');
    await ann.type('Type a message', 'Are you there?');

    await ann.goTo('background');
    network.cut();
    await ben.tap('Agree to cancel');
    await ben.answer('Agree to cancel?', 'Agree');
    await ben.sees('Cancelled');
    network.restore();
    await ann.goTo('active');

    await ann.sees(CLOSED);
    expect(canWrite(ann)).toBe(false);
    ann.putAway();
    await ann.goBack();
    await ann.sees('Cancelled');
    expect(await gig('Carry boxes', ann)).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED' });
  } finally {
    network.stop();
  }
});

test('the helper drops out under an open chat, a message bounces, and it gets through once they are back', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await start(ann, ben, 'Water the plants');
  await ann.tap('Chat with Ben');
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  await ann.answer('Gig updated');

  await chat(ann, 'Where did you go?');
  expect((await ann.answer('Message not sent')).message).toMatch(/Nobody is helping/);
  await ann.sees('Where did you go?');
  expect(canWrite(ann)).toBe(true);

  await ben.goHome();
  await openNearbyGig(ben, 'Water the plants');
  await accept(ben);
  await ann.answer('Gig updated');
  await ann.tap('send');
  await ben.tap('Chat with Ann');
  await ben.sees('Where did you go?');
  await ann.goBack();
  await ann.sees('In progress');
  await ann.sees('Chat with Ben');
  expect(await gig('Water the plants', ann)).toMatchObject({ status: 'ACCEPTED', paymentStatus: 'PAID', helper: 'Ben' });
  await money(ann, ['Paid: Water the plants | −$20.00']);
});

test('three gigs in both directions end three ways, with trips through the tabs in between', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await start(ann, ben, 'Shovel snow', '30');

  // Ben's own gig for Ann, while he is still on Ann's
  await start(ben, ann, 'Feed the cat', '12');
  await openChats(ben, ann);
  await chat(ben, 'Food is by the door');
  await ann.sees('Food is by the door');
  for (const phone of [ann, ben]) await phone.goBack();

  // Ann asks to cancel hers, Ben declines from his list
  await ann.goHome();
  await openMyGig(ann, 'Shovel snow');
  await asksToCancel(ann);
  while (ben.device.dialogs.length) await ben.answer('Gig updated');
  await ben.goHome();
  await ben.tap('My gigs');
  // The list opens on what Ben posted. His answer is due under the other tab
  await ben.tap('1 gig needs your answer under Helping');
  await ben.sees('The requester wants to cancel: please answer');
  expect(ben.reads(/your answer under/)).toBe(false);
  await ben.tap('Shovel snow');
  await ben.tap('Decline');
  await ben.answer('Decline cancellation?', 'Decline');
  await ben.sees('Cancellation declined');
  await ann.answer('Gig updated');
  await ann.tap('Chat with Ben');
  await chat(ann, 'It melted [fake:refund]');
  await ann.sees(CLOSED);
  while (ann.device.dialogs.length) await ann.answer('Gig updated');
  expect(canWrite(ann)).toBe(false);
  await ben.sees('Cancelled');
  while (ben.device.dialogs.length) await ben.answer('Gig updated');

  // Ben's gig goes through to payment meanwhile
  await ann.goHome();
  await openMyGig(ann, 'Feed the cat', 'Helping');
  await ann.tap('Mark as done');
  await ann.answer('Work finished?', 'Mark as done');
  await ann.sees('Waiting for confirmation');
  await ben.goHome();
  await openMyGig(ben, 'Feed the cat');
  await ben.tap("Confirm it's done");
  await ben.answer('Is the work done?', 'Complete');
  await ben.answer('Gig completed');
  await ben.sees('Completed');
  // Ann is still on her gig's page
  await ann.answer('Gig updated');
  await ann.sees('Completed');

  // And a third, cancelled by agreement while the helper has the chat open
  await start(ann, ben, 'Buy milk', '10');
  await asksToCancel(ann);
  await ben.answer('Gig updated');
  await openChats(ann, ben);
  await chat(ben, 'Fine by me');
  await ann.sees('Fine by me');
  await ben.goBack();
  await ben.tap('Agree to cancel');
  await ben.answer('Agree to cancel?', 'Agree');
  await ann.answer('Gig updated');
  await ann.sees(CLOSED);

  expect(await gig('Shovel snow', ann)).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED' });
  expect(await gig('Feed the cat', ben)).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID_OUT' });
  expect(await gig('Buy milk', ann)).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED' });
  await money(ann, [
    'Paid: Shovel snow | −$30.00',
    'Refunded: Shovel snow | +$30.00',
    'Paid: Buy milk | −$10.00',
    'Refunded: Buy milk | +$10.00',
    'Earned: Feed the cat | +$10.20',
  ]);
  await money(ben, ['Paid: Feed the cat | −$12.00']);
});

test('a verdict for the helper completes the gig and leaves the open chat writable', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await start(ann, ben, 'Clear the gutter');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.answer('Gig updated');
  await openChats(ann, ben);
  await chat(ben, 'It is all clear [fake:payout]');
  await ann.sees('It is all clear [fake:payout]');
  await ann.goBack();
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ann.tap('Chat with Ben');
  await ann.answer('Gig updated');
  // The report, then the verdict, which on Android takes the place of the report if that is still unread
  await ben.until(() => ben.news().some((n) => n.message?.includes('paid')), 'the verdict');
  ben.putAway();

  await chat(ann, 'I disagree');
  await ben.sees('I disagree');
  await chat(ben, 'Sorry to hear that');
  await ann.sees('Sorry to hear that');
  expect(ann.reads(CLOSED)).toBe(false);
  expect(await gig('Clear the gutter', ann)).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID_OUT' });
  await money(ann, ['Paid: Clear the gutter | −$20.00']);
  await money(ben, ['Earned: Clear the gutter | +$17.00']);
});

test('the same two cancel by agreement over and over, taking turns as helper, each time under an open chat', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  const rows = new Map<Phone, string[]>([[ann, []], [ben, []]]);
  for (const [round, [requester, helper]] of [[ann, ben], [ben, ann], [ann, ben]].entries()) {
    const title = `Errand ${round + 1}`;
    await start(requester, helper, title);
    await asksToCancel(requester);
    await helper.answer('Gig updated');
    await openChats(requester, helper);
    await chat(helper, `Round ${round + 1} is off`);
    await requester.sees(`Round ${round + 1} is off`);
    await helper.goBack();
    await requester.goTo('background');
    await helper.tap('Agree to cancel');
    await helper.answer('Agree to cancel?', 'Agree');
    await helper.sees('Cancelled');
    await requester.goTo('active');
    await requester.sees(CLOSED);
    expect(canWrite(requester)).toBe(false);
    requester.putAway();
    expect(await gig(title, requester)).toMatchObject({ status: 'CANCELLED', paymentStatus: 'REFUNDED' });
    rows.get(requester)!.push(`Paid: ${title} | −$20.00`, `Refunded: ${title} | +$20.00`);
  }
  await money(ann, rows.get(ann)!);
  await money(ben, rows.get(ben)!);
});
