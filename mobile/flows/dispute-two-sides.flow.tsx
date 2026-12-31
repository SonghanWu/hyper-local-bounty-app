import type { Phone } from './support';
import { accept, chat, neighbours, openMyGig, openNearbyGig, postGig } from './support/people';

async function startGig(requester: Phone, helper: Phone, title: string) {
  await postGig(requester, title);
  await openMyGig(requester, title);
  await openNearbyGig(helper, title);
  await accept(helper);
  await requester.answer('Gig updated');
}

/** The requester says who they are for in the chat, which the test judge reads. */
async function tellTheJudge(requester: Phone, ruling: 'refund' | 'payout') {
  await requester.tap(/^Chat with/);
  await chat(requester, `My side [fake:${ruling}]`);
  await requester.sees(/My side/);
}

/** The helper leaves the gig for the wallet, where no news pops up. */
async function lookAtWallet(helper: Phone) {
  await helper.goBack();
  await helper.tap('Wallet');
  await helper.sees('No payments yet');
}

async function verdictInChat(requester: Phone, outcome: RegExp) {
  // On Android the verdict can be waiting behind earlier news
  await requester.until(
    () => requester.reads(outcome) || requester.news().some((news) => outcome.test(news.message ?? '')),
    `the verdict ${outcome}`,
  );
  while (requester.device.dialogs.length) await requester.answer('Gig updated');
  await requester.goBack();
}

test('a refund arrives while one is in the chat and the other in the wallet', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await startGig(ann, ben, 'Mow the lawn');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.answer('Gig updated');
  await lookAtWallet(ben);
  await tellTheJudge(ann, 'refund');
  await ann.goBack();
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ann.sees('Problem reported');
  await ann.tap(/^Chat with/);

  await verdictInChat(ann, /refunded the requester/);
  await ann.sees('Cancelled');
  await ann.doesNotSee('Problem reported');
  await ann.goBack();
  await ann.tap('Wallet');
  await ann.sees('Refunded: Mow the lawn');

  await ben.pullToRefresh();
  await ben.sees('No payments yet');
  await openMyGig(ben, 'Mow the lawn', 'Helping');
  await ben.sees('Cancelled');
  await ben.doesNotSee('Problem reported');
});

test('a declined cancellation decided for the helper pays them, finished or not', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await startGig(ann, ben, 'Paint the fence');
  await tellTheJudge(ann, 'payout');
  await ann.goBack();
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ann.tap(/^Chat with/);
  await ben.answer('Gig updated');
  await ben.tap('Decline');
  await ben.answer('Decline cancellation?', 'Decline');
  await ben.sees('Cancellation declined');
  await lookAtWallet(ben);

  await verdictInChat(ann, /paid the helper/);
  await ann.sees('Completed');
  await ann.doesNotSee('Cancellation declined');
  await ben.pullToRefresh();
  await ben.sees('Earned: Paint the fence');
  await ben.sees('+$17.00');
});

// Cancelling now refunds the requester, which the helper has to be told before agreeing
test('a helper who gives up during a dispute is told what it costs', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await startGig(ann, ben, 'Assemble a desk');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.answer('Gig updated');
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ben.answer('Gig updated');
  await ben.sees('Problem reported');
  await ben.tap('Cancel gig');
  const asked = await ben.answer('Cancel this gig?', 'Keep it');
  expect(asked.message).toMatch(/paid|refund/i);
});
