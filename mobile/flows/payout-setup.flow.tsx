import type { Phone } from './support';
import { neighbours } from './support/people';

async function openWallet(phone: Phone) {
  await phone.tap('Nearby');
  await phone.tap('Wallet');
}

test('payout setup left half way, explained by the help icon, then picked up again', async () => {
  const [ben] = await neighbours('Ben');
  await ben.tap('Wallet');
  await ben.sees('Not set up yet');
  await ben.tap('How payouts work');
  await ben.answer('How payouts work');

  await ben.tap('Set up payouts');
  for (let i = 0; i < 50 && !ben.device.openedLinks.length; i++) await ben.rest();
  // Closed the browser without finishing
  await openWallet(ben);
  await ben.sees('Setup not finished');

  // And goes back to it another day
  ben.device.openedLinks.length = 0;
  await ben.tap('Set up payouts');
  for (let i = 0; i < 50 && !ben.device.openedLinks.length; i++) await ben.rest();
  expect(ben.device.openedLinks[0]).toMatch(/^https:\/\/connect\.stripe\.com\//);
});

// The stand-in Stripe can't report finished details to the wallet, so this
// checks the step before: that the wallet asks again at all
test('coming back from the bank details page, the wallet looks again', async () => {
  const [ben] = await neighbours('Ben');
  await ben.tap('Wallet');
  await ben.sees('Not set up yet');
  await ben.tap('Set up payouts');
  for (let i = 0; i < 50 && !ben.device.openedLinks.length; i++) await ben.rest();
  await ben.leaveAndReturn();
  for (let i = 0; i < 20 && !ben.reads('Setup not finished'); i++) await ben.rest();
  expect(ben.reads('Setup not finished')).toBe(true);
});
