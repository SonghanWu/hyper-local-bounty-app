import { stripeEvent, type Phone } from './support';
import { accept, chat, neighbours, openMyGig, openNearbyGig, postGig } from './support/people';

const PILL: Record<string, string> = {
  PENDING: 'Open',
  ACCEPTED: 'In progress',
  COMPLETED: 'Completed',
  CANCELLED: 'Cancelled',
};

/** What a dialog asks, then back out of it. */
async function question(phone: Phone, button: string, title: string, back: string) {
  await phone.tap(button);
  return (await phone.answer(title, back)).message!;
}

test('while the bank reviews the payment, nothing promises a refund or a payout', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Clear the gutter');
  await openMyGig(ann, 'Clear the gutter');
  await openNearbyGig(ben, 'Clear the gutter');
  await accept(ben);
  await ann.answer('Gig updated');
  await stripeEvent('charge.dispute.created', { id: 'dp_waits', payment_intent: ann.device.lastPayment });
  await ben.answer('Gig updated');
  await ann.answer('Gig updated');
  await ben.sees('Payment on hold');
  await ann.sees('Payment on hold');

  expect(await question(ben, 'Mark as done', 'Work finished?', 'Back')).not.toMatch(/paid automatically/);
  const asks = await question(ann, 'Cancel gig', 'Cancel this gig?', 'Keep it');
  expect(asks).not.toMatch(/you are refunded/);
  expect(asks).toMatch(/Your bank/);

  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ben.answer('Gig updated');
  // The server refuses both of these, so neither question may promise them
  expect(await question(ben, 'Agree to cancel', 'Agree to cancel?', 'Back')).toMatch(/can't be cancelled/);
  await ben.tap('Decline');
  await ben.answer('Decline cancellation?', 'Decline');
  await ann.answer('Gig updated');
  expect(await question(ben, 'Cancel gig', 'Cancel this gig?', 'Keep it')).toMatch(/can't be cancelled/);

  // Dropping out is still possible, and the page then says where the money is
  await ann.goBack();
  await ben.goBack();
  await postGig(ann, 'Wash the van');
  await openMyGig(ann, 'Wash the van');
  await openNearbyGig(ben, 'Wash the van');
  await accept(ben);
  await ann.answer('Gig updated');
  await stripeEvent('charge.dispute.created', { id: 'dp_waits_2', payment_intent: ann.device.lastPayment });
  await ben.answer('Gig updated');
  await ann.answer('Gig updated');
  await ben.sees('Payment on hold');
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  await ann.answer('Gig updated');
  await ann.sees('Cancelled');
  await ann.sees('Payment on hold');
});

/** The page says what the server has, and offers only what fits it. */
async function agrees(phone: Phone, other: Phone, title: string, tab: 'Posted' | 'Helping') {
  const gig = (await phone.myGigs()).find((g) => g.title === title)!;
  await openMyGig(phone, title, tab);
  await phone.sees(PILL[gig.status]);
  const open = gig.status === 'PENDING';
  const active = gig.status === 'ACCEPTED';
  const mine = tab === 'Posted';
  expect([title, phone.hasButton('Edit gig')]).toEqual([title, mine && open]);
  expect([title, phone.hasButton("Confirm it's done")]).toEqual([title, mine && active]);
  expect([title, phone.hasButton('Mark as done')]).toEqual([
    title,
    !mine && active && !gig.doneAt && !gig.cancelRequestedAt,
  ]);
  expect([title, phone.hasButton('Agree to cancel')]).toEqual([
    title,
    !mine && active && !!gig.cancelRequestedAt && !gig.cancelDeclinedAt,
  ]);
  expect([title, !!phone.reads('Problem reported')]).toEqual([title, active && !!gig.disputedAt]);
  expect([title, phone.hasButton(`Chat with ${other.owner}`)]).toEqual([
    title,
    !!gig.helper && (active || gig.status === 'COMPLETED' || !!gig.disputedAt || !!gig.cancelDeclinedAt),
  ]);
  await phone.goBack();
}

async function readAll(phone: Phone) {
  while (phone.device.dialogs.length) await phone.answer(/./);
}

test('a whole day without restarting: every gig page agrees with the server after each step', async () => {
  const [ann, ben, cat] = await neighbours('Ann', 'Ben', 'Cat');
  const helpers: Record<string, Phone> = { 'Mow the lawn': ben, 'Paint the fence': ben, 'Move a sofa': cat };
  const taken: string[] = [];
  const everyPage = async () => {
    for (const [title, helper] of Object.entries(helpers)) {
      await readAll(ann);
      await agrees(ann, helper, title, 'Posted');
      if (!taken.includes(title)) continue;
      await readAll(helper);
      await agrees(helper, ann, title, 'Helping');
    }
  };

  for (const title of Object.keys(helpers)) await postGig(ann, title);
  await everyPage();

  for (const [title, helper] of Object.entries(helpers)) {
    await openNearbyGig(helper, title);
    await accept(helper);
    await helper.goBack();
    taken.push(title);
    await everyPage();
  }

  await openMyGig(ann, 'Move a sofa');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ann.goBack();
  await everyPage();
  await openMyGig(cat, 'Move a sofa', 'Helping');
  await readAll(cat);
  await cat.tap('Agree to cancel');
  await cat.answer('Agree to cancel?', 'Agree');
  await cat.goBack();
  await everyPage();

  await openMyGig(ben, 'Mow the lawn', 'Helping');
  await readAll(ben);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.goBack();
  await everyPage();
  await openMyGig(ann, 'Mow the lawn');
  await readAll(ann);
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ann.goBack();
  await everyPage();

  await openMyGig(ben, 'Paint the fence', 'Helping');
  await readAll(ben);
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.goBack();
  await openMyGig(ann, 'Paint the fence');
  await readAll(ann);
  await ann.tap('Chat with Ben');
  await chat(ann, 'Only half is painted [fake:refund]');
  await ann.sees(/Only half is painted/);
  await ann.goBack();
  await readAll(ann);
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ann.sees(/PinGig reviewed the dispute/);
  await readAll(ann);
  await ann.sees('The dispute is settled');
  await ann.goBack();
  await everyPage();

  await readAll(ann);
  await ann.tap('Wallet');
  await ann.sees('Paid: Mow the lawn');
  await ann.sees('Refunded: Paint the fence');
  await ann.sees('Refunded: Move a sofa');
  await readAll(ben);
  await ben.tap('Wallet');
  await ben.sees('Earned: Mow the lawn');
  await ben.sees('+$17.00');
  await ben.doesNotSee('Earned: Paint the fence');
  await readAll(cat);
  await cat.tap('Wallet');
  await cat.doesNotSee(/Earned:/);
});
