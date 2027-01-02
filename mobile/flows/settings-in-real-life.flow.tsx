/**
 * Profile and settings as people really use them: typing on while a slow save is
 * on its way, a first load that fails, a retry after no signal while another
 * phone moved on, and whether the alert distance decides who hears about a gig.
 */
import fs from 'fs';
import { database, Network, phoneFor, type Phone } from './support';
import { Faulty } from './support/faults';
import {
  accept,
  chat,
  emailFor,
  logIn,
  neighbours,
  newcomer,
  openMyGig,
  openNearbyGig,
  postGig,
  somewhere,
} from './support/people';
import { paidGig } from './support/seed';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(done: () => boolean) {
  for (const end = Date.now() + 10_000; !done() && Date.now() < end; ) await sleep(100);
}

const record = (email: string) =>
  database('SELECT name, "notificationRadius" AS radius FROM users WHERE email = $1', [email])[0];

/** Which of the alert distances is lit up. */
function chosen(phone: Phone) {
  const lit = phone
    .elements()
    .find((n) => n.props.accessibilityRole === 'radio' && n.props.accessibilityState?.checked);
  return lit?.findAll((t) => (t.type as string) === 'Text')[0]?.children.join('');
}

async function shows(phone: Phone, distance: string) {
  for (let i = 0; i < 100 && chosen(phone) !== distance; i++) await phone.rest();
  expect(chosen(phone)).toBe(distance);
}

/** What the fields with these labels hold. */
const field = (phone: Phone, label: string) =>
  phone.elements().find((n) => (n.type as string) === 'TextInput' && n.props.accessibilityLabel === label)?.props.value;

async function save(phone: Phone) {
  await phone.tap('Save changes');
  await phone.answer('Changes saved');
}

async function secondPhone(first: Phone, email: string, password?: string) {
  const phone = phoneFor(first.owner);
  phone.device.location = { ...first.device.location };
  await phone.openApp();
  await logIn(phone, email, password);
  await phone.sees('Gigs near you');
  return phone;
}

/** Someone whose connection answers the next save only after a few seconds. */
async function onSlowLine(run: (ann: Phone, line: Faulty, email: string) => Promise<void>) {
  const line = await Faulty.start();
  try {
    const email = emailFor('Ann');
    const ann = await newcomer(phoneFor('Ann', line), somewhere(), email);
    await ann.tap('Profile');
    await ann.sees(email);
    await run(ann, line, email);
    expect(line.hits).toBeGreaterThan(0);
  } finally {
    line.stop();
  }
}

test('typing on while a slow save is on its way: the newer name and distance stay, and save next time', () =>
  onSlowLine(async (ann, line, email) => {
    await ann.type('Name', 'Annie');
    await ann.tap('500 m');
    line.next = 'slow';
    await ann.tap('Save changes');
    await ann.type('Name', 'Annie Smith');
    await ann.tap('5 km');
    // The first save has not been answered yet
    expect(ann.device.dialogs).toHaveLength(0);
    await ann.answer('Changes saved');
    expect({ name: field(ann, 'Name'), radius: chosen(ann) }).toEqual({ name: 'Annie Smith', radius: '5 km' });
    await save(ann);
    expect(record(email)).toEqual({ name: 'Annie Smith', radius: 5000 });
  }));

test('opening "Change password" while a slow name save is on its way: what is typed there stays', () =>
  onSlowLine(async (ann, line) => {
    await ann.type('Name', 'Annie');
    line.next = 'slow';
    await ann.tap('Save changes');
    await ann.tap('Change password');
    await ann.type('Current password', 'Sunny123day');
    await ann.type('New password', 'Rainy456day');
    expect(ann.device.dialogs).toHaveLength(0);
    await ann.answer('Changes saved');
    expect([field(ann, 'Current password'), field(ann, 'New password')]).toEqual(['Sunny123day', 'Rainy456day']);
  }));

