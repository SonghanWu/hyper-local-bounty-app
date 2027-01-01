/** What people type into the account forms, where the phone and the server could disagree. */
import { mailedCode, phoneFor, type Phone } from './support';
import { emailFor, logIn, logOut, newcomer, PASSWORD, somewhere } from './support/people';

async function register(phone: Phone, email: string, password = PASSWORD, number?: string) {
  phone.device.location = { ...somewhere() };
  await phone.openApp();
  await phone.tap('Create account');
  await phone.type('Name', phone.owner);
  await phone.type('Email', email);
  if (number) await phone.type('Phone (optional)', number);
  await phone.type('Password', password);
  await phone.type('Confirm password', password);
  await phone.tap('Create account');
}

/** The keyboard's "go" key, which no loading button stands in the way of. */
function pressGo(phone: Phone, times: number) {
  const field = (phone as any).nodes().find(
    (n: any) => n.props.accessibilityLabel === 'Password' && n.props.onSubmitEditing,
  );
  for (let i = 0; i < times; i++) field.props.onSubmitEditing();
}

test('the go key pressed over and over counts as one try, not a locked account', async () => {
  const email = emailFor('Gus');
  const phone = await newcomer(phoneFor('Gus'), somewhere(), email);
  await logOut(phone);
  await phone.type('Email or phone', email);
  await phone.type('Password', 'Wrong123pass');
  pressGo(phone, 25);
  await phone.sees('Wrong email, phone number or password.');
  await logIn(phone, email);
  await phone.sees('Gigs near you');
});

test('the sign-up code pasted as "123 456" is taken', async () => {
  const email = emailFor('Vera', 'example.org');
  const phone = phoneFor('Vera');
  await register(phone, email);
  await phone.sees('Check your email');
  const code = await mailedCode(email);
  await phone.paste('6-digit code', ` ${code.slice(0, 3)} ${code.slice(3)}\n`);
  await phone.tap('Verify email');
  await phone.answer('Email verified');
  await phone.sees('Gigs near you');
});

test('an address with capitals and a space, and a number with dashes, work at the next login', async () => {
  const email = emailFor('Dana');
  const number = `555-${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;
  const phone = phoneFor('Dana');
  await register(phone, ` ${email.toUpperCase()} `, PASSWORD, number);
  await phone.tap("I'll do this later");
  await logOut(phone);
  await logIn(phone, number.replace('-', ' '));
  await phone.sees('Gigs near you');
  await logOut(phone);
  await logIn(phone, `${email} `);
  await phone.sees('Gigs near you');
});

test('a password of emoji that the phone counts as long enough is refused in plain words', async () => {
  const phone = phoneFor('Emil');
  // 9 UTF-16 units, 6 characters
  await register(phone, emailFor('Emil'), 'Aa1😀😀😀');
  await phone.sees('Password must be at least 8 characters long');
});
