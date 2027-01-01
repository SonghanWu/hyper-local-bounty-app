/** A gig half written or half changed: looking around, bad signal, refusals, and whether it is posted or saved once. */
import { database, mailedCode, Network, phoneFor, type Phone } from './support';
import { Faulty } from './support/faults';
import { emailFor, newcomer, openMyGig, postGig, somewhere } from './support/people';

const TITLE = 'What do you need done?';
const DETAILS = 'Details (optional)';
const REWARD = 'Reward in dollars';

const servers: Array<{ stop(): void }> = [];
afterAll(() => servers.forEach((server) => server.stop()));

async function faulty() {
  const server = await Faulty.start();
  servers.push(server);
  return server;
}

async function network() {
  const server = await Network.start();
  servers.push(server);
  return server;
}

async function write(phone: Phone, title: string, details: string, reward = '25') {
  await phone.tap('Nearby');
  await phone.tap('Post a gig');
  await phone.type(TITLE, title);
  await phone.type(DETAILS, details);
  await phone.type(REWARD, reward);
}

const valueOf = (phone: Phone, label: string) =>
  phone.elements().find((n) => n.props.accessibilityLabel === label && n.props.onChangeText !== undefined)?.props
    .value;

async function stillWritten(phone: Phone, title: string, details: string, reward = '25') {
  await phone.sees(title);
  expect([valueOf(phone, TITLE), valueOf(phone, DETAILS), valueOf(phone, REWARD)]).toEqual([title, details, reward]);
}

/** Every gig this person has on the server, however it got there. */
const posted = (phone: Phone) => phone.myGigs().then((gigs) => gigs.map((g) => g.title));

/** The next new gig starts from nothing. */
async function formIsEmpty(phone: Phone) {
  await phone.tap('Nearby');
  await phone.tap('Post a gig');
  await phone.sees(/your current location/);
  expect([valueOf(phone, TITLE), valueOf(phone, DETAILS), valueOf(phone, REWARD)]).toEqual(['', '', '']);
  await phone.tap('Close');
}

test('half written, closed to look around, the app away for a while: it is all still there and posts once', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await write(ann, 'Move a piano', 'Ground floor to ground floor, two people needed');
  await ann.tap('Close');

  await ann.tap('My gigs');
  await ann.sees("You haven't posted a gig yet");
  await ann.tap('Wallet');
  await ann.tap('Profile');
  await ann.sees('Delete account');
  await ann.goTo('background');
  await ann.goTo('active');

  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  await stillWritten(ann, 'Move a piano', 'Ground floor to ground floor, two people needed');
  // A call comes in with the form open
  await ann.goTo('background');
  await ann.walkTo(somewhere());
  await ann.goTo('active');
  await stillWritten(ann, 'Move a piano', 'Ground floor to ground floor, two people needed');

  ann.device.card = 'pay';
  await ann.tap('Continue to payment', { times: 2 });
  await ann.answer('Gig posted');
  expect(await posted(ann)).toEqual(['Move a piano']);
  await formIsEmpty(ann);
});

test('no signal on Post: the words stay through closing and reopening, and it is posted once', async () => {
  const signal = await network();
  const ann = await newcomer(phoneFor('Ann', signal));
  await write(ann, 'Take the bins out', 'Blue one on Tuesday, green one on Friday');
  signal.cut();
  await ann.tap('Continue to payment');
  await ann.answer('Could not post your gig');
  await stillWritten(ann, 'Take the bins out', 'Blue one on Tuesday, green one on Friday');
  await ann.tap('Close');
  await ann.tap('My gigs');
  signal.restore();

  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  await stillWritten(ann, 'Take the bins out', 'Blue one on Tuesday, green one on Friday');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  expect(await posted(ann)).toEqual(['Take the bins out']);
});

test('the answer to Post is lost, they close the form to look at the map and press Post again: one gig', async () => {
  const connection = await faulty();
  const ann = await newcomer(phoneFor('Ann', connection));
  await write(ann, 'Assemble a wardrobe', 'Flat pack, bring a screwdriver');
  connection.next = 'lost';
  await ann.tap('Continue to payment');
  await ann.answer('Could not post your gig');
  expect(connection.hits).toBe(1);
  await ann.tap('Close');

  await ann.tap('Profile');
  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  // The form still holds the very same gig
  await stillWritten(ann, 'Assemble a wardrobe', 'Flat pack, bring a screwdriver');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  expect(await posted(ann)).toEqual(['Assemble a wardrobe']);
});

