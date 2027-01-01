/** An App Store or Google Play reviewer with the shared demo accounts, and the one who comes after. */
import { phoneFor, type Phone } from './support';
import { chat, logIn, logOut, openMyGig, openNearbyGig, PASSWORD, signUp, somewhere } from './support/people';

type Spot = { latitude: number; longitude: number };
/** Words a fixed app may use to say that this is practice. */
const PRACTICE = /demo|no (real )?money|practice|test account/i;

/** Each test has two accounts of its own (see start-backend.js). */
const pair = (n: number) => [`team+review_flow${2 * n}@pin-gig.com`, `team+review_flow${2 * n + 1}@pin-gig.com`];

async function phone(name: string, spot: Spot, setUp: (p: Phone) => void = () => {}) {
  const p = phoneFor(name);
  p.device.location = { ...spot };
  setUp(p);
  await p.openApp();
  return p;
}

/** The two accounts as we hand them to the store: made, verified, then logged out. */
async function handedOver(n: number, spot: Spot) {
  const emails = pair(n);
  for (const [i, email] of emails.entries()) {
    const p = await phone(['Rae', 'Sam'][i], spot);
    await signUp(p, email);
    await p.sees('Gigs near you');
    await p.closeApp();
  }
  return emails;
}

async function reviewer(emails: string[], spot: Spot, setUp?: (p: Phone) => void) {
  const phones: Phone[] = [];
  for (const [i, email] of emails.entries()) {
    const p = await phone(['Rae', 'Sam'][i], spot, setUp);
    await logIn(p, email);
    await p.sees('Gigs near you');
    phones.push(p);
  }
  return phones as [Phone, Phone];
}

async function fill(p: Phone, title: string) {
  await p.tap('Nearby');
  await p.tap('Post a gig');
  await p.type('What do you need done?', title);
  await p.type('Reward in dollars', '20');
}
const SUBMIT = /^(Continue to payment|Post gig)$/;

async function post(p: Phone, title: string) {
  await fill(p, title);
  await p.tap(SUBMIT);
  await p.answer('Gig posted');
}

async function accept(p: Phone) {
  await p.tap(/^Accept for \$/);
  await p.answer('Accept this gig?', 'Accept');
  await p.answer('Gig accepted');
  await p.sees('In progress');
}

/** Rae posts, Sam takes it, both have the gig open. */
async function underWay(rae: Phone, sam: Phone, title: string) {
  await post(rae, title);
  await openNearbyGig(sam, title);
  await openMyGig(rae, title);
  await accept(sam);
  await rae.answer('Gig updated');
  await rae.sees('Chat with Sam');
}

async function finish(rae: Phone, sam: Phone) {
  const asked: string[] = [];
  await sam.tap('Mark as done');
  asked.push((await sam.answer('Work finished?', 'Mark as done')).message ?? '');
  asked.push((await rae.answer('Gig updated')).message ?? '');
  await rae.tap("Confirm it's done");
  asked.push((await rae.answer('Is the work done?', 'Complete')).message ?? '');
  asked.push((await rae.answer('Gig completed')).message ?? '');
  asked.push((await sam.answer('Gig updated')).message ?? '');
  await sam.sees('Completed');
  return asked;
}

test('location and notifications refused: every tab still says what is going on, and links open', async () => {
  const spot = somewhere();
  const emails = await handedOver(0, spot);
  const [rae] = await reviewer(emails, spot, (p) => {
    p.device.locationAllowed = false;
    p.device.locationCanAskAgain = false;
    p.device.notificationsAllowed = false;
  });
  await rae.sees('Turn on location');
  await rae.tap('Map');
  await rae.answer('Turn on location');
  await rae.sees('Turn on location to see gigs');
  await rae.tap('My gigs');
  await rae.sees("You haven't posted a gig yet");
  await rae.tap('Wallet');
  await rae.sees('No payments yet');
  await rae.tap('Profile');
  for (const link of ['Help and support', 'Terms of Use', 'Privacy Policy']) await rae.tap(link);
  expect(rae.device.openedLinks).toEqual([
    'https://pin-gig.com/support',
    'https://pin-gig.com/terms',
    'https://pin-gig.com/privacy',
  ]);

  await fill(rae, 'Nowhere to put it');
  await rae.tap(SUBMIT);
  await rae.answer('Location needed');
  await rae.sees('What do you need done?');
  await rae.tap('Close');

  rae.device.locationAllowed = true;
  await rae.tap('Try again');
  await rae.sees(/^No gigs within/);
});

