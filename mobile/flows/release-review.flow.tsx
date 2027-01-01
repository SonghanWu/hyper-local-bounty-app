/**
 * Found reading the whole release in one piece: something remembered from one
 * step that the next step no longer means.
 */
import { AccessibilityInfo } from 'react-native';
import { phoneFor } from './support';
import { Faulty } from './support/faults';
import { emailFor, logOut, newcomer, PASSWORD, somewhere } from './support/people';

const announced = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
let network: Faulty;
beforeEach(async () => {
  network = await Faulty.start();
});
afterEach(() => network.stop());

test('"Send a new code" refused as too soon: a code mail that fails afterwards is still told', async () => {
  const cat = phoneFor('Cat');
  cat.device.location = somewhere();
  await cat.openApp();
  await cat.tap('Create account');
  await cat.type('Name', 'Cat');
  await cat.type('Email', emailFor('slow-unlucky', 'example.org'));
  await cat.type('Password', PASSWORD);
  await cat.type('Confirm password', PASSWORD);
  await cat.tap('Create account');
  await cat.sees(/We sent a 6-digit code/);
  await cat.tap('Send a new code');
  await cat.answer('Could not resend');
  await cat.sees(/We couldn't send a code to/);
  if (cat.device.os === 'ios') expect(announced).toHaveBeenCalledWith(expect.stringMatching(/^We couldn't send a code to/));
});

test('a new code asked for after a lost answer: a wrong one is called wrong', async () => {
  const email = emailFor('Dan');
  const dan = await newcomer(phoneFor('Dan', network), somewhere(), email);
  await logOut(dan);
  await dan.tap('Forgot password?');
  await dan.type('Email', email);
  await dan.tap('Send code');
  await dan.type('8-digit code', '00000000');
  await dan.type('New password', 'Rainy456day');
  network.cut();
  await dan.tap('Change password');
  await dan.sees(/connection/i);
  network.restore();
  await dan.tap("Didn't get a code?");
  await dan.tap('Send code');
  await dan.type('8-digit code', '11111111');
  await dan.tap('Change password');
  await dan.sees(/code/i);
  await dan.doesNotSee(/may already be changed/);
});
