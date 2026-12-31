/** A yes given to a question whose facts had changed while the phone heard nothing of it. */
import { database, phoneFor } from './support';
import { emailFor, openMyGig, PASSWORD, signUp, somewhere } from './support/people';

async function opened(name: string, email: string) {
  const phone = phoneFor(name);
  phone.device.location = somewhere();
  await phone.openApp();
  await signUp(phone, email);
  return phone;
}

test('"Start again" after the email was verified on another phone deletes nothing', async () => {
  const email = emailFor('Ann', 'example.com');
  const ann = phoneFor('Ann');
  ann.device.location = somewhere();
  await ann.openApp();
  await ann.tap('Create account');
  await ann.type('Name', 'Ann');
  await ann.type('Email', email);
  await ann.type('Password', PASSWORD);
  await ann.type('Confirm password', PASSWORD);
  await ann.tap('Create account');
  await ann.tap("I'll do this later");
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'Water my plants');
  await ann.type('Reward in dollars', '10');
  await ann.tap('Continue to payment');
  await ann.answer('Verify your email first', 'Send code');
  await ann.tap('Wrong email address?');
  database('UPDATE users SET "emailVerified" = true WHERE email = $1', [email]);
  await ann.answer('Start again?', 'Start again');
  await ann.answer('Could not start again');
  expect(database('SELECT id FROM users WHERE email = $1 AND "deletedAt" IS NULL', [email])).toHaveLength(1);
  // Off the code screen, with the account
  await ann.sees('Gigs near you');
});

test('saving changes to a free gig cancelled meanwhile does not quietly open it again', async () => {
  const email = 'team+tester931@pin-gig.com';
  const vic = await opened('Vic', email);
  await vic.sees('Gigs near you');
  await vic.tap('Post a gig');
  await vic.type('What do you need done?', 'Move a sofa');
  await vic.type('Reward in dollars', '20');
  await vic.tap('Post gig');
  await vic.answer('Gig posted');
  await openMyGig(vic, 'Move a sofa');
  await vic.tap('Edit gig');
  await vic.type('What do you need done?', 'Move two sofas');
  // By its owner: other files post gigs with the same title
  const mine = '"requesterId" = (SELECT id FROM users WHERE email = $1)';
  const status = () => database(`SELECT status FROM orders WHERE ${mine}`, [email])[0].status;
  database(`UPDATE orders SET status = 'CANCELLED' WHERE ${mine}`, [email]);

  await vic.tap('Save changes');
  await vic.answer('Could not save your changes');
  expect(status()).toBe('CANCELLED');
  // Now the form says what saving does
  await vic.sees('Saving opens this gig again for helpers.');
  await vic.tap('Save changes');
  await vic.savedChanges();
  expect(status()).toBe('PENDING');
});
