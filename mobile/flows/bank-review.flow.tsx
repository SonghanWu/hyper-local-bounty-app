/**
 * The bank's side of a payment as both people read it: nothing on screen may
 * promise what the server will refuse or no longer does.
 */
import { database, stripeEvent, type Phone } from './support';
import { accept, neighbours, openMyGig, openNearbyGig, postGig } from './support/people';

async function question(phone: Phone, button: string, title: string, back: string) {
  await phone.tap(button);
  return (await phone.answer(title, back)).message!;
}

async function taken(ann: Phone, ben: Phone, title: string) {
  await postGig(ann, title);
  await openMyGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await ann.answer('Gig updated');
}

async function review(ann: Phone, ben: Phone, id: string) {
  await stripeEvent('charge.dispute.created', { id, payment_intent: ann.device.lastPayment });
  await ben.answer('Gig updated');
  await ann.answer('Gig updated');
  // The pages reload by themselves
  await ben.sees('Payment on hold');
  await ann.sees('Payment on hold');
}

test('a problem reported during the review: no release, and no 24 hours', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await taken(ann, ben, 'Rake the leaves');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.answer('Gig updated');
  await review(ann, ben, 'dp_review_1');
  expect(ben.reads(/pause the work/)).toBe(false); // there is none left

  const confirm = await question(ann, "Confirm it's done", 'Payment on hold', 'OK');
  expect(confirm).not.toMatch(/releases the reward/);
  expect(confirm).toMatch(/Your bank/);

  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  const news = (await ben.answer('Gig updated')).message!;
  expect(news).toMatch(/after the bank has decided/);
  expect(news).not.toMatch(/24 hours/);
  await ann.sees('Problem reported');
  await ben.sees('Problem reported');
  for (const phone of [ann, ben]) {
    expect(phone.reads(/PinGig then reviews/)).toBe(false);
    expect(phone.reads(/settles this after .* bank has decided/)).toBe(true);
  }
});

test('after a review that went our way the timeline still says when the work was done', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await taken(ann, ben, 'Sweep the yard');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.answer('Gig updated');
  await review(ann, ben, 'dp_review_3');
  database(
    `UPDATE orders SET "createdAt" = '2026-03-01 15:00', "acceptedAt" = '2026-03-01 16:00', "doneAt" = '2026-03-02 17:00' WHERE title = $1`,
    ['Sweep the yard'],
  );
  await stripeEvent('charge.dispute.closed', { id: 'dp_review_3', payment_intent: ann.device.lastPayment, status: 'won' });
  for (const phone of [ann, ben]) {
    await phone.answer('Gig updated');
    await phone.sees(/Mar 2/);
    // and the full time to confirm again
    await phone.sees(phone === ann ? /Confirm it or report a problem by/ : /you are paid automatically/);
    expect(phone.reads(/has passed|any moment/)).toBe(false);
  }
});

test('a request to cancel left waiting over 48 hours by the review can still be declined', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await taken(ann, ben, 'Fix the gate');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ben.answer('Gig updated');
  await review(ann, ben, 'dp_review_2');
  database(`UPDATE orders SET "cancelRequestedAt" = "cancelRequestedAt" - interval '3 days' WHERE title = $1`, [
    'Fix the gate',
  ]);

  await ben.tap('Decline');
  await ben.answer('Decline cancellation?', 'Decline');
  expect((await ann.answer('Gig updated')).message).toMatch(/after the bank has decided/);
  await ben.sees('Cancellation declined');
  expect(ben.reads(/PinGig then reviews/)).toBe(false);
});

test('a refund that fails: the gig page stops saying the money is back', async () => {
  const [ann] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Sweep the yard');
  await openMyGig(ann, 'Sweep the yard');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');
  await stripeEvent('refund.failed', { payment_intent: ann.device.lastPayment });
  await ann.answer('Gig updated');
  await ann.sees("Your refund didn't reach your card");
  await ann.goBack();
  await ann.sees('My gigs');
  await ann.sees("Your refund didn't reach your card");
});