test('a new password is slow to be confirmed, and other pages are opened meanwhile: nobody is logged out', () =>
  onSlowLine(async (ann, line, email) => {
    await ann.tap('Change password');
    await ann.type('Current password', 'Sunny123day');
    await ann.type('New password', 'Rainy456day');
    await ann.type('Confirm new password', 'Rainy456day');
    const old = database('SELECT password FROM users WHERE email = $1', [email]);
    line.next = 'slow';
    await ann.tap('Save changes');
    const changed = () => JSON.stringify(database('SELECT password FROM users WHERE email = $1', [email])) !== JSON.stringify(old);
    await until(changed);
    expect(changed()).toBe(true);
    // The server has ended the old login, and the phone does not have the new one yet
    await ann.tap('My gigs');
    await ann.sees(/You haven't posted a gig yet/);
    expect(ann.device.dialogs.map((d) => d.title)).not.toContain('Please log in again');
    await ann.answer('Changes saved');
    await ann.closeApp();
    await ann.openApp();
    await ann.tap('Profile');
    await ann.sees(email);
  }));

test('"Change password" opened by mistake: a way back, and nothing typed there is asked for later', async () => {
  const email = emailFor('Ann');
  const phone = await newcomer(phoneFor('Ann'), somewhere(), email);
  const before = database('SELECT password FROM users WHERE email = $1', [email]);
  await phone.tap('Profile');
  await phone.tap('Change password');
  await phone.type('New password', 'Half');
  await phone.tap('Keep my password');
  expect(field(phone, 'New password')).toBeUndefined();
  await phone.type('Name', 'Annabel');
  await save(phone);
  expect(record(email).name).toBe('Annabel');
  expect(database('SELECT password FROM users WHERE email = $1', [email])).toEqual(before);

  await phone.tap('Change password');
  expect(field(phone, 'New password')).toBe('');
});

test('the distance changed again and again, Save hammered on a slow line: the last choice wins, also after reopening', () =>
  onSlowLine(async (ann, line, email) => {
    for (const distance of ['500 m', '5 km', '2 km', '500 m', '1 km']) await ann.tap(distance);
    line.next = 'slow';
    await ann.tap('Save changes', { times: 3 });
    await ann.answer('Changes saved');
    ann.putAway();
    await shows(ann, '1 km');
    expect(record(email).radius).toBe(1000);
    await ann.tap('5 km');
    await save(ann);
    await ann.closeApp();
    await ann.openApp();
    await ann.tap('Profile');
    await shows(ann, '5 km');
    expect(record(email).radius).toBe(5000);
  }));

test('the first load of Profile fails: no made-up distance is shown as theirs, and nothing real is overwritten', async () => {
  const network = await Network.start();
  try {
    const email = emailFor('Ann');
    const ann = await newcomer(phoneFor('Ann', network), somewhere(), email);
    database('UPDATE users SET "notificationRadius" = 5000 WHERE email = $1', [email]);
    network.cut();
    await ann.tap('Profile');
    await ann.answer("Couldn't load your profile");
    const litWithoutData = chosen(ann);
    // Nothing to save either, only a way to ask again
    expect(ann.buttons()).not.toContain('Save changes');
    expect(ann.buttons()).toContain('Try again');
    network.restore();
    await ann.tap('My gigs');
    await ann.tap('Profile');
    await ann.sees(email);
    await shows(ann, '5 km');
    expect(record(email)).toEqual({ name: 'Ann', radius: 5000 });
    // It was 5 km all along, so nothing else should have been lit
    expect([undefined, '5 km']).toContain(litWithoutData);
  } finally {
    network.stop();
  }
});

test('no signal on Save, the distance is changed on another phone, then Save again: only the name is changed', async () => {
  const network = await Network.start();
  try {
    const email = emailFor('Ann');
    const phone = await newcomer(phoneFor('Ann', network), somewhere(), email);
    const tablet = await secondPhone(phone, email);
    await phone.tap('Profile');
    await phone.sees(email);
    await phone.type('Name', 'Annie');
    network.cut();
    await phone.tap('Save changes');
    await phone.answer('Could not save your changes');

    await tablet.tap('Profile');
    await tablet.sees(email);
    await tablet.tap('5 km');
    await save(tablet);

    network.restore();
    await save(phone);
    expect(record(email)).toEqual({ name: 'Annie', radius: 5000 });
  } finally {
    network.stop();
  }
});

test('left mid-edit for other tabs while the other phone changes things: the edit waits, and only it is saved', async () => {
  const email = emailFor('Ann');
  const phone = await newcomer(phoneFor('Ann'), somewhere(), email);
  const tablet = await secondPhone(phone, email);
  await phone.tap('Profile');
  await phone.sees(email);
  await phone.type('Name', 'Half typed');
  await phone.tap('Change password');
  await phone.type('Current password', 'Sunny1');
  await phone.tap('Wallet');

  await tablet.tap('Profile');
  await tablet.sees(email);
  await tablet.tap('1 km');
  await save(tablet);

  await phone.tap('Profile');
  await shows(phone, '1 km');
  expect([field(phone, 'Name'), field(phone, 'Current password')]).toEqual(['Half typed', 'Sunny1']);
  // The half-typed password is pointed out, and nothing is saved yet
  await phone.tap('Save changes');
  await phone.answer('Password not changed');
  expect(record(email).name).toBe('Ann');
  await phone.type('Current password', '');
  await save(phone);
  expect(record(email)).toEqual({ name: 'Half typed', radius: 1000 });
});

const pushesTo = (token: string): Array<{ title: string; body: string; data: { orderId: string } }> =>
  fs
    .readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8')
    .split('\n')
    .slice(0, -1) // The last one may be half written
    .filter((line) => line.startsWith('FLOW push '))
    .map((line) => JSON.parse(line.slice('FLOW push '.length)))
    .filter((push) => push.to === token);

const told = (phone: Phone, orderId: string) =>
  pushesTo(phone.device.pushToken!).some((p) => p.data.orderId === orderId);

/** Someone this many meters north of the spot, with notifications and "Share my location" on. */
async function sharer(name: string, spot: ReturnType<typeof somewhere>, meters: number, email = emailFor(name)) {
  const phone = phoneFor(name);
  phone.device.pushToken = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
  await newcomer(phone, { latitude: spot.latitude + meters / 111_000, longitude: spot.longitude }, email);
  await phone.toggle('Share my location');
  await located(email);
  return phone;
}

async function located(email: string) {
  const query = 'SELECT 1 FROM users WHERE email = $1 AND "lastLatitude" IS NOT NULL AND "expoPushToken" IS NOT NULL';
  await until(() => database(query, [email]).length > 0);
  expect(database(query, [email])).toHaveLength(1);
}

async function setDistance(phone: Phone, distance: string) {
  await phone.tap('Profile');
  await phone.sees('Tell me about new gigs within');
  await phone.tap(distance);
  await save(phone);
}

test('the alert distance decides who hears: just inside yes, just outside no, and a change counts at once', async () => {
  const spot = somewhere();
  const near = await sharer('Ned', spot, 450);
  const far = await sharer('Fay', spot, 550);
  const wide = await sharer('Wim', spot, 1900);
  await setDistance(near, '500 m');
  await setDistance(far, '500 m');
  const poster = await newcomer(phoneFor('Pia'), spot);

  const first = await paidGig(poster, 'Water the plants');
  // Wim, on the usual 2 km, shows that the news has gone out
  await until(() => told(wide, first) && told(near, first));
  expect([told(near, first), told(far, first), told(wide, first)]).toEqual([true, false, true]);

  await setDistance(far, '1 km');
  await setDistance(wide, '1 km');
  const second = await paidGig(poster, 'Feed the cat');
  await until(() => told(near, second) && told(far, second));
  await sleep(500);
  expect([told(near, second), told(far, second), told(wide, second)]).toEqual([true, true, false]);
});

test('name, distance and password changed in one go: this phone still gets gig news, the other logs in again', async () => {
  const spot = somewhere();
  const email = emailFor('Ann');
  const ann = await sharer('Ann', spot, 700, email);
  const tablet = await secondPhone(ann, email);
  await ann.tap('Profile');
  await ann.sees(email);
  await ann.type('Name', 'Annie');
  await ann.tap('1 km');
  await ann.tap('Change password');
  await ann.type('Current password', 'Sunny123day');
  await ann.type('New password', 'Rainy456day');
  await ann.type('Confirm new password', 'Rainy456day');
  await save(ann);

  await tablet.tap('My gigs');
  await tablet.answer('Please log in again');
  await logIn(tablet, email, 'Rainy456day');
  await tablet.sees('Gigs near you');
  await tablet.tap('Profile');
  await tablet.sees(email);
  await tablet.sees('Annie');
  await shows(tablet, '1 km');

  await located(email);
  const poster = await newcomer(phoneFor('Pia'), spot);
  const gig = await paidGig(poster, 'After the new password');
  await until(() => told(ann, gig));
  expect(told(ann, gig)).toBe(true);
});

test('a long emoji name taken in the middle of a gig: the other person reads it whole, also in the notification', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  const name = 'Zoë 🐝 de la Fuente-Østergård 王小明 👩‍👩‍👧 Jr.';
  await postGig(ann, 'Paint the gate');
  await openNearbyGig(ben, 'Paint the gate');
  await accept(ben);
  await ben.tap('Chat with Ann');
  await ben.goBack();
  await ben.goBack();
  ben.device.pushToken = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;
  await ben.call('post', '/users/push-token', { expoPushToken: ben.device.pushToken });

  await ann.tap('Profile');
  await ann.type('Name', `  ${name} `);
  await save(ann);
  await openMyGig(ann, 'Paint the gate');
  await ann.sees(name);
  await ann.tap('Chat with Ben');
  await chat(ann, 'It is me');
  await until(() => pushesTo(ben.device.pushToken!).length > 0);
  expect(pushesTo(ben.device.pushToken!)[0].title + pushesTo(ben.device.pushToken!)[0].body).toContain(name);

  await openMyGig(ben, 'Paint the gate', 'Helping');
  await ben.sees(name);
  await ben.tap(`Chat with ${name}`);
  await ben.sees('It is me');
  await ben.sees(name);
});
