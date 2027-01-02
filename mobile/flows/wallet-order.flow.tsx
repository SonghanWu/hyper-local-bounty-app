/** The wallet's history reads like a diary: what happened last is on top, whichever gig it belongs to. */
import { phoneFor } from './support';
import { newcomer, openMyGig, postGig, somewhere } from './support/people';
import { finishedGig, setUpPayouts } from './support/seed';

test('paid, paid, refunded, earned: the newest is on top, also when it is about the oldest gig', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const ben = await newcomer(phoneFor('Ben'), spot);
  await setUpPayouts(ann);
  await postGig(ann, 'Oil the gate');
  await ann.goHome();
  await postGig(ann, 'Mend the kite');
  await ann.goHome();
  await openMyGig(ann, 'Oil the gate');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');
  await ann.sees('You were refunded');
  await ann.goHome();
  const history = () => ann.lines().filter((line) => /^(Paid|Refunded|Earned): /.test(line));
  await ann.tap('Wallet');
  await ann.sees('Refunded: Oil the gate');
  expect(history()).toEqual(['Refunded: Oil the gate', 'Paid: Mend the kite', 'Paid: Oil the gate']);

  // Money of her own, as a helper, goes in between by its time as well
  await finishedGig(ben, ann, 'Feed the geese', 20);
  await ann.pullToRefresh();
  await ann.sees('Earned: Feed the geese');
  expect(history()).toEqual(['Earned: Feed the geese', 'Refunded: Oil the gate', 'Paid: Mend the kite', 'Paid: Oil the gate']);
});
