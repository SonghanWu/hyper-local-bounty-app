/**
 * For someone who listens: whose message each one is, where the parts of a page
 * begin, and nothing about location said to whoever comes after a log out.
 */
import { phoneFor, type Phone } from './support';
import { accept, chat, logOut, neighbours, newcomer, openMyGig, openNearbyGig, postGig } from './support/people';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** What is read out for each message, without its time, which must be there. */
const heard = (phone: Phone) =>
  phone
    .elements()
    .map((node) => node.props.accessibilityLabel)
    .filter((label): label is string => /^[^:]+: .*, \d{1,2}[:.]\d\d/.test(label ?? ''))
    .map((label) => label.replace(/, \d{1,2}[:.]\d\d.*$/, ''))
    .reverse();

const headers = (phone: Phone) =>
  phone
    .elements()
    .filter((node) => node.props.accessibilityRole === 'header')
    .map((node) => node.children.join(''));

test('each message says whose it is, on both phones, and again after coming back', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Water the plants');
  await openNearbyGig(ben, 'Water the plants');
  await accept(ben);
  await openMyGig(ann, 'Water the plants');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ann, 'The key is under the mat');
  await ben.sees('The key is under the mat');
  await chat(ben, 'Thanks');
  await ann.sees('Thanks');
  await ben.until(() => heard(ben).length === 2, 'their own message to arrive');

  expect(heard(ann)).toEqual(['You: The key is under the mat', 'Ben: Thanks']);
  expect(heard(ben)).toEqual(['Ann: The key is under the mat', 'You: Thanks']);
  await ann.goBack();
  await ann.tap('Chat with Ben');
  await ann.sees('Thanks');
  expect(heard(ann)).toEqual(['You: The key is under the mat', 'Ben: Thanks']);
});

test('titles and section headings are said to be headings', async () => {
  const [ann] = await neighbours('Ann');
  expect(headers(ann)).toContain('Gigs near you');
  await ann.tap('Post a gig');
  expect(headers(ann)).toContain('Post a gig');
  await ann.tap('Close');
  await ann.tap('My gigs');
  expect(headers(ann)).toContain('My gigs');
  await ann.tap('Wallet');
  await ann.sees('History');
  expect(headers(ann)).toEqual(expect.arrayContaining(['Wallet', 'History']));
  await ann.tap('Profile');
  await ann.sees('Change password');
  expect(headers(ann)).toContain('Profile');
});

test('logged out while alerts are still being switched on: nothing about location afterwards', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await ann.toggle('Alerts for new gigs');
  ann.device.locationOn = false;
  let goOn = () => {};
  // The first thing the switch waits for: forgetting that sharing was once refused
  jest
    .spyOn(ann.device.storage!, 'removeItem')
    .mockImplementationOnce(() => new Promise<void>((resolve) => (goOn = resolve)));
  await ann.toggle('Alerts for new gigs');
  await logOut(ann);
  goOn();
  await sleep(500);
  expect(ann.news()).toEqual([]);
});