test('the answer to Post is lost, they find the gig and cancel it, then post the same words again: a new gig', async () => {
  const connection = await faulty();
  const ann = await newcomer(phoneFor('Ann', connection));
  await write(ann, 'Hang a mirror', 'Heavy, needs two people');
  connection.next = 'lost';
  await ann.tap('Continue to payment');
  await ann.answer('Could not post your gig');
  await ann.tap('Close');
  await openMyGig(ann, 'Hang a mirror');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');
  await ann.goBack();

  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  const gigs = await ann.myGigs();
  expect(gigs.map((g) => g.status).sort()).toEqual(['CANCELLED', 'PENDING']);
});

test('a refused word: nothing is posted, the rest stays typed, and the reworded gig is posted once', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await write(ann, 'Wash my car', 'It is an old Escort, the grey one by the gate');
  await ann.tap('Continue to payment');
  expect((await ann.answer('Could not post your gig')).message).toMatch(/community guidelines/);
  await stillWritten(ann, 'Wash my car', 'It is an old Escort, the grey one by the gate');
  await ann.tap('Close');
  await ann.tap('My gigs');
  await ann.sees("You haven't posted a gig yet");

  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  await ann.type(DETAILS, 'The grey one by the gate');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  expect(await posted(ann)).toEqual(['Wash my car']);
  await formIsEmpty(ann);
});

test('location switched off after writing: told, nothing lost, posted where they are once it is back', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await write(ann, 'Feed the cat', 'Twice a day over the weekend');
  ann.device.locationOn = false;
  await ann.tap('Continue to payment');
  // Android offers to switch it on first
  if (ann.device.os === 'android') await ann.answer('Turn on device location?', 'No thanks');
  await ann.answer('Location is off');
  await stillWritten(ann, 'Feed the cat', 'Twice a day over the weekend');
  expect(await posted(ann)).toEqual([]);

  await ann.goTo('background');
  ann.device.locationOn = true;
  const elsewhere = somewhere();
  await ann.walkTo(elsewhere);
  await ann.goTo('active');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  const [gig, ...more] = await ann.myGigs();
  expect(more).toEqual([]);
  expect(Number(gig.latitude)).toBeCloseTo(elsewhere.latitude, 3);
});

test('unverified: a gig written, a code asked for, the code screen left and reopened from Post: still written, posted once', async () => {
  const email = emailFor('Ann', 'example.com');
  const ann = phoneFor('Ann');
  ann.device.location = somewhere();
  await ann.openApp();
  await ann.tap('Create account');
  await ann.type('Name', 'Ann');
  await ann.type('Email', email);
  await ann.type('Password', 'Sunny123day');
  await ann.type('Confirm password', 'Sunny123day');
  await ann.tap('Create account');
  await ann.tap("I'll do this later");
  await ann.sees('Gigs near you');

  await write(ann, 'Hang two shelves', 'I have the brackets');
  await ann.tap('Continue to payment');
  await ann.answer('Verify your email first', 'Not now');
  await ann.tap('Post a gig');
  await stillWritten(ann, 'Hang two shelves', 'I have the brackets');
  await ann.tap('Continue to payment');
  await ann.answer('Verify your email first', 'Send code');
  await ann.sees('Check your email');
  await ann.tap("I'll do this later");
  await ann.tap('Post a gig');
  await stillWritten(ann, 'Hang two shelves', 'I have the brackets');
  await ann.tap('Continue to payment');
  await ann.answer('Verify your email first', 'Send code');
  await ann.type('6-digit code', await mailedCode(email));
  await ann.tap('Verify email');
  await ann.answer('Email verified');

  await ann.tap('Post a gig');
  await stillWritten(ann, 'Hang two shelves', 'I have the brackets');
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');
  expect(await posted(ann)).toEqual(['Hang two shelves']);
});

/** What the server holds for this person's one gig. */
const stored = async (phone: Phone) => (await phone.myGigs())[0];

