import type { Phone } from './support';
import { accept, neighbours, openMyGig, openNearbyGig, postGig } from './support/people';

/** The wallet's history, newest first, once the tab has caught up. */
async function wallet(phone: Phone, expected: string[]) {
  const read = () => {
    const lines = phone.lines();
    const titles = lines.filter((line) => /^(Paid|Earned|Refunded): /.test(line));
    const amounts = lines.filter((line) => /^[+−]\$/.test(line));
    return titles.map((title, i) => `${title} ${amounts[i]}`);
  };
  await phone.tap('Wallet');
  for (let i = 0; i < 30 && read().join() !== expected.join(); i++) await phone.rest();
  expect(read()).toEqual(expected);
}

async function lists(phone: Phone, posted: number, helping: number) {
  await phone.tap('My gigs');
  await phone.sees(`Posted (${posted})`);
  await phone.sees(`Helping (${helping})`);
}

async function take(helper: Phone, title: string) {
  await openNearbyGig(helper, title);
  await accept(helper);
  await helper.goBack();
}

async function finish(requester: Phone, helper: Phone, title: string) {
  await openMyGig(helper, title, 'Helping');
  await helper.tap('Mark as done');
  await helper.answer('Work finished?', 'Mark as done');
  await helper.sees('Waiting for confirmation');
  await openMyGig(requester, title);
  await requester.tap("Confirm it's done");
  await requester.answer('Is the work done?', 'Complete');
  await requester.answer('Gig completed');
  await requester.sees('Completed');
  await helper.answer('Gig updated');
  await helper.sees('Completed');
  await requester.goBack();
  await helper.goBack();
}

test('a week of helping two neighbours while having a gig of your own', async () => {
  const [hal, ann, bea] = await neighbours('Hal', 'Ann', 'Bea');
  await postGig(ann, 'Mow the lawn', '40');
  await postGig(hal, 'Feed my cat', '15');
  await postGig(bea, 'Move boxes', '25');

  await take(hal, 'Mow the lawn');
  await take(hal, 'Move boxes');
  await take(ann, 'Feed my cat');
  await lists(hal, 1, 2);
  await hal.sees('Ann is your helper');
  await lists(ann, 1, 1);
  await ann.sees('Hal is your helper');
  await wallet(hal, ['Paid: Feed my cat −$15.00']);

  await finish(ann, hal, 'Mow the lawn');
  await wallet(hal, ['Earned: Mow the lawn +$34.00', 'Paid: Feed my cat −$15.00']);
  await wallet(ann, ['Paid: Mow the lawn −$40.00']);

  // Bea's plans change, Hal agrees, and she asks again for another day
  await openMyGig(bea, 'Move boxes');
  await bea.tap('Cancel gig');
  await bea.answer('Cancel this gig?', 'Cancel gig');
  await bea.answer('Cancellation requested');
  await openMyGig(hal, 'Move boxes', 'Helping');
  await hal.tap('Agree to cancel');
  await hal.answer('Agree to cancel?', 'Agree');
  await hal.sees('Cancelled');
  await bea.answer('Gig updated');
  await bea.goBack();
  await hal.goBack();
  await postGig(bea, 'Move boxes on Friday', '25');
  await take(hal, 'Move boxes on Friday');
  await finish(bea, hal, 'Move boxes on Friday');
  await finish(hal, ann, 'Feed my cat');

  await wallet(hal, [
    'Earned: Move boxes on Friday +$21.25',
    'Earned: Mow the lawn +$34.00',
    'Paid: Feed my cat −$15.00',
  ]);
  await wallet(ann, ['Earned: Feed my cat +$12.75', 'Paid: Mow the lawn −$40.00']);
  // The refund is the newest thing that happened to the older gig
  await wallet(bea, [
    'Paid: Move boxes on Friday −$25.00',
    'Refunded: Move boxes +$25.00',
    'Paid: Move boxes −$25.00',
  ]);
  await lists(hal, 1, 3);
  await lists(ann, 1, 1);
  await lists(bea, 2, 0);
  await hal.tap('Nearby');
  await hal.pullToRefresh();
  await hal.sees(/^No gigs within/);
});
