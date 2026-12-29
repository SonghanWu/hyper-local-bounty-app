import { sentToHelper, stripeEvent } from './support';
import { accept, neighbours, openMyGig, openNearbyGig, postGig } from './support/people';

// Rewards with cents, where 15% doesn't come out even
test.each(['12.50', '33.30'])('a $%s gig: the helper is shown what they really get', async (reward) => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, `Odd amount ${reward}`, reward);
  await openNearbyGig(ben, `Odd amount ${reward}`);
  const promised = ben.lines().find((line) => line.startsWith('The helper receives'));
  await accept(ben);
  await ben.goBack();
  await openMyGig(ann, `Odd amount ${reward}`);
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');

  const [{ id }] = await ann.myGigs();
  const sent = await sentToHelper(id);
  await ben.tap('Wallet');
  await ben.sees(`Earned: Odd amount ${reward}`);
  expect({
    onTheGig: promised?.match(/\$[\d.]+/)?.[0],
    inTheWallet: ben.lines().find((line) => line.startsWith('+$'))?.slice(1),
  }).toEqual({ onTheGig: sent, inTheWallet: sent });
});

test('after a chargeback the wallet no longer counts the money as earned, until we win', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Disputed job');
  await openNearbyGig(ben, 'Disputed job');
  await accept(ben);
  await ben.goBack();
  await openMyGig(ann, 'Disputed job');
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  const [{ id, paymentIntentId }] = await ann.myGigs();
  await sentToHelper(id);

  const dispute = { id: `dp_${id}`, payment_intent: paymentIntentId };
  await stripeEvent('charge.dispute.created', dispute);
  await ben.tap('Wallet');
  await ben.sees("Taken back by the requester's bank: Disputed job");
  await stripeEvent('charge.dispute.closed', { ...dispute, status: 'won' });
  await ben.pullToRefresh();
  await ben.doesNotSee("Taken back by the requester's bank: Disputed job");
  await ben.sees('Earned: Disputed job');
});
