/** The limits that keep gigs moving, as people come across them: nobody takes it, too much to do, and pay, cancel, pay, cancel. */
import { database, phoneFor, type Phone } from './support';
import { fillInGig, neighbours, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const cancel = async (phone: Phone, title: string) => {
  await openMyGig(phone, title);
  await phone.tap('Cancel gig');
  await phone.answer('Cancel this gig?', 'Cancel gig');
  await phone.answer('Gig cancelled');
};

test('nobody takes a gig for 30 days: it is over by itself, with the money back in the wallet, and can be posted again', async () => {
  const [ann] = await neighbours('Ann');
  await postGig(ann, 'Polish the tuba');
  const [{ id }] = database(`SELECT id FROM orders WHERE title = 'Polish the tuba' ORDER BY "createdAt" DESC LIMIT 1`) as any;
  await ann.tap('My gigs');
  await ann.tap('Polish the tuba');
  await ann.sees('Cancel gig');
  database(`UPDATE orders SET "paidAt" = now() at time zone 'utc' - interval '30 days 1 minute' WHERE id = $1`, [id]);
  // The page that is open hears of it
  await ann.until(() => ann.reads('Cancelled') && !ann.hasButton('Cancel gig'), 'for the gig to be over');
  await ann.sees('You were refunded');
  await ann.sees('$20.00 goes back to the card you paid with. Banks usually show it within 5 to 10 business days.');
  await ann.goHome();
  await ann.tap('Wallet');
  await ann.pullToRefresh();
  await ann.sees('Refunded: Polish the tuba');
  await postGig(ann, 'Polish the tuba');
});

test('five gigs to do: the sixth has to wait until one is done', async () => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const ben = await newcomer(phoneFor('Ben', undefined, 'android'), spot);
  await setUpPayouts(ben);
  const ids: string[] = [];
  for (const n of [1, 2, 3, 4, 5]) ids.push(await paidGig(ann, `Carry box ${n}`));
  for (const id of ids) await ben.call('post', `/orders/${id}/accept`);
  await paidGig(ann, 'Carry the sixth');
  await openNearbyGig(ben, 'Carry the sixth');
  await ben.tap(/^Accept for \$/);
  await ben.answer('Accept this gig?', 'Accept');
  await ben.until(() => ben.device.dialogs.length > 0, 'for an answer');
  expect(ben.device.dialogs.map((d) => d.message)).toEqual([
    'You already have 5 gigs to do. Mark one as done, or cancel one, before you accept another.',
  ]);
  await ben.answer('Could not accept this gig');
  await ben.goHome();
  await openMyGig(ben, 'Carry box 1', 'Helping');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.goHome();
  await openNearbyGig(ben, 'Carry the sixth');
  await ben.tap(/^Accept for \$/);
  await ben.answer('Accept this gig?', 'Accept');
  await ben.answer('Gig accepted');
});

test('pays and cancels three times: what they write next is kept, and posted the next day', async () => {
  const [ann] = await neighbours('Ann');
  for (const title of ['Walk the cat', 'Walk the fish', 'Walk the bird']) {
    await postGig(ann, title);
    await cancel(ann, title);
    await ann.goHome();
  }
  await fillInGig(ann, 'Walk the dog');
  await ann.until(() => ann.device.dialogs.length > 0, 'for an answer');
  expect(ann.device.dialogs.map((d) => `${d.title}: ${d.message}`)).toEqual([
    'Could not post your gig: You cancelled 3 paid gigs within a day. You can post again in 24 hours.',
  ]);
  await ann.answer('Could not post your gig');
  database(`UPDATE orders SET "paidCancelAt" = "paidCancelAt" - interval '1 day' WHERE title = 'Walk the cat'`, []);
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  await openMyGig(ann, 'Walk the dog');
});
