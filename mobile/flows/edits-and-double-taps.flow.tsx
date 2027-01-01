import { mailedCode, mailsTo, Network, phoneFor, type Phone } from './support';
import { accept, emailFor, neighbours, openMyGig, openNearbyGig, postGig, somewhere } from './support/people';
import { PIN } from './support/pin';

const PASSWORD = 'Sunny123day';
/** Long enough that a second tap lands while the first is still on its way. */
const SLOW_MS = 150;

async function pause(phone: Phone, times = 10) {
  for (let i = 0; i < times; i++) await phone.rest();
}

/** Tap, and tap again as soon as the screen has reacted, if the button still takes it. */
async function doubleTap(phone: Phone, label: string) {
  await phone.tap(label);
  const again = phone.buttons().find((button) => button.includes(label));
  if (again) await phone.tapNow(again);
}

/** Let everything arrive; a second pop-up would show up by then. */
async function onlyOnce(phone: Phone, title: string) {
  await phone.dialogSays(title);
  await pause(phone);
  expect(phone.device.dialogs.map((dialog) => dialog.title)).toEqual([title]);
  await phone.answer(title);
}

test('the gig is reworded while the helper has it open, and again as they accept', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  await postGig(ann, 'Carry one box');
  await openNearbyGig(ben, 'Carry one box');
  await openMyGig(ann, 'Carry one box');
  await ann.tap('Edit gig');
  await ann.sees("The reward can't be changed after posting.");
  await ann.type('What do you need done?', 'Carry two boxes');
  await ann.type('Details (optional)', 'Third floor, no lift');
  await ann.tap('Save changes');
  await ann.savedChanges();
  await ann.sees('Third floor, no lift');

  await ben.leaveAndReturn();
  await ben.sees('Carry two boxes');
  await ben.sees('Third floor, no lift');
  await ben.sees('Accept for $20');

  // Ann is typing another change when Ben takes it
  await ann.tap('Edit gig');
  await ann.type('What do you need done?', 'Carry ten boxes');
  await accept(ben);
  await ben.sees('Carry two boxes');
  await ben.sees('Third floor, no lift');

  await ann.answer('Gig updated');
  await ann.tap('Save changes');
  const refusal = await ann.answer('Could not save your changes');
  await ann.tap('Close');
  await ann.sees('In progress');
  await ann.sees('Carry two boxes');
  await ben.doesNotSee('Carry ten boxes');
  // In words for people, not the names the server uses
  expect(refusal.message).not.toMatch(/PENDING|ACCEPTED|CANCELLED|status/);
});

test('double tap on "Set up payouts" opens the bank page once', async () => {
  const network = await Network.start();
  try {
    const ben = phoneFor('Ben', network);
    ben.device.location = somewhere();
    await ben.openApp();
    await ben.tap('Create account');
    await ben.type('Name', 'Ben');
    await ben.type('Email', emailFor('Ben'));
    await ben.type('Password', PASSWORD);
    await ben.type('Confirm password', PASSWORD);
    await ben.tap('Create account');
    await ben.tap("I'll do this later");
    await ben.tap('Wallet');
    await ben.sees('Not set up yet');

    network.delayMs = SLOW_MS;
    await doubleTap(ben, 'Set up payouts');
    for (let i = 0; i < 100 && !ben.device.openedLinks.length; i++) await ben.rest();
    await pause(ben, 15);
    expect(ben.device.openedLinks).toHaveLength(1);
  } finally {
    network.stop();
  }
});

