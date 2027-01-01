import { phoneFor, type Phone } from './support';
import { accept, neighbours, openMyGig, openNearbyGig, signUp, somewhere } from './support/people';

const TITLE = 'What do you need done?';
const REWARD = 'Reward in dollars';

/** A shared tester account: posting is free. */
async function tester(name: string, number: number, location: { latitude: number; longitude: number }) {
  const phone = phoneFor(name);
  phone.device.location = { ...location };
  await phone.openApp();
  await signUp(phone, `team+tester${number}@pin-gig.com`);
  await phone.sees('Gigs near you');
  return phone;
}

async function postFree(phone: Phone, title: string) {
  await phone.tap('Post a gig');
  await phone.type(TITLE, title);
  await phone.type(REWARD, '20');
  await phone.tap('Post gig');
  await phone.answer('Gig posted');
}

test('typing odd rewards and titles: each mistake is explained and nothing typed is lost', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await ann.tap('Post a gig');
  await ann.type(TITLE, '     ');
  await ann.type(REWARD, '20');
  await ann.tap('Continue to payment');
  await ann.sees('Give your gig a title.');

  const title = `🛋️ ${'Carry the very heavy couch '.repeat(5)}`.slice(0, 100);
  await ann.type(TITLE, `  ${title}`.slice(0, 100));
  for (const wrong of ['0', '', '1,000', 'twenty', '-15']) {
    await ann.type(REWARD, wrong);
    await ann.tap('Continue to payment');
    await ann.sees('Enter a reward in dollars.');
  }
  for (const [wrong, why] of [
    ['9.99', 'The minimum reward is $10.00'],
    ['200.01', 'The maximum reward is $200.00'],
  ]) {
    await ann.type(REWARD, wrong);
    await ann.tap('Continue to payment');
    expect((await ann.answer('Could not post your gig')).message).toBe(why);
  }

  // Closed half way, a look around, and back to it
  await ann.type(REWARD, ' 10,50 ');
  await ann.tap('Close');
  await ann.tap('My gigs');
  await ann.sees('Posted (0)');
  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  await ann.sees(REWARD);
  expect(ann.reads(' 10,50 ')).toBe(true);
  expect(ann.reads(`  ${title}`.slice(0, 100))).toBe(true);
  await ann.tap('Continue to payment', { times: 2 });
  await ann.answer('Gig posted');
  expect(ann.device.dialogs).toEqual([]);
  expect(ann.device.sheetsShown).toBe(1);
  const gigs = await ann.myGigs();
  expect(gigs.map((gig) => [gig.title, Number(gig.rewardAmount)])).toEqual([[`  ${title}`.slice(0, 100).trim(), 10.5]]);

  await openNearbyGig(ben, gigs[0].title);
  await ben.sees('$10.50');
  await ben.sees('Accept for $10.50');
});

test('backing out of payment, rewording, a declined card, then paying: one gig, with the new words', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  ann.device.card = 'cancel';
  await ann.tap('Post a gig');
  await ann.type(TITLE, 'Wsah my car');
  await ann.type(REWARD, '30');
  await ann.tap('Continue to payment');
  await ann.answer('Payment needed');
  await openMyGig(ann, 'Wsah my car');

  // Edit, think better of it, and start the edit again
  await ann.tap('Edit gig');
  await ann.type(TITLE, 'Something else entirely');
  await ann.tap('Close');
  await ann.tap('Edit gig');
  await ann.sees('Wsah my car');
  await ann.type(TITLE, 'Wash my car 🚗');
  await ann.tap('Save changes', { times: 2 });
  await ann.sees('Wash my car 🚗');

  ann.device.card = 'decline';
  await ann.tap('Pay $30.00 to publish');
  await ann.answer('Payment failed');
  await ann.tap('Edit gig');
  await ann.type('Details (optional)', 'The blue one');
  await ann.tap('Save changes');
  await ann.savedChanges();
  await ann.sees('The blue one');
  await ben.pullToRefresh();
  await ben.sees(/^No gigs within/);

  ann.device.card = 'pay';
  await ann.tap('Pay $30.00 to publish', { times: 2 });
  await ann.answer('Payment received');
  expect(ann.device.dialogs).toEqual([]);
  expect(ann.device.sheetsShown).toBe(3);
  await ann.sees('Open');

  await openNearbyGig(ben, 'Wash my car 🚗');
  await ben.sees('The blue one');
  await ann.tap('Edit gig');
  await ann.type(TITLE, 'Wash both cars');
  await ann.tap('Save changes');
  await ann.savedChanges();
  await ann.sees('Wash both cars');
  // Ben still has the old page up: he is told, reads it again, and takes it
  await ben.tap(/^Accept for/);
  await ben.answer('Accept this gig?', 'Accept');
  await ben.answer('Could not accept this gig');
  await ben.sees('Wash both cars');
  await accept(ben);
  await ann.answer('Gig updated');
  await ann.goBack();
  await ann.tap('Wallet');
  await ann.sees('Paid: Wash both cars');
  expect(ann.lines().filter((line) => /^[+−]\$/.test(line))).toEqual(['−$30.00']);
});

// Demo accounts are what app reviewers and testers use
test('a tester changes the reward on an open gig, which the form lets them type', async () => {
  const spot = somewhere();
  const tia = await tester('Tia', 701, spot);
  const uma = await tester('Uma', 702, spot);
  await postFree(tia, 'Demo errand');
  await openNearbyGig(uma, 'Demo errand');
  await openMyGig(tia, 'Demo errand');
  await tia.tap('Edit gig');
  await tia.type(REWARD, '25');
  await tia.tap('Save changes');
  await tia.savedChanges();
  expect(tia.device.dialogs).toEqual([]);
  await tia.sees('$25');
});

test('a tester cancels a gig and reopens it, as the page offers', async () => {
  const spot = somewhere();
  const vic = await tester('Vic', 703, spot);
  const wim = await tester('Wim', 704, spot);
  await postFree(vic, 'Second thoughts');
  await openMyGig(vic, 'Second thoughts');
  await vic.tap('Cancel gig');
  await vic.answer('Cancel this gig?', 'Cancel gig');
  await vic.answer('Gig cancelled');
  await vic.tap('Edit and reopen');
  await vic.sees('Saving opens this gig again for helpers.');
  await vic.tap('Save changes');
  await vic.savedChanges();
  expect(vic.device.dialogs).toEqual([]);
  await vic.sees('Open');
  await openNearbyGig(wim, 'Second thoughts');
});
