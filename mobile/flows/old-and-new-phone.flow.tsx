/**
 * One account on two phones, say an old one and a new one, or a phone and a
 * tablet: the server keeps one position and one push address per person.
 */
import { database, phoneFor, type Phone } from './support';
import { accept, chat, chatIsLive, emailFor, logIn, neighbours, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The same account, on another phone at the same spot. */
async function secondPhone(first: Phone, email: string, setUp: (phone: Phone) => void = () => {}) {
  const phone = phoneFor(first.owner);
  phone.device.location = { ...first.device.location };
  setUp(phone);
  await phone.openApp();
  await logIn(phone, email);
  await phone.sees('Gigs near you');
  return phone;
}

const located = async (phone: Phone) => {
  const { user } = await phone.call('get', '/users/me');
  return database('SELECT 1 FROM users WHERE id = $1 AND "lastLocationUpdatedAt" IS NOT NULL', [user.id]).length > 0;
};

/** The server comes to know where they are, or to forget it. */
async function becomes(phone: Phone, known: boolean) {
  for (let i = 0; i < 80 && (await located(phone)) !== known; i++) await phone.rest();
  expect(await located(phone)).toBe(known);
}

test('a tablet with location refused leaves the phone its alerts for gigs nearby', async () => {
  const email = emailFor('Ann');
  const phone = await newcomer(phoneFor('Ann'), somewhere(), email);
  for (let i = 0; i < 50 && !(await located(phone)); i++) await sleep(100);
  expect(await located(phone)).toBe(true);
  await phone.closeApp();

  const tablet = await secondPhone(phone, email, ({ device }) =>
    Object.assign(device, { locationAllowed: false, locationAsked: 'blocked' }),
  );
  await sleep(1000);
  expect(await located(tablet)).toBe(true);
});

test('alerts switched off on the phone in hand stay off after the tablet was used', async () => {
  const email = emailFor('Ann');
  const phone = await newcomer(phoneFor('Ann'), somewhere(), email);
  await phone.toggle('Alerts for new gigs');
  await becomes(phone, false);
  const tablet = await secondPhone(phone, email);
  await becomes(tablet, true);
  await phone.leaveAndReturn();
  await becomes(phone, false);
});

test('both phones in one chat: each shows what was typed on the other, and so does the helper\'s', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  const { user } = await ann.call('get', '/users/me');
  await postGig(ann, 'Wash the car');
  await openNearbyGig(ben, 'Wash the car');
  await accept(ben);
  await ben.tap('Chat with Ann');
  await chatIsLive(ben);
  const tablet = await secondPhone(ann, user.email);
  for (const phone of [ann, tablet]) {
    await openMyGig(phone, 'Wash the car');
    await phone.tap('Chat with Ben');
    await phone.sees('Hello');
  }
  await chat(ann, 'From the phone');
  await tablet.sees('From the phone');
  await chat(tablet, 'From the tablet');
  await ann.sees('From the tablet');
  await ben.sees('From the phone');
  await ben.sees('From the tablet');
});

test('"Cancel gig" on both phones at once: it is cancelled once, and neither page keeps offering it', async () => {
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann'), somewhere(), email);
  await postGig(ann, 'Rake leaves');
  const tablet = await secondPhone(ann, email);
  await openMyGig(ann, 'Rake leaves');
  await openMyGig(tablet, 'Rake leaves');

  await Promise.all([ann, tablet].map((phone) => phone.tap('Cancel gig')));
  await Promise.all(
    [ann, tablet].map((phone) => phone.answer('Cancel this gig?', 'Cancel gig')),
  );
  for (const phone of [ann, tablet]) {
    await phone.until(() => !phone.hasButton('Cancel gig'), 'the gig page stops offering to cancel');
  }
  expect((await ann.myGigs()).map((gig) => gig.status)).toEqual(['CANCELLED']);
});
