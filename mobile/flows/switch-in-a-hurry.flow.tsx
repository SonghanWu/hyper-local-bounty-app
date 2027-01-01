/**
 * "Share my location", tapped while the phone is still busy switching it on.
 * Off has to mean off: nothing on this phone may still be watching, and the
 * server may not learn where they go next.
 */
import { database, phoneFor, type Phone } from './support';
import { emailFor, logOut, newcomer, somewhere } from './support/people';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const STARTS_AFTER = 400;

async function until(condition: () => boolean) {
  for (let i = 0; i < 100 && !condition(); i++) await sleep(100);
  expect(condition()).toBe(true);
}

const known = (email: string) =>
  database('SELECT "lastLatitude" AS latitude FROM users WHERE email = $1', [email])[0].latitude as number | null;

const isOn = (phone: Phone) => phone.isOn('Share my location');

async function someone(name: string) {
  const email = emailFor(name);
  const phone = await newcomer(phoneFor(name), somewhere(), email);
  await until(() => known(email) !== null);
  phone.device.watchStartsAfter = STARTS_AFTER;
  return { phone, email };
}

/** They walk on, and nobody may hear of it. */
async function isPrivate({ phone, email }: { phone: Phone; email: string }) {
  await sleep(STARTS_AFTER + 200);
  expect(isOn(phone)).toBe(false);
  expect(phone.device.watchers.size).toBe(0);
  await until(() => known(email) === null);
  const { latitude, longitude } = phone.device.location;
  await phone.walkTo({ latitude: latitude + 0.01, longitude });
  await sleep(300);
  expect(known(email)).toBeNull();
  expect(phone.device.dialogs).toHaveLength(0);
}

test('it shows as on at once, so nobody taps it a second time', async () => {
  const { phone } = await someone('Ann');
  await phone.toggle('Share my location');
  expect(isOn(phone)).toBe(true);
  await until(() => phone.device.watchers.size === 1);
  await sleep(100);
  expect(isOn(phone)).toBe(true);
  expect(phone.device.dialogs).toHaveLength(0);
});

test('on and straight off again', async () => {
  const ann = await someone('Ann');
  await ann.phone.toggle('Share my location');
  await ann.phone.toggle('Share my location');
  await isPrivate(ann);
});

test('on, off, on: one watch, and the server knows where they are', async () => {
  const { phone, email } = await someone('Ann');
  for (let i = 0; i < 3; i++) await phone.toggle('Share my location');
  await sleep(STARTS_AFTER + 200);
  expect(isOn(phone)).toBe(true);
  expect(phone.device.watchers.size).toBe(1);
  await until(() => known(email) !== null);
  await phone.toggle('Share my location');
  await isPrivate({ phone, email });
});

test('two taps on "on" that arrive together, then off', async () => {
  const ann = await someone('Ann');
  const { onChange } = ann.phone.elements().find((n) => n.props.accessibilityLabel === 'Share my location' && n.props.onChange)!.props;
  onChange({ nativeEvent: { value: true } });
  onChange({ nativeEvent: { value: true } });
  await sleep(STARTS_AFTER + 200);
  expect(ann.phone.device.watchers.size).toBe(1);
  await ann.phone.toggle('Share my location');
  await isPrivate(ann);
});

test('new gig alerts are switched off while sharing is still starting', async () => {
  const ann = await someone('Ann');
  await ann.phone.toggle('Share my location');
  await ann.phone.toggle('Alerts for new gigs');
  await isPrivate(ann);
});

test('logged out while sharing is still starting: the next person is not followed', async () => {
  const { phone } = await someone('Ann');
  await phone.toggle('Share my location');
  await logOut(phone);
  await sleep(STARTS_AFTER + 200);
  expect(phone.device.watchers.size).toBe(0);
  expect(phone.device.dialogs).toHaveLength(0);
});

test('off before, and the phone has to ask again: answering that does not switch it off', async () => {
  const { phone, email } = await someone('Ann');
  await phone.toggle('Share my location');
  await until(() => phone.device.watchers.size === 1);
  await phone.toggle('Share my location');
  await until(() => known(email) === null);
  // "Allow once" is over
  phone.device.locationAllowed = false;
  phone.device.locationAsked = 'never';
  await phone.toggle('Share my location');
  await phone.answer('Allow PinGig location?', 'Allow');
  await until(() => phone.device.watchers.size === 1);
  expect(isOn(phone)).toBe(true);
  expect(phone.device.dialogs).toHaveLength(0);
  await until(() => known(email) !== null);
});