test('report, block, unblock and the word filter all work, in plain words', async () => {
  const spot = somewhere();
  const [rae, sam] = await reviewer(await handedOver(1, spot), spot);

  await fill(rae, 'Sell me some cocaine');
  await rae.tap(SUBMIT);
  expect((await rae.answer('Could not post your gig')).message).toMatch(/community guidelines/);
  await rae.tap('Close');
  await underWay(rae, sam, 'Water the ferns');

  await rae.tap('Chat with Sam');
  await sam.tap('Chat with Rae');
  await chat(sam, 'want some porn');
  expect((await sam.answer('Message not sent')).message).toMatch(/community guidelines/);
  await chat(sam, 'On my way');
  await rae.sees('On my way');
  await rae.tap('Report or block');
  await rae.answer('Options', 'Report');
  await rae.answer('Why are you reporting this?', 'Harassment');
  expect((await rae.answer('Report sent')).message).toMatch(/24 hours/);
  await rae.tap('Report or block');
  await rae.answer('Options', 'Block user');
  await rae.answer('Block Sam?', 'Block');
  await rae.answer('Blocked');
  await rae.sees('In progress');

  await rae.goBack();
  await rae.tap('Profile');
  await rae.type('Name', 'Porn Star');
  await rae.tap('Save changes');
  expect((await rae.answer('Could not save your changes')).message).toMatch(/community guidelines/);
  await rae.tap(/^Unblock /);
  await rae.answer('Unblock Sam?', 'Unblock');
  await rae.doesNotSee('Blocked people');
});

test('a day later: the next reviewer can finish, cancel and post despite what was left behind', async () => {
  const spot = somewhere();
  const emails = await handedOver(2, spot);
  const [rae, sam] = await reviewer(emails, spot);
  await underWay(rae, sam, 'Left half done');
  await rae.goBack();
  await post(rae, 'Left open');
  await sam.goBack();
  await logOut(rae);
  await rae.closeApp();
  await sam.closeApp();

  const [next, other] = await reviewer(emails, spot);
  await openMyGig(next, 'Left half done');
  await openMyGig(other, 'Left half done', 'Helping');
  await finish(next, other);
  await next.goBack();
  await openMyGig(next, 'Left open');
  await next.tap('Cancel gig');
  await next.answer('Cancel this gig?', 'Cancel gig');
  await next.answer('Gig cancelled');
  await next.sees('Cancelled');
  await next.goBack();
  await post(next, 'Fresh one');
});

// Money. PinGig takes and sends none for these accounts, so no screen should say it does.

test('demo account: the post form must not promise a card payment', async () => {
  const spot = somewhere();
  const [rae] = await reviewer(await handedOver(3, spot), spot);
  await fill(rae, 'Free of charge');
  await rae.sees('Reward in dollars');
  const claims = [...rae.lines(), ...rae.buttons()].filter((l) => /to payment|You pay the reward|held until/i.test(l));
  expect(claims).toEqual([]);
});

test('demo account: the wallet must not show money that never moved', async () => {
  const spot = somewhere();
  const [rae, sam] = await reviewer(await handedOver(4, spot), spot);
  await underWay(rae, sam, 'Pretend job');
  await finish(rae, sam);
  const seen: Record<string, string[]> = {};
  for (const [who, p, row] of [['Rae', rae, /^Paid: /], ['Sam', sam, /^Earned: /]] as const) {
    await p.goBack();
    await p.tap('Wallet');
    await p.sees(row);
    const money = p.lines().filter((l) => /^[+−]\$|^Ready to receive payments$/.test(l));
    seen[who] = p.reads(PRACTICE) ? [] : money;
  }
  expect(seen).toEqual({ Rae: [], Sam: [] });
});

test('demo account: finishing and cancelling must not promise payments or refunds', async () => {
  const spot = somewhere();
  const [rae, sam] = await reviewer(await handedOver(5, spot), spot);
  await underWay(rae, sam, 'Paid in words only');
  const said = await finish(rae, sam);
  await rae.goBack();
  await sam.goBack();
  await underWay(rae, sam, 'Called off');
  await rae.tap('Cancel gig');
  said.push((await rae.answer('Cancel this gig?', 'Cancel gig')).message ?? '');
  const claim = /releases the reward|gets the reward|you (are|were) paid|is paid|refunded/i;
  expect(said.filter((text) => claim.test(text) && !PRACTICE.test(text))).toEqual([]);
});

// Whatever one reviewer tries, the accounts in the store listing must still work for the next.

test('shared review account: changing the password must not lock the next reviewer out', async () => {
  const spot = somewhere();
  const emails = await handedOver(6, spot);
  const rae = await phone('Rae', spot);
  await logIn(rae, emails[0]);
  await rae.sees('Gigs near you');
  await rae.tap('Profile');
  await rae.tap('Change password');
  await rae.type('Current password', PASSWORD);
  await rae.type('New password', 'Rainy456day');
  await rae.type('Confirm new password', 'Rainy456day');
  await rae.tap('Save changes');
  await rae.answer(/Changes saved|Could not save your changes/);

  const next = await phone('Next', spot);
  await logIn(next, emails[0]);
  await next.sees(/^(Gigs near you|Wrong email, phone number or password.*|.*(wrong|incorrect).*)$/i);
  expect(next.reads('Gigs near you')).toBe(true);
});

test('shared review account: deleting it locks the next reviewer out', async () => {
  const spot = somewhere();
  const [, email] = await handedOver(7, spot);
  const sam = await phone('Sam', spot);
  await logIn(sam, email);
  await sam.sees('Gigs near you');
  await sam.tap('Profile');
  await sam.tap('Delete account');
  await sam.answer('Delete account?', 'Delete');
  await sam.answer(/Account deleted|Could not delete account/);

  const next = await phone('Next', spot);
  await logIn(next, email);
  await next.sees(/^(Gigs near you|Wrong email, phone number or password.*|.*(wrong|incorrect).*)$/i);
  expect(next.reads('Gigs near you')).toBe(true);
});
