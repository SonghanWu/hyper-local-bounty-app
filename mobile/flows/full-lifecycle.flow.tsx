import { phoneFor, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  fillInGig,
  neighbours,
  openMyGig,
  openNearbyGig,
  postGig,
  signUp,
  somewhere,
} from './support/people';

const ROUNDS = Number(process.env.ROUNDS || 4);

/** One gig from posting to payment, with both people using their own phone. */
async function doOneGig(requester: Phone, helper: Phone, title: string) {
  await postGig(requester, title);
  await openNearbyGig(helper, title);
  await openMyGig(requester, title);
  await accept(helper);

  // The requester is still looking at the gig and is told right away
  await requester.answer('Gig updated');
  await requester.sees(`Chat with ${helper.owner}`);

  await requester.tap(`Chat with ${helper.owner}`);
  await helper.tap(`Chat with ${requester.owner}`);
  await chat(requester, `Where are you, ${helper.owner}?`);
  await helper.sees(`Where are you, ${helper.owner}?`);
  await chat(helper, 'Two minutes away');
  await requester.sees('Two minutes away');
  await requester.goBack();
  await helper.goBack();

  await helper.tap('Mark as done');
  await helper.answer('Work finished?', 'Mark as done');
  await helper.sees('Waiting for confirmation');
  await requester.answer('Gig updated');
  await requester.sees('Is the work done?');
  await requester.tap("Confirm it's done");
  await requester.answer('Is the work done?', 'Complete');
  await requester.answer('Gig completed');
  await requester.sees('Completed');
  await helper.answer('Gig updated');
  await helper.sees('Completed');
  for (const phone of [requester, helper]) {
    for (const gone of [/^Chat with/, 'Mark as done', "Confirm it's done", 'Cancel gig', 'Edit gig']) {
      expect(phone.hasButton(gone)).toBe(false);
    }
  }
  await requester.goBack();
  await helper.goBack();

  await requester.tap('Wallet');
  await requester.sees(`Paid: ${title}`);
  await helper.tap('Wallet');
  await helper.sees(`Earned: ${title}`);
  await helper.sees('+$17.00');
}

test('two strangers sign up with mailed codes and finish a gig', async () => {
  const location = somewhere();
  const [ann, ben] = ['Ann', 'Ben'].map(phoneFor);
  for (const phone of [ann, ben]) {
    phone.device.location = location;
    await phone.openApp();
    await signUp(phone, emailFor(phone.owner, 'example.com'));
    await phone.sees('Gigs near you');
  }
  await doOneGig(ann, ben, 'Carry a couch');
});

test(`the same two people do ${ROUNDS} gigs in a row, taking turns, without restarting the app`, async () => {
  const [cat, dan] = await neighbours('Cat', 'Dan');
  for (let round = 1; round <= ROUNDS; round++) {
    const [requester, helper] = round % 2 ? [cat, dan] : [dan, cat];
    await doOneGig(requester, helper, `Gig number ${round}`);
  }
  for (const phone of [cat, dan]) {
    await phone.tap('My gigs');
    await phone.sees(`Posted (${phone === cat ? Math.ceil(ROUNDS / 2) : Math.floor(ROUNDS / 2)})`);
    await phone.sees(`Helping (${phone === cat ? Math.floor(ROUNDS / 2) : Math.ceil(ROUNDS / 2)})`);
  }
});

test('closing the payment sheet again and again never blocks posting', async () => {
  const [eve] = await neighbours('Eve');
  eve.device.card = 'cancel';
  for (let i = 1; i <= ROUNDS; i++) {
    await fillInGig(eve, `Unpaid ${i}`);
    await eve.answer('Payment needed');
  }
  eve.device.card = 'decline';
  await fillInGig(eve, 'Declined');
  await eve.answer('Payment needed');
  await eve.answer('Payment failed');
  await postGig(eve, 'Paid at last');

  await openMyGig(eve, 'Unpaid 1');
  await eve.sees('Payment needed');
  await eve.tap('Pay $20.00 to publish');
  await eve.answer('Payment received');
  await eve.sees('Open');
  await eve.goBack();
  await eve.sees(`Posted (${ROUNDS + 2})`);
});