test('double taps on the other main buttons: nothing happens or opens twice', async () => {
  const network = await Network.start();
  try {
    const location = somewhere();
    const email = emailFor('Ann', 'example.com');
    const ann = phoneFor('Ann', network);
    const ben = phoneFor('Ben', network);
    for (const phone of [ann, ben]) {
      phone.device.location = { ...location };
      await phone.openApp();
    }
    network.delayMs = SLOW_MS;

    await doubleTap(ann, 'Create account');
    await ann.type('Name', 'Ann');
    await ann.type('Email', email);
    await ann.type('Password', PASSWORD);
    await ann.type('Confirm password', PASSWORD);
    await doubleTap(ann, 'Create account');
    await ann.sees('Check your email');
    await pause(ann);
    expect(mailsTo(email)).toBe(1);
    await ann.type('6-digit code', await mailedCode(email));
    await doubleTap(ann, 'Verify email');
    await onlyOnce(ann, 'Email verified');

    await ben.tap('Create account');
    await ben.type('Name', 'Ben');
    await ben.type('Email', emailFor('Ben'));
    await ben.type('Password', PASSWORD);
    await ben.type('Confirm password', PASSWORD);
    await doubleTap(ben, 'Create account');
    await doubleTap(ben, "I'll do this later");

    await doubleTap(ann, 'Post a gig');
    await ann.type('What do you need done?', 'Twice shy');
    await ann.type('Reward in dollars', '20');
    ann.device.card = 'cancel';
    await doubleTap(ann, 'Continue to payment');
    await onlyOnce(ann, 'Payment needed');
    await ann.tap('My gigs');
    await doubleTap(ann, 'Twice shy');
    await ann.sees('Requester');
    ann.device.card = 'pay';
    await doubleTap(ann, 'Pay $20.00 to publish');
    await onlyOnce(ann, 'Payment received');
    expect(ann.device.sheetsShown).toBe(2);
    await doubleTap(ann, 'Edit gig');
    await ann.type('Details (optional)', 'Once is enough');
    await doubleTap(ann, 'Save changes');
    await ann.sees('Once is enough');
    await pause(ann);
    expect(ann.device.dialogs).toEqual([]);
    // One step back is the list again, so the gig opened once
    await ann.goBack();
    await ann.sees('Posted (1)');
    await ann.tap(/Twice shy/);

    await openNearbyGig(ben, 'Twice shy');
    await ben.goBack();
    await ben.tap('Map');
    await ben.tap(PIN);
    await doubleTap(ben, 'Twice shy');
    await ben.sees('Requester');
    await ben.goBack();
    await ben.sees('1 gig within 2 km');
    await ben.tap('Twice shy');
    await accept(ben);
    await ann.answer('Gig updated');

    await doubleTap(ben, 'Chat with Ann');
    await ben.type('Type a message', 'On my way');
    await doubleTap(ben, 'send');
    await ben.sees('On my way');
    await pause(ben);
    expect(ben.lines().filter((line) => line === 'On my way')).toHaveLength(1);
    await ben.goBack();
    await ben.sees('Helper');
    await ben.tap('Mark as done');
    await ben.answer('Work finished?', 'Mark as done');
    await ben.sees('Waiting for confirmation');
    await ann.answer('Gig updated');
    await ann.tap("Confirm it's done");
    await ann.answer('Is the work done?', 'Complete');
    await onlyOnce(ann, 'Gig completed');
    await ben.answer('Gig updated');

    await ann.goBack();
    await ann.tap('Profile');
    await ann.type('Name', 'Annie');
    await doubleTap(ann, 'Save changes');
    await onlyOnce(ann, 'Changes saved');
    await ann.tap('Log out');
    await ann.answer('Log out?', 'Log out');
    await doubleTap(ann, 'Forgot password?');
    await ann.type('Email', email);
    await doubleTap(ann, 'Send code');
    await ann.sees(/we sent it an 8-digit code/);
    await ann.type('8-digit code', await mailedCode(email, 8));
    await ann.type('New password', 'Rainy456day');
    await doubleTap(ann, 'Change password');
    await onlyOnce(ann, 'Password changed');
    await ann.type('Email or phone', email);
    await ann.type('Password', 'Rainy456day');
    await doubleTap(ann, 'Log in');
    await ann.sees('Gigs near you');
    await pause(ann);
    expect(ann.device.dialogs).toEqual([]);
  } finally {
    network.stop();
  }
});
