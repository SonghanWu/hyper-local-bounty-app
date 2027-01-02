import { phoneFor, type Phone } from './support';
import { chat, doOneGig, newcomer, openMyGig, openNearbyGig, postGig, somewhere, accept } from './support/people';

const android = (name: string) => phoneFor(name, undefined, 'android');

async function androidNeighbours() {
  const location = somewhere();
  return [await newcomer(android('Ann'), location), await newcomer(android('Ben'), location)] as const;
}

/** The back button leaves the app from here. */
async function backLeaves(phone: Phone) {
  const before = phone.device.exits;
  await phone.back();
  expect(phone.device.exits).toBe(before + 1);
}

test('a whole gig on two Android phones, then a report from the third page and a block', async () => {
  const [ann, ben] = await androidNeighbours();
  expect(ann.device.channels).toContain('default');
  await doOneGig(ann, ben, 'Carry a couch');

  await ben.tap('My gigs');
  await ben.tap(/^Helping \(/);
  await ben.tap('Carry a couch');
  await ben.tap('Report or block');
  await ben.answer('Options', 'Report');
  await ben.answer('Why are you reporting this?', 'More…');
  await ben.answer('Why are you reporting this?', 'More…');
  await ben.answer('Why are you reporting this?', 'Other');
  await ben.answer('Report sent');
  await ben.tap('Report or block');
  await ben.answer('Options', 'Block user');
  await ben.answer('Block Ann?', 'Block');
  await ben.answer('Blocked');
  await ben.sees('My gigs');
});

test('the back button through every screen, sheet and dialog', async () => {
  const ann = android('Ann');
  const location = somewhere();
  ann.device.location = location;
  await ann.openApp();
  for (const link of ['Create account', 'Forgot password?']) {
    await ann.tap(link);
    await ann.back();
    await ann.sees('New to PinGig?');
  }
  expect(ann.device.exits).toBe(0);
  await backLeaves(ann);
  await newcomer(ann, location);
  // Nothing behind the first tab: not the code screen, not the sign-up form
  await backLeaves(ann);
  await ann.sees('Gigs near you');

  for (const tab of ['Map', 'My gigs', 'Wallet', 'Profile']) {
    await ann.tap(tab);
    await ann.back();
    await ann.sees('Gigs near you');
  }

  // Closes the sheet, keeps what was typed
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'Half written');
  await ann.back();
  await ann.doesNotSee('What do you need done?');
  await ann.tap('Post a gig');
  await ann.sees('Half written');
  await ann.back();

  await postGig(ann, 'Mow the lawn');
  const ben = await newcomer(android('Ben'), location);
  await openNearbyGig(ben, 'Mow the lawn');
  await ben.tap('Report or block');
  await ben.back(); // closes the options, not the page
  await ben.sees('Requester');
  await ben.tap('Report or block');
  await ben.answer('Options', 'Report');
  await ben.back(); // and so with the reasons
  await ben.sees('Requester');
  expect(ben.device.dialogs).toHaveLength(0);
  await accept(ben);
  await ben.tap('Chat with Ann');
  await chat(ben, 'On my way');
  await ben.back();
  await ben.sees('Requester');
  await ben.back();
  await ben.sees('Gigs near you');

  await openMyGig(ann, 'Mow the lawn');
  await ann.tap('Cancel gig');
  await ann.back(); // says no to the question, not to the page
  await ann.sees('Mow the lawn');
  expect(ann.device.dialogs).toHaveLength(0);
  await ann.back();
  await ann.tap('Profile');
  await ann.tap('Log out');
  await ann.answer('Log out?', 'Log out');
  await ann.sees('New to PinGig?');
  // Never back into the account that just left
  await backLeaves(ann);
  await ann.sees('New to PinGig?');
});

test('an edit left with the back button changes nothing', async () => {
  const ann = await newcomer(android('Ann'));
  await postGig(ann, 'Original title');
  await openMyGig(ann, 'Original title');
  await ann.tap('Edit gig');
  await ann.type('What do you need done?', 'Never saved');
  await ann.back();
  await ann.sees('Original title');
  await ann.tap('Edit gig');
  await ann.sees('Original title');
  await ann.doesNotSee('Never saved');
  await ann.back();
  await ann.back();
  await ann.sees('Posted (1)');
  expect((await ann.myGigs())[0].title).toBe('Original title');
});

test('a tapped notification starts the app: back goes to the list, then out', async () => {
  const ann = await newcomer(android('Ann'));
  await postGig(ann, 'Tapped on Android');
  const [{ id }] = await ann.myGigs();
  await ann.closeApp();
  ann.device.startedFrom = id;
  await ann.openApp();
  await ann.sees('Requester');
  await ann.back();
  await ann.sees('Gigs near you');
  await backLeaves(ann);
});
