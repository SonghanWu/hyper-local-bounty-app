/**
 * A forgotten password and the code in the mail, with what gets in the way:
 * somebody else guessing, a second phone, the app closed to read the mail.
 */
import { database, mailedCode, mailsTo, phoneFor, ServerTrouble, type Phone } from './support';
import { emailFor, logIn, logOut, newcomer, somewhere } from './support/people';

const NEW_PASSWORD = 'Rainy456day';
const household = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250)).join('.')}`;

let home: ServerTrouble;
let elsewhere: ServerTrouble;
beforeEach(async () => {
  [home, elsewhere] = [await ServerTrouble.start(), await ServerTrouble.start()];
  [home.from, elsewhere.from] = [household(), household()];
});
afterEach(async () => {
  await home.stop();
  await elsewhere.stop();
});

/** Someone with an account who is logged out again */
async function member(name: string) {
  const email = emailFor(name);
  const phone = await newcomer(phoneFor(name, home), somewhere(), email);
  await logOut(phone);
  return { phone, email };
}

async function askForCode(phone: Phone, email: string) {
  await phone.tap('Forgot password?');
  await phone.type('Email', email);
  await phone.tap('Send code');
  await phone.sees('8-digit code');
}

async function setPassword(phone: Phone, code: string) {
  await phone.type('8-digit code', code);
  await phone.type('New password', NEW_PASSWORD);
  await phone.tap('Change password');
}

async function getsIn(phone: Phone, email: string) {
  await phone.answer('Password changed');
  await logIn(phone, email, NEW_PASSWORD);
  await phone.sees('Gigs near you');
}

const wrongFor = (code: string) => (code === '00000000' ? '00000001' : '00000000');

test("somebody else guessing at the code doesn't use up the owner's", async () => {
  const { phone, email } = await member('Ola');
  await askForCode(phone, email);
  const code = await mailedCode(email, 8);

  const stranger = phoneFor('Sly', elsewhere);
  for (let i = 0; i < 8; i++) {
    await expect(
      stranger.call('post', '/auth/reset-password', { email, code: wrongFor(code), newPassword: 'Stolen123pw' }),
    ).rejects.toBeTruthy();
  }

  await setPassword(phone, code);
  await getsIn(phone, email);
});

test('the app is closed to read the mail: asking again keeps that code, pasted with spaces', async () => {
  const { phone, email } = await member('Pia');
  await askForCode(phone, email);
  const code = await mailedCode(email, 8);
  await phone.closeApp();
  await phone.openApp();

  const mails = mailsTo(email);
  await askForCode(phone, email.toUpperCase());
  expect(mailsTo(email)).toEqual(mails);
  await phone.paste('8-digit code', `  ${code.slice(0, 4)} ${code.slice(4)}\n`);
  await phone.type('New password', NEW_PASSWORD);
  await phone.tap('Change password');
  await getsIn(phone, email);
});

test('two phones resetting at once: one code, and it works once', async () => {
  const { phone, email } = await member('Quin');
  const other = phoneFor('Quin', elsewhere);
  other.device.location = somewhere();
  await other.openApp();
  await askForCode(phone, email);
  await askForCode(other, email);
  const code = await mailedCode(email, 8);

  await setPassword(phone, code);
  await phone.answer('Password changed');
  await setPassword(other, code);
  await other.sees(/wrong or has expired/);
});

test('the code of the mail before is refused, the newest one works', async () => {
  const { phone, email } = await member('Rae');
  await askForCode(phone, email);
  const old = await mailedCode(email, 8);
  database(`UPDATE users SET "passwordResetSentAt" = "passwordResetSentAt" - interval '2 minutes' WHERE email = $1`, [
    email.toLowerCase(),
  ]);
  const mails = mailsTo(email);
  await phone.tap("Didn't get a code?");
  await phone.tap('Send code');
  await phone.until(() => mailsTo(email) > mails, 'the newer mail');

  await setPassword(phone, old);
  await phone.sees(/wrong or has expired/);
  await setPassword(phone, await mailedCode(email, 8));
  await getsIn(phone, email);
});
