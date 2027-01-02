/** My gigs starts with what waits for an answer, then what is going on, then what is over. */
import { Faulty } from './support/faults';
import { phoneFor } from './support';
import { neighbours, newcomer, somewhere } from './support/people';
import { finishedGig, paidGig, setUpPayouts } from './support/seed';

const connections: Faulty[] = [];
afterEach(() => connections.splice(0).forEach((each) => each.stop()));

test('an old gig that needs an answer is not left below the finished ones', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await setUpPayouts(ben);
  const order = (phone: typeof ann) => phone.lines().filter((line) => /^(Old|New|Over) /.test(line));
  const look = async (phone: typeof ann, tab: RegExp) => {
    await phone.goHome();
    await phone.tap('My gigs');
    await phone.tap(tab);
    await phone.sees('Old fence');
    return order(phone);
  };
  const fence = await paidGig(ann, 'Old fence');
  await ben.call('post', `/orders/${fence}/accept`);
  await paidGig(ann, 'Old shed');
  await finishedGig(ann, ben, 'Over one', 20);
  await finishedGig(ann, ben, 'Over two', 20);
  await paidGig(ann, 'New pond');
  expect(await look(ann, /^Posted \(/)).toEqual(['New pond', 'Old shed', 'Old fence', 'Over two', 'Over one']);
  expect(await look(ben, /^Helping \(/)).toEqual(['Old fence', 'Over two', 'Over one']);

  await ben.call('post', `/orders/${fence}/mark-done`);
  await ann.sees("Ben says it's done: please check");
  expect(await look(ann, /^Posted \(/)).toEqual(['Old fence', 'New pond', 'Old shed', 'Over two', 'Over one']);

  await ann.call('post', `/orders/${fence}/complete`);
  expect(await look(ann, /^Posted \(/)).toEqual(['New pond', 'Old shed', 'Over two', 'Over one', 'Old fence']);
});

test("on the way to Stripe's page the button shows that it is working, and can't be tapped again", async () => {
  const line = await Faulty.start();
  connections.push(line);
  const ben = await newcomer(phoneFor('Ben', line), somewhere());
  await ben.tap('Wallet');
  await ben.sees('Not set up yet');
  const button = () => ben.elements().find(({ props }) => props.accessibilityLabel === 'Set up payouts')!.props.accessibilityState;
  line.next = 'slow';
  await ben.tapNow('Set up payouts');
  expect(button()).toMatchObject({ busy: true, disabled: true });
  await ben.until(() => ben.device.openedLinks.length > 0, "for Stripe's page");
  await ben.rest();
  expect(button()).toMatchObject({ busy: false, disabled: false });

  // Without an answer it can be tried again
  line.cut();
  await ben.tapNow('Set up payouts');
  await ben.answer('Could not open payout setup');
  expect(button()).toMatchObject({ busy: false, disabled: false });
});
