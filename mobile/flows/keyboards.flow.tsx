/** Every field and the keyboard it brings up: what the phone may fill in, correct or capitalise, and what its return key says. */
import { phoneFor, type Phone } from './support';
import { emailFor, newcomer, somewhere, logOut } from './support/people';

const fields = (phone: Phone) =>
  Object.fromEntries(
    phone
      .elements()
      .filter((n) => (n.type as string) === 'TextInput')
      .map(({ props: p }) => [
        p.accessibilityLabel,
        [
          p.keyboardType,
          p.autoComplete,
          p.textContentType,
          p.returnKeyType,
          p.secureTextEntry && 'hidden',
          p.autoCapitalize === 'none' && p.autoCorrect === false && 'as typed',
          p.maxLength && `up to ${p.maxLength}`,
          p.editable === false && 'locked',
        ]
          .filter(Boolean)
          .join(', '),
      ]),
  );

const PASSWORD_FIELD = 'hidden, as typed';

test('every field brings up the right keyboard', async () => {
  const ann = phoneFor('Ann');
  ann.device.location = somewhere();
  await ann.openApp();
  await ann.sees('Log in');
  expect(fields(ann)).toEqual({
    'Email or phone': 'email-address, username, username, next, as typed',
    Password: `current-password, password, go, ${PASSWORD_FIELD}`,
  });

  await ann.tap('Forgot password?');
  await ann.sees('Reset your password');
  expect(fields(ann)).toEqual({ Email: 'email-address, email, go, as typed' });
  await ann.type('Email', emailFor('Nobody'));
  await ann.tap('Send code');
  await ann.sees('8-digit code');
  expect(fields(ann)).toEqual({
    '8-digit code': 'number-pad, one-time-code, oneTimeCode',
    'New password': `new-password, newPassword, go, ${PASSWORD_FIELD}`,
  });
  await ann.goBack();

  await ann.tap('Create account');
  await ann.sees('Confirm password');
  expect(fields(ann)).toEqual({
    Name: 'name, name, next, up to 50',
    Email: 'email-address, email, username, next, as typed',
    'Phone (optional)': 'phone-pad, tel, telephoneNumber',
    Password: `new-password, newPassword, next, ${PASSWORD_FIELD}`,
    'Confirm password': `new-password, newPassword, go, ${PASSWORD_FIELD}`,
  });
});

test('every field of someone who is logged in does too', async () => {
  const ben = await newcomer(phoneFor('Ben'));
  // Too much to say is refused in words, rather than cut off
  await ben.tap('Post a gig');
  expect(fields(ben)).toEqual({
    'What do you need done?': '',
    'Details (optional)': '',
    'Reward in dollars': 'decimal-pad',
  });
  await ben.tap('Close');

  await ben.tap('Profile');
  await ben.sees('Save changes');
  expect(fields(ben)).toEqual({ Name: 'name, name, up to 50', Email: 'username, locked' });
  await ben.tap('Change password');
  expect(fields(ben)).toMatchObject({
    'Current password': `current-password, password, ${PASSWORD_FIELD}`,
    'New password': `new-password, newPassword, ${PASSWORD_FIELD}`,
    'Confirm new password': `new-password, newPassword, ${PASSWORD_FIELD}`,
  });
  await logOut(ben);
});
