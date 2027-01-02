/** Small things that could break without any other test noticing. */
import { AccessibilityInfo } from 'react-native';
import { database, phoneFor, stripeEvent } from './support';
import { Network } from './support/network';
import { accept, chat, chatIsLive, emailFor, logIn, logOut, neighbours, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const networks: Network[] = [];
afterEach(() => networks.splice(0).forEach((each) => each.stop()));

test('the app closed before a message to the helper left: the words are back in the field, without a pop-up', async () => {
  const network = await Network.start();
  networks.push(network);
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann', network), spot);
  const ben = await newcomer(phoneFor('Ben'), spot);
  await setUpPayouts(ben);
  await postGig(ann, 'Paint the gate');
  await openNearbyGig(ben, 'Paint the gate');
  await accept(ben);
  await ann.goHome();
  await openMyGig(ann, 'Paint the gate');
  await ann.tap('Chat with Ben');
  await chatIsLive(ann);
  network.cut();
  await ann.isCutOff();
  await chat(ann, 'The green one, please');
  await ann.until(() => ann.typedIn('Type a message') === '', 'the message to be on its way');
  await ann.closeApp();

  network.restore();
  await ann.openApp();
  ann.putAway();
  await openMyGig(ann, 'Paint the gate');
  await ann.tap('Chat with Ben');
  await ann.until(() => ann.typedIn('Type a message') === 'The green one, please', 'the words again');
  expect(ann.device.dialogs).toHaveLength(0);
  await ann.tap('send');
  await ben.tap('Chat with Ann');
  await ben.sees('The green one, please');
});

test('GPS takes a while: PinGig hears where they are, and not where they were before', async () => {
  const [before, now] = [somewhere(), somewhere()];
  const ann = phoneFor('Ann');
  const email = emailFor('Ann');
  await newcomer(ann, before, email);
  const where = () =>
    database('SELECT "lastLatitude"::float AS latitude, "lastLongitude"::float AS longitude FROM users WHERE email = $1', [email])[0] as typeof now;
  const isAt = (spot: typeof now) => Math.abs((where().latitude ?? 0) - spot.latitude) < 0.01;
  await ann.until(() => isAt(before), 'PinGig to know where they are');
  await ann.closeApp();

  ann.device.lastKnown = { ...before, timestamp: Date.now() - 60 * 60_000 } as never;
  ann.device.location = { ...now };
  ann.device.gpsMs = 2_500;
  database('UPDATE users SET "lastLatitude" = NULL, "lastLongitude" = NULL WHERE email = $1', [email]);
  await ann.openApp();
  await ann.sees('Gigs near you');
  await ann.until(() => where().latitude != null, 'PinGig to hear');
  expect(isAt(now)).toBe(true);
});

test('a name saved with spaces around it is shown as it was saved', async () => {
  const [ann] = await neighbours('Ann');
  await ann.tap('Profile');
  await ann.type('Name', '  Ann Lee ');
  await ann.tap('Save changes');
  await ann.answer('Changes saved');
  await ann.until(() => ann.typedIn('Name') === 'Ann Lee', 'the name as saved');
});

test("the refund is the requester's news: the helper does not read that they were refunded", async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  const id = await paidGig(ann, 'Wash the van');
  await ben.call('post', `/orders/${id}/accept`);
  const [{ intent }] = database('SELECT "paymentIntentId" AS intent FROM orders WHERE id = $1', [id]);
  await stripeEvent('charge.refunded', { payment_intent: intent, refunded: true });
  await openMyGig(ann, 'Wash the van');
  await ann.sees('You were refunded');
  ben.putAway();
  await openMyGig(ben, 'Wash the van', 'Helping');
  await ben.sees('Cancelled');
  await ben.doesNotSee('You were refunded');
});

test('by ear: the same refusal is said again when it happens again, and a page that is up to date does not say it is old', async () => {
  const said = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
  const times = (words: RegExp) => said.mock.calls.filter(([each]) => words.test(each)).length;
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann'), somewhere(), email);
  await paidGig(ann, 'Sweep the yard');
  await openMyGig(ann, 'Sweep the yard');
  await ann.rest();
  expect(times(/out of date/)).toBe(0);

  await ann.goHome();
  await logOut(ann);
  const empty = /^Enter your /;
  await ann.tap('Log in');
  await ann.sees(empty);
  const first = times(empty);
  await ann.tap('Log in');
  await ann.until(() => times(empty) === first + 1, 'to hear what is missing again');
  const refusal = /^Wrong email, phone number or password/;
  await logIn(ann, email, 'NotTheOne123');
  await ann.sees(refusal);
  // New on the page each time: an iPhone is told to read it out, and Android does so by itself
  const each = ann.device.os === 'ios' ? 1 : 0;
  expect(times(refusal)).toBe(each);
  await ann.tap('Log in');
  await ann.rest();
  await ann.sees(refusal);
  expect(times(refusal)).toBe(2 * each);
  said.mockRestore();
});