test('an edit with no signal stays in the form and is saved once the signal is back', async () => {
  const signal = await network();
  const ann = await newcomer(phoneFor('Ann', signal));
  await postGig(ann, 'Paint the fence');
  await openMyGig(ann, 'Paint the fence');
  await ann.tap('Edit gig');
  await ann.type(DETAILS, 'White paint is in the shed, key under the pot');
  signal.cut();
  await ann.tap('Save changes');
  await ann.answer('Could not save your changes');
  expect(valueOf(ann, DETAILS)).toBe('White paint is in the shed, key under the pot');
  await ann.goTo('background');
  signal.restore();
  await ann.goTo('active');
  expect(valueOf(ann, DETAILS)).toBe('White paint is in the shed, key under the pot');
  await ann.tap('Save changes');
  await ann.savedChanges();
  await ann.sees('White paint is in the shed, key under the pot');
  await ann.doesNotSee('What do you need done?');
  expect((await stored(ann)).description).toBe('White paint is in the shed, key under the pot');
});

test('a gig edit that seemed to fail can be undone by typing the old words back and saving', async () => {
  const connection = await faulty();
  const ann = await newcomer(phoneFor('Ann', connection));
  await postGig(ann, 'Walk the dog');
  await openMyGig(ann, 'Walk the dog');
  await ann.tap('Edit gig');
  await ann.type(DETAILS, 'Today at five');
  connection.next = 'lost';
  await ann.tap('Save changes');
  await ann.answer('Could not save your changes');
  expect(connection.hits).toBe(1);

  // It seemed not to work, so they leave the time as it was
  await ann.type(DETAILS, 'Please help with: Walk the dog');
  await ann.tap('Save changes');
  await ann.doesNotSee('What do you need done?');
  await ann.sees('Requester');
  expect((await stored(ann)).description).toBe('Please help with: Walk the dog');
  await ann.sees('Please help with: Walk the dog');
});

test('a half-changed gig, a tapped push about another one: that one opens with its own words, the first is untouched', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await postGig(ann, 'Mow the lawn');
  await postGig(ann, 'Clear the gutter');
  const gutter = database('SELECT id FROM orders WHERE title = $1 AND "requesterId" = $2', [
    'Clear the gutter',
    (await ann.myGigs())[0].requesterId,
  ])[0].id;
  await openMyGig(ann, 'Mow the lawn');
  await ann.tap('Edit gig');
  await ann.type(TITLE, 'Mow both lawns');
  ann.device.tapNotification(gutter);
  await ann.sees('Please help with: Clear the gutter');
  await ann.doesNotSee('What do you need done?');
  await ann.tap('Edit gig');
  await ann.sees('Save changes');
  expect(valueOf(ann, TITLE)).toBe('Clear the gutter');
  await ann.tap('Save changes');
  await ann.doesNotSee('What do you need done?');
  expect((await posted(ann)).sort()).toEqual(['Clear the gutter', 'Mow the lawn']);
});

test.each(['a new title', 'nothing'])('an edit cut off after changing %s, the details changed on another phone: coming back keeps both', async (what) => {
  const ann = await newcomer(phoneFor('Ann'));
  await postGig(ann, 'Mow the lawn');
  await postGig(ann, 'Clear the gutter');
  const gigs = await ann.myGigs();
  const idOf = (title: string) => gigs.find((gig) => gig.title === title)!.id;
  await openMyGig(ann, 'Mow the lawn');
  await ann.tap('Edit gig');
  const title = what === 'nothing' ? 'Mow the lawn' : 'Mow both lawns';
  if (what !== 'nothing') await ann.type(TITLE, title);
  ann.device.tapNotification(idOf('Clear the gutter'));
  await ann.sees('Please help with: Clear the gutter');

  await ann.call('put', `/orders/${idOf('Mow the lawn')}`, { description: 'The mower is in the shed' });
  ann.device.tapNotification(idOf('Mow the lawn'));
  await ann.sees('The mower is in the shed');
  await ann.tap('Edit gig');
  await ann.sees('Save changes');
  expect([valueOf(ann, TITLE), valueOf(ann, DETAILS)]).toEqual([title, 'The mower is in the shed']);
  await ann.tap('Save changes');
  await ann.doesNotSee('What do you need done?');
  const saved = (await ann.myGigs()).find((gig) => gig.id === idOf('Mow the lawn'))! as any;
  expect([saved.title, saved.description]).toEqual([title, 'The mower is in the shed']);
});
