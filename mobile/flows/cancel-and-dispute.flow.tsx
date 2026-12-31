import { stripeEvent, type Phone } from './support';
import { accept, chat, neighbours, openMyGig, openNearbyGig, postGig } from './support/people';

async function askToCancel(requester: Phone) {
  await requester.tap('Cancel gig');
  await requester.answer('Cancel this gig?', 'Cancel gig');
}

/** Both people looking at a gig that has just been accepted. */
async function startGig(requester: Phone, helper: Phone, title: string) {
  await postGig(requester, title);
  await openMyGig(requester, title);
  await openNearbyGig(helper, title);
  await accept(helper);
  await requester.answer('Gig updated');
  await requester.sees('In progress');
}

async function markDone(requester: Phone, helper: Phone) {
  await helper.tap('Mark as done');
  await helper.answer('Work finished?', 'Mark as done');
  await requester.answer('Gig updated');
}

test('changing your mind: before anyone accepts, with the helper, and against the helper', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');

  await postGig(ann, 'Nobody took it');
  await openNearbyGig(ben, 'Nobody took it');
  await openMyGig(ann, 'Nobody took it');
  await askToCancel(ann);
  await ann.answer('Gig cancelled');
  await ann.sees('Cancelled');
  // Ben's screen still shows the old state, so he can try
  await ben.tap(/^Accept for \$/);
  await ben.answer('Accept this gig?', 'Accept');
  await ben.answer('Could not accept this gig');
  await ben.sees('Gigs near you');
  await ann.goBack();

  await startGig(ann, ben, 'Ben agrees');
  await askToCancel(ann);
  await ann.answer('Cancellation requested');
  await ben.answer('Gig updated');
  await ben.tap('Agree to cancel');
  await ben.answer('Agree to cancel?', 'Agree');
  await ben.sees('Cancelled');
  await ann.answer('Gig updated');
  await ann.sees('Cancelled');
  await ann.goBack();
  await ben.goBack();

  await startGig(ann, ben, 'Ben says no');
  await askToCancel(ann);
  await ann.answer('Cancellation requested');
  await ben.answer('Gig updated');
  await ben.tap('Decline');
  await ben.answer('Decline cancellation?', 'Decline');
  await ann.answer('Gig updated');
  await ann.sees('Cancellation declined');
  expect(ann.hasButton('Cancel gig')).toBe(false);
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ben.answer('Gig updated');
  await ben.sees('Completed');
  await ann.goBack();

  await ann.tap('Wallet');
  await ann.sees('Refunded: Nobody took it');
  await ann.sees('Refunded: Ben agrees');
  await ann.sees('Paid: Ben says no');
  expect(ann.reads('Refunded: Ben says no')).toBe(false);
});

test('a helper drops out and someone else takes over', async () => {
  const [ann, ben, cat] = await neighbours('Ann', 'Ben', 'Cat');
  await startGig(ann, ben, 'Walk the dog');
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  await ann.answer('Gig updated');
  await ann.sees('Open');
  await openNearbyGig(cat, 'Walk the dog');
  await accept(cat);
  await ann.answer('Gig updated');
  await ann.sees('Chat with Cat');
  // Ben can't go on as if he were still the helper
  expect(ben.hasButton('Mark as done')).toBe(false);
  await markDone(ann, cat);
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await cat.answer('Gig updated');
  await cat.goBack();
  await cat.tap('Wallet');
  await cat.sees('Earned: Walk the dog');
  await ben.goBack();
  await ben.tap('Wallet');
  await ben.sees('No payments yet');
});

test('a reported problem is settled from the chat, for either side', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  for (const [title, ruling, ending, history] of [
    ['Half finished', 'refund', 'Cancelled', 'Refunded: Half finished'],
    ['All good really', 'payout', 'Completed', 'Paid: All good really'],
  ]) {
    await startGig(ann, ben, title);
    await ann.tap('Chat with Ben');
    await chat(ann, `This is my side of it [fake:${ruling}]`);
    await ann.sees(/This is my side of it/);
    await ann.goBack();
    await markDone(ann, ben);
    await ann.tap('Report a problem');
    await ann.answer('Report a problem?', 'Report problem');
    await ann.sees('Problem reported');
    await ben.answer('Gig updated');
    for (const phone of [ann, ben]) {
      await phone.sees(/PinGig reviewed the dispute/);
      while (phone.device.dialogs.length) await phone.answer('Gig updated');
      await phone.sees(ending);
      await phone.goBack();
    }
    await ann.tap('Wallet');
    await ann.sees(history);
  }
});

test('a chargeback holds the money until the bank decides', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await startGig(ann, ben, 'Fix the shelf');
  const charge = { id: 'dp_1', payment_intent: ann.device.lastPayment };
  await stripeEvent('charge.dispute.created', charge);
  await ben.answer('Gig updated');
  await ann.answer('Gig updated');
  await markDone(ann, ben);
  await ann.sees('Payment on hold');
  await ben.sees('Payment on hold');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Could not complete this gig');

  await stripeEvent('charge.dispute.closed', { ...charge, status: 'won' });
  expect((await ann.answer('Gig updated')).message).toMatch(/72 hours/);
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ann.doesNotSee('Payment on hold');
  await ann.sees('Completed');
});

test('two helpers tap Accept at the same moment, again and again', async () => {
  const [ann, ben, cat] = await neighbours('Ann', 'Ben', 'Cat');
  for (const helper of [ben, cat]) {
    await postGig(ann, `Warm-up for ${helper.owner}`);
    await openNearbyGig(helper, `Warm-up for ${helper.owner}`);
    await accept(helper);
    await helper.goBack();
  }
  for (let round = 1; round <= 4; round++) {
    const title = `Race ${round}`;
    await postGig(ann, title);
    await Promise.all([ben, cat].map((phone) => openNearbyGig(phone, title)));
    const won = await Promise.all(
      [ben, cat].map(async (phone) => {
        await phone.tap(/^Accept for \$/);
        await phone.answer('Accept this gig?', 'Accept');
        const accepted = await phone.dialogSays('Gig accepted');
        await phone.answer(accepted ? 'Gig accepted' : 'Could not accept this gig');
        // Someone else's gig closes by itself
        if (accepted) await phone.goBack();
        else await phone.sees('Gigs near you');
        return accepted;
      }),
    );
    expect(won.filter(Boolean)).toHaveLength(1);
  }
});
