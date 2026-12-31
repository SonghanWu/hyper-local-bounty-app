import { phoneFor } from './support';
import {
  doOneGig,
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

test('two strangers sign up with mailed codes and finish a gig', async () => {
  const location = somewhere();
  const [ann, ben] = [phoneFor('Ann'), phoneFor('Ben')];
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
  // Two at once: an iPhone puts the newest on top, Android shows them in the order they came
  const declined = ['Payment needed', 'Payment failed'];
  if (process.env.FLOW_OS === 'android') declined.reverse();
  for (const title of declined) await eve.answer(title);
  await postGig(eve, 'Paid at last');

  await openMyGig(eve, 'Unpaid 1');
  await eve.sees('Payment needed');
  await eve.tap('Pay $20.00 to publish');
  await eve.answer('Payment received');
  await eve.sees('Open');
  await eve.goBack();
  await eve.sees(`Posted (${ROUNDS + 2})`);
});
