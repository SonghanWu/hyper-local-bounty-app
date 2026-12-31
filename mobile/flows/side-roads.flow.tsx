/**
 * Ways through the app that coverage showed no other test taking: alerts switched
 * on where location is refused, a list with nothing near, a gig cancelled while
 * it is being paid for, a message given up on after its chat was left, and an
 * email verified on another phone while this one still asks for it.
 */
import { database, mailedCode, phoneFor, type Phone } from './support';
import { Faulty } from './support/faults';
import { accept, chat, emailFor, fillInGig, logIn, newcomer, openMyGig, openNearbyGig, PASSWORD, postGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const eventually = async (done: () => boolean) => {
  for (let i = 0; i < 200 && !done(); i++) await sleep(100);
  expect(done()).toBe(true);
};
const orders = (title: string, email: string) =>
  database(
    'SELECT o.* FROM orders o JOIN users u ON u.id = o."requesterId" WHERE o.title = $1 AND u.email = $2',
    [title, email],
  );
const titles = (phone: Phone) => phone.device.dialogs.map((dialog) => dialog.title);

test('location taken away, then a switch turned on again: each says that it cannot work', async () => {
  const email = emailFor('Sam');
  const sam = await newcomer(phoneFor('Sam'), somewhere(), email);
  const spot = () => database('SELECT "lastLatitude" FROM users WHERE email = $1', [email])[0].lastLatitude;
  await eventually(() => spot() !== null);

  // Settings, Location: Never. The app is still open where it was.
  sam.device.locationAllowed = false;
  await sam.leaveAndReturn();
  await eventually(() => spot() === null);

  await sam.toggle('Share my location');
  await sam.answer('Location not available');

  // Off and on again: without a word it would sit there as if alerts were coming
  await sam.toggle('Alerts for new gigs');
  await sam.toggle('Alerts for new gigs');
  await sam.answer('Location not available');
  expect(spot()).toBeNull();

  // Allowed again: nothing more to say, and the server hears where they are
  sam.device.locationAllowed = true;
  await sam.leaveAndReturn();
  await eventually(() => spot() !== null);
  await sam.toggle('Alerts for new gigs');
  await eventually(() => spot() === null);
  await sam.toggle('Alerts for new gigs');
  await eventually(() => spot() !== null);
  expect(titles(sam)).toEqual([]);
});

test('nothing near: looking further finds the gig across town, also after the server failed once', async () => {
  const faulty = await Faulty.start();
  try {
    const spot = somewhere();
    const ann = await newcomer(phoneFor('Ann'), { ...spot, latitude: spot.latitude + 0.03 });
    await paidGig(ann, 'Across town');
    const ben = await newcomer(phoneFor('Ben', faulty), spot);
    await ben.sees('No gigs within 1 km');

    faulty.sick = 503;
    await ben.tap('Search within 10 km');
    await ben.sees("Couldn't load gigs");
    faulty.sick = null;
    await ben.tap('Try again');
    await ben.sees('Across town');
    await ben.sees(/km away, posted/);
  } finally {
    faulty.stop();
  }
});

test.each(['right after posting', 'with the Pay button'])(
  'cancelled on the tablet while the bank still has the payment, paid %s',
  async (how) => {
    const email = emailFor('Ann');
    const location = somewhere();
    const title = `Paid too late, ${how}`;
    const ann = await newcomer(phoneFor('Ann'), location, email);
    const tablet = phoneFor('Ann');
    tablet.device.location = { ...location };
    await tablet.openApp();
    await logIn(tablet, email);
    await tablet.sees('Gigs near you');

    // The card is charged, but the server only hears of it once we let it
    const charge = ann.device.onPaid;
    let secret = '';
    ann.device.onPaid = (given) => (secret = given);
    if (how === 'with the Pay button') {
      ann.device.card = 'cancel';
      await fillInGig(ann, title);
      await ann.answer('Payment needed');
      await openMyGig(ann, title);
      ann.device.card = 'pay';
      await ann.tap(/^Pay \$20\.00 to publish/);
    } else {
      await fillInGig(ann, title);
    }
    await eventually(() => !!secret);

    await openMyGig(tablet, title);
    await tablet.tap('Cancel gig');
    await tablet.answer('Cancel this gig?', 'Cancel gig');
    await eventually(() => orders(title, email)[0].status === 'CANCELLED');
    charge(secret);

    const said = await ann.answer('Gig cancelled');
    expect(said.message).toBe('It was cancelled while you were paying, so your payment is refunded to your card.');
    // What it says is true
    await eventually(() => orders(title, email)[0].paymentStatus === 'REFUNDED');
    expect(orders(title, email)).toHaveLength(1);
    if (how === 'with the Pay button') {
      await ann.sees('Cancelled');
      expect(ann.hasButton(/^Pay \$/)).toBe(false);
    }
  },
);

test('a message still unanswered when its chat is left: what is said afterwards names the gig', async () => {
  const faulty = await Faulty.start();
  try {
    const location = somewhere();
    const ann = await newcomer(phoneFor('Ann'), location);
    const ben = await newcomer(phoneFor('Ben', faulty), location);
    await setUpPayouts(ben);
    await postGig(ann, 'Rake the leaves');
    await openNearbyGig(ben, 'Rake the leaves');
    await accept(ben);
    const [{ id }] = await ben.myGigs();
    const stored = (text: string) =>
      database('SELECT id FROM chat_messages WHERE "orderId" = $1 AND message = $2', [id, text]).length;
    const field = () =>
      ben.elements().find((n) => n.props.placeholder === 'Type a message' && n.props.onChangeText)?.props.value;
    const openChat = async () => {
      await ben.tap('Chat with Ann');
      await ben.until(() => faulty.listening, 'the live connection');
      await chat(ben, `Hello ${Math.random()}`);
      await sleep(1000);
    };

    // It gets there, but nothing comes back, and Ben has gone back to the gig
    await openChat();
    faulty.deafen();
    await chat(ben, 'At the gate now');
    await eventually(() => stored('At the gate now') === 1);
    await ben.goBack();
    await eventually(() => titles(ben).includes('Slow connection'));
    const slow = await ben.answer('Slow connection');
    expect(slow.message).toMatch(/^About "Rake the leaves": We couldn't confirm/);
    // Not put back to be sent twice
    await ben.tap('Chat with Ann');
    await ben.sees('At the gate now');
    expect(field()).toBeFalsy();
    expect(stored('At the gate now')).toBe(1);
    await ben.goBack();

    // No signal at all, and gone back again: the words come back to the field
    await openChat();
    faulty.cut();
    await chat(ben, 'Which shed?');
    await ben.goBack();
    await eventually(() => titles(ben).includes('Message not sent'));
    const unsent = await ben.answer('Message not sent');
    expect(unsent.message).toBe('About "Rake the leaves": No connection. Please try again in a moment.');
    expect(stored('Which shed?')).toBe(0);
    faulty.restore();
    await ben.tap('Chat with Ann');
    await ben.until(() => field() === 'Which shed?', 'the words back in the field');
    await ben.tap('send');
    await eventually(() => stored('Which shed?') === 1);
  } finally {
    faulty.stop();
  }
});

test('verified on another phone while this one still asks: told so, and the gig can be posted', async () => {
  const email = emailFor('Ivy', 'example.com');
  const location = somewhere();
  const ivy = phoneFor('Ivy');
  ivy.device.location = { ...location };
  await ivy.openApp();
  await ivy.tap('Create account');
  await ivy.type('Name', 'Ivy');
  await ivy.type('Email', email);
  await ivy.type('Password', PASSWORD);
  await ivy.type('Confirm password', PASSWORD);
  await ivy.tap('Create account');
  await ivy.tap("I'll do this later");
  await fillInGig(ivy, 'Water the plants');
  await ivy.until(() => titles(ivy).includes('Verify your email first'), 'the refusal');

  const laptop = phoneFor('Ivy');
  laptop.device.location = { ...location };
  await laptop.openApp();
  await logIn(laptop, email);
  await laptop.type('6-digit code', await mailedCode(email));
  await laptop.tap('Verify email');
  await laptop.answer('Email verified');

  await ivy.answer('Verify your email first', 'Send code');
  const said = await ivy.answer('Email verified');
  expect(said.message).toBe('Your email is verified already. Please try again.');
  expect(orders('Water the plants', email)).toHaveLength(0);
  await postGig(ivy, 'Water the plants');
  expect(orders('Water the plants', email)).toHaveLength(1);
});
