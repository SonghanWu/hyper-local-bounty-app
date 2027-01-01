import { Network, phoneFor, type Phone } from './support';
import { accept, chat, emailFor, fillInGig, neighbours, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';
import { unclear } from './support/walker';
import { PIN } from './support/pin';

const problems: string[] = [];
const look = (phone: Phone, where: string, onlyRead?: string[]) =>
  problems.push(...unclear(phone, where, onlyRead));
beforeEach(() => (problems.length = 0));

test('signing up and getting back in can be done by ear', async () => {
  const phone = phoneFor('Ann');
  phone.device.location = somewhere();
  await phone.openApp();
  look(phone, 'Log in');
  await phone.tap('Forgot password?');
  look(phone, 'Forgot password');
  await phone.type('Email', emailFor('Ann'));
  await phone.tap('Send code');
  await phone.sees(/we sent it an 8-digit code/);
  look(phone, 'New password');
  await phone.goBack();
  await phone.tap('Create account');
  look(phone, 'Create account');
  await phone.type('Name', 'Ann');
  await phone.type('Email', emailFor('Ann', 'example.com'));
  await phone.type('Password', 'Sunny123day');
  await phone.type('Confirm password', 'Sunny123day');
  await phone.tap('Create account');
  await phone.sees('Check your email');
  look(phone, 'Verify email');
  expect(problems).toEqual([]);
});

test('every tab and sheet can be used by ear', async () => {
  const [ann, ben, cy] = await neighbours('Ann', 'Ben', 'Cy');
  look(ann, 'Nearby, empty');
  await ann.tap('Post a gig');
  look(ann, 'New gig');
  await ann.tap('Close');
  await postGig(ben, 'Carry a sofa');
  await postGig(cy, 'Feed the cat');
  await postGig(ann, 'Sweep the yard');
  await openNearbyGig(ann, 'Carry a sofa');
  look(ann, "Someone else's gig");
  await ann.goBack();
  await ann.pullToRefresh();
  look(ann, 'Nearby');
  await ann.tap('Map');
  for (let i = 0; i < 50 && !ann.hasButton(PIN); i++) await ann.rest();
  // Two gigs, two pins: tap the first
  await ann.tapNow(PIN);
  expect(ann.hasButton('Close')).toBe(true);
  look(ann, 'Map with a gig picked');
  await ann.tap('My gigs');
  await ann.sees('Sweep the yard');
  look(ann, 'My gigs, posted');
  await ann.tap(/^Helping \(/);
  look(ann, 'My gigs, helping');
  await ann.tap('Wallet');
  await ann.sees('Paid: Sweep the yard');
  look(ann, 'Wallet');

  // Two people to unblock
  for (const [title, name] of [['Carry a sofa', 'Ben'], ['Feed the cat', 'Cy']]) {
    await ann.goHome();
    await openNearbyGig(ann, title);
    await ann.tap('Report or block');
    await ann.answer('Options', 'Block user');
    await ann.answer(`Block ${name}?`, 'Block');
    await ann.answer('Blocked');
  }
  await ann.tap('Profile');
  await ann.sees('Blocked people');
  look(ann, 'Profile with two people blocked');
  await ann.tap('Change password');
  look(ann, 'Changing the password');
  expect(problems).toEqual([]);
});

test('a gig from both sides, with its chat and edit sheet, can be used by ear', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Hang a picture');
  await openMyGig(ann, 'Hang a picture');
  look(ann, 'My open gig');
  await ann.tap('Edit gig');
  look(ann, 'Edit gig');
  await ann.tap('Close');
  await openNearbyGig(ben, 'Hang a picture');
  await accept(ben);
  await ann.answer('Gig updated');
  await ann.sees('In progress');
  look(ann, 'Requester, in progress');
  look(ben, 'Helper, in progress');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  look(ann, 'Empty chat');
  await chat(ann, 'Bring a drill');
  await chat(ann, 'And screws');
  await ben.sees('And screws');
  look(ben, 'Chat with messages', ['Bring a drill', 'And screws']);
  await ben.goBack();
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.answer('Gig updated');
  await ann.goBack();
  await ann.sees('Is the work done?');
  look(ann, 'Requester asked to confirm');
  expect(problems).toEqual([]);
});

test('while the app is working, the button keeps its name and says it is busy', async () => {
  const network = await Network.start();
  const ann = phoneFor('Ann', network);
  ann.device.location = somewhere();
  await ann.openApp();
  const button = (name: string) =>
    ann.elements().find((n) => n.props.onClick && n.props.accessibilityLabel === name)?.props.accessibilityState;

  await ann.type('Email or phone', emailFor('Nobody'));
  await ann.type('Password', 'Sunny123day');
  network.delayMs = 800;
  await ann.tap('Log in');
  expect(button('Log in')).toMatchObject({ busy: true, disabled: true });
  await ann.sees('Wrong email, phone number or password.');
  expect(button('Log in')).toMatchObject({ busy: false, disabled: false });
  network.stop();
});

test('paying: the button that waits says it is busy', async () => {
  const network = await Network.start();
  const ann = phoneFor('Ann', network);
  ann.device.location = somewhere();
  await ann.openApp();
  await ann.tap('Create account');
  await ann.type('Name', 'Ann');
  await ann.type('Email', emailFor('Ann'));
  await ann.type('Password', 'Sunny123day');
  await ann.type('Confirm password', 'Sunny123day');
  await ann.tap('Create account');
  await ann.tap("I'll do this later");
  await ann.sees('Gigs near you');
  ann.device.card = 'cancel';
  await fillInGig(ann, 'Wash the car');
  await ann.answer('Payment needed');
  await openMyGig(ann, 'Wash the car');
  network.delayMs = 800;
  ann.device.card = 'pay';
  await ann.tap(/^Pay /);
  const pay = ann.elements().find((n) => n.props.onClick && /^Pay /.test(n.props.accessibilityLabel ?? ''));
  expect(pay?.props.accessibilityState).toMatchObject({ busy: true, disabled: true });
  network.delayMs = 0;
  await ann.answer('Payment received');
  network.stop();
});
