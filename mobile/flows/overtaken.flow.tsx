/**
 * The app is still waiting for something (the bank, the server, GPS) when what
 * it was for is over: someone logged out, or a newer answer is in already.
 */
import { database, phoneFor, ServerTrouble, type Phone } from './support';
import { emailFor, fillInGig, logIn, logOut, newcomer, PASSWORD, somewhere } from './support/people';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

async function until(condition: () => boolean, tries = 200) {
  for (let i = 0; i < tries && !condition(); i++) await sleep(50);
  expect(condition()).toBe(true);
}

/** Someone with an account, on a phone of their own that is then put away. */
async function account(name: string, location: ReturnType<typeof somewhere>) {
  const email = emailFor(name);
  const phone = await newcomer(phoneFor(name), location, email);
  await phone.closeApp();
  return email;
}

async function signIn(phone: Phone, email: string) {
  await logIn(phone, email);
  await phone.sees('Gigs near you');
}

const said = (phone: Phone) => phone.device.dialogs.map((d) => `${d.title}: ${d.message}`);

const gigsOf = (email: string) =>
  database('SELECT o.title FROM orders o JOIN users u ON u.id = o."requesterId" WHERE u.email = $1', [email]);

test('logged out while the bank has not said "paid" yet: the next person hears nothing about it', async () => {
  const home = somewhere();
  const bo = await account('Bo', home);
  const phone = await newcomer(phoneFor('Amy'), home);
  // Stripe's webhook is late today
  let paid = false;
  phone.device.onPaid = () => (paid = true);
  await fillInGig(phone, "Amy's private errand");
  await until(() => paid);
  await logOut(phone);
  await signIn(phone, bo);
  // The app gives the webhook 5 seconds, asks once more and then says what it knows
  await sleep(9000);

  expect(said(phone)).toEqual([]);
}, 60_000);

test('logged out between posting a gig and paying for it: the next person hears nothing about it', async () => {
  const home = somewhere();
  const bo = await account('Bo', home);
  const email = emailFor('Amy');
  const phone = await newcomer(phoneFor('Amy'), home, email);
  let ready!: () => void;
  phone.device.notificationsBusy = new Promise((resolve) => (ready = resolve));
  await fillInGig(phone, "Amy's private errand");
  await until(() => gigsOf(email).length === 1);
  await phone.doesNotSee('Continue to payment');
  await logOut(phone);
  await signIn(phone, bo);
  ready();
  await sleep(2500);

  expect(said(phone)).toEqual([]);
  expect(phone.device.sheetsShown).toBe(0);
}, 60_000);

test('a reload asked before "Save" and "Unblock" but answered after them changes nothing back', async () => {
  const home = somewhere();
  const bo = await account('Bo', home);
  const phone = phoneFor('Amy', server);
  await newcomer(phone, home);
  const boId = database('SELECT id FROM users WHERE email = $1', [bo])[0].id as string;
  await phone.call('post', `/users/${boId}/block`);
  await phone.tap('Profile');
  await phone.sees('Blocked people');

  const releases = [server.hold(/^GET \/users\/me$/), server.hold(/^GET \/users\/me\/blocks$/)];
  await phone.leaveAndReturn();
  await until(() => server.hits === 2);
  await phone.type('Name', 'Amy Lee');
  await phone.tap('Save changes');
  await phone.answer('Changes saved');
  await phone.tap('Unblock Bo');
  await phone.answer('Unblock Bo?', 'Unblock');
  await phone.doesNotSee('Blocked people');
  releases.forEach((release) => release());
  await sleep(500);

  const name = phone.elements().find((n) => n.props.accessibilityLabel === 'Name' && n.props.onChangeText)!;
  expect(name.props.value).toBe('Amy Lee');
  expect(phone.reads('Blocked people')).toBe(false);
});

test('the login ends while a new gig is still waiting for GPS: it is not posted as the next person\'s', async () => {
  const home = somewhere();
  const bo = await account('Bo', home);
  const amy = emailFor('Amy');
  const phone = await newcomer(phoneFor('Amy'), home, amy);
  phone.device.gpsMs = 8000;
  const tapped = Date.now();
  await fillInGig(phone, "Amy's slow errand");

  // Their password is changed somewhere else, which ends the login here
  const send = async (method: string, path: string, body: object, token?: string) => {
    const response = await fetch(`${process.env.FLOW_URL}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) },
      body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
    return response.json();
  };
  const { token } = await send('POST', '/auth/login', { identifier: amy, password: PASSWORD });
  await send('PATCH', '/users/me', { currentPassword: PASSWORD, newPassword: 'Rainy456day' }, token);
  await phone.answer('Please log in again');
  phone.device.gpsMs = 0;
  await signIn(phone, bo);
  // Or this would prove nothing
  expect(Date.now() - tapped).toBeLessThan(8000);
  await sleep(9000 - (Date.now() - tapped));

  expect(gigsOf(bo)).toEqual([]);
  expect(said(phone)).toEqual([]);
  expect(phone.device.sheetsShown).toBe(0);
}, 60_000);
