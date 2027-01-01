/** Android: the saved login can no longer be decrypted, however often it is read. */
import { Network, phoneFor } from './support';
import { emailFor, logIn, newcomer, somewhere } from './support/people';

let network: Network;
beforeEach(async () => {
  network = await Network.start();
});
afterEach(() => network.stop());

test('a saved login that can never be read: signing in again still works', async () => {
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann', network), somewhere(), email);
  await ann.closeApp();
  ann.device.keychainUnreadable.add('token');
  await ann.openApp();
  await ann.sees('New to PinGig?');
  await ann.tap('Forgot password?');
  await ann.type('Email', email);
  await ann.tap(/Send/);
  await ann.sees(/8-digit code/);
  await ann.goBack();
  await logIn(ann, email, 'not the password');
  await ann.sees(/Wrong|Invalid|incorrect/i);
  await logIn(ann, email);
  await ann.sees('My gigs');
  await ann.closeApp();
  await ann.openApp();
  await ann.sees('My gigs');
});
