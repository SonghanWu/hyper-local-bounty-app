/** What changes while someone is elsewhere on the page, and what the largest text would cut. */
import { AccessibilityInfo } from 'react-native';
import { phoneFor, type Phone } from './support';
import { accept, chat, chatIsLive, finishPayoutSetup, newcomer, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';

const announced = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
const said = () => announced.mock.calls.map(([words]) => words);

const textIn = (node: any): string => (typeof node === 'string' ? node : node.children.map(textIn).join(''));
/** Every place these words are written, with the lines each is held to. */
const linesFor = (phone: Phone, words: string) =>
  phone
    .elements()
    .filter((n) => (n.type as string) === 'Text' && textIn(n) === words)
    .map((n) => n.props.numberOfLines);

async function twoWithAGig(title: string) {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const ben = await newcomer(phoneFor('Ben'), location);
  await postGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await openMyGig(ann, title);
  return [ann, ben];
}

test('a message that arrives in the open chat is read out, your own is not', async () => {
  const [ann, ben] = await twoWithAGig('Walk the dog');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chatIsLive(ann);
  await chatIsLive(ben);
  announced.mockClear();

  await chat(ben, 'At the door');
  await ann.sees('At the door');
  await ann.until(() => said().includes('Ben: At the door'), 'the message to be announced');
  // Only on the phone it came to, once
  expect(said().filter((words) => words.includes('At the door'))).toEqual(['Ben: At the door']);
});

test("a person's name is not cut short on the gig page or among the blocked", async () => {
  const [ann] = await twoWithAGig('Mow the lawn');
  await ann.sees('Helper');
  expect(linesFor(ann, 'Ben')).toEqual([undefined]);

  await ann.tap('Report or block');
  await ann.answer('Options', 'Block user');
  await ann.answer('Block Ben?', 'Block');
  await ann.answer('Blocked');
  await ann.goHome();
  await ann.tap('Profile');
  await ann.sees('Blocked people');
  expect(linesFor(ann, 'Ben')).toEqual([undefined]);
});

test('choosing a distance on the map says how many gigs there are', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const ben = await newcomer(phoneFor('Ben'), location);
  await postGig(ben, 'Rake the leaves');
  await ann.tap('Map');
  await ann.sees(/^1 gig within/);
  announced.mockClear();
  await ann.tap('500 m');
  // VoiceOver has to be told. TalkBack reads the live region by itself
  const isRead = () =>
    ann.device.os === 'ios'
      ? said().includes('1 gig within 500 m')
      : ann.elements().some((n) => n.props.accessibilityLiveRegion === 'polite' && textIn(n).includes('1 gig within 500 m'));
  await ann.until(isRead, 'the count to be read out');
});

test('payouts becoming ready after Stripe is announced', async () => {
  const ben = await newcomer(phoneFor('Ben'), somewhere());
  await ben.tap('Wallet');
  await ben.sees('Not set up yet');
  announced.mockClear();
  await ben.tap('Set up payouts');
  await finishPayoutSetup(ben);
  await ben.leaveAndReturn();
  await ben.sees('Ready to receive payments');
  await ben.sees('Sent to your bank on the 1st of each month, once you have $25 or more.');
  await ben.until(() => said().includes('Payouts: Ready to receive payments'), 'the new state to be announced');
});

test('a notice and a step of the history are each read in one piece', async () => {
  const [ann, ben] = await twoWithAGig('Paint the fence');
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.answer('Gig updated');
  await ann.sees('Is the work done?');
  const inOne = (first: string, then: RegExp) =>
    ann.elements().some((n) => n.props.accessible === true && textIn(n).startsWith(first) && then.test(textIn(n)));
  expect({ notice: inOne('Is the work done?', /Confirm it or report/) }).toEqual({ notice: true });
  expect({ step: inOne('Accepted', /\d:\d\d/) }).toEqual({ step: true });
});
