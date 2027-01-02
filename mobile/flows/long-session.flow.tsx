/** One pair of people, gig after gig with every ending, and then the phone changes hands. */
import { database, phoneFor, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  logIn,
  logOut,
  newcomer,
  openMyGig,
  openNearbyGig,
  postGig,
  somewhere,
} from './support/people';

type Ending = 'Open' | 'Completed' | 'Cancelled';

/** What both people should find afterwards. */
const books = {
  posted: {} as Record<string, Ending>,
  helped: {} as Record<string, Ending>,
  paid: [] as string[],
  earned: [] as string[],
};

/** Each gig in the list on screen with the state written next to it. */
function rows(phone: Phone) {
  const found: Record<string, string> = {};
  for (const node of phone.elements()) {
    if (!node.props.onClick) continue;
    const texts = node.findAll((t) => (t.type as string) === 'Text').map((t) => t.children.join(''));
    if (texts[0] === '$20') found[texts[1]] = texts[texts.length - 1];
  }
  return found;
}

async function myGigs(phone: Phone, tab: 'Posted' | 'Helping', expected: Record<string, Ending>) {
  await phone.goHome();
  await phone.tap('My gigs');
  const count = Object.keys(expected).length;
  await phone.tap(new RegExp(`^${tab} \\(`));
  await phone.sees(`${tab} (${count})`);
  // The list is fetched again each time the tab opens
  for (let i = 0; i < 40 && JSON.stringify(sorted(rows(phone))) !== JSON.stringify(sorted(expected)); i++) {
    await phone.rest();
  }
  expect(rows(phone)).toEqual(expected);
}
const sorted = (o: Record<string, string>) => Object.entries(o).sort();

async function wallet(phone: Phone, lines: string[]) {
  await phone.goHome();
  await phone.tap('Wallet');
  const shown = () => phone.lines().filter((line) => /^(Paid|Refunded|Earned): |^[+−]\$/.test(line)).sort();
  const wanted = lines.flatMap((line) => line.split(' = ')).sort();
  for (let i = 0; i < 40 && shown().join() !== wanted.join(); i++) await phone.rest();
  expect(shown()).toEqual(wanted);
}

/** Lists, tab counts and wallet on both phones. */
async function check(ann: Phone, ben: Phone) {
  await myGigs(ann, 'Posted', books.posted);
  await myGigs(ann, 'Helping', {});
  await myGigs(ben, 'Helping', books.helped);
  await myGigs(ben, 'Posted', {});
  await wallet(ann, books.paid);
  await wallet(ben, books.earned);
}

const paid = (title: string) => books.paid.push(`Paid: ${title} = −$20.00`);
const refunded = (title: string) => books.paid.push(`Refunded: ${title} = +$20.00`);
const earned = (title: string) => books.earned.push(`Earned: ${title} = +$17.00`);

/** Posted, taken and talked about. Ann ends on her own gig page. */
async function start(ann: Phone, ben: Phone, title: string, previous?: string) {
  await ann.goHome();
  await ben.goHome();
  await postGig(ann, title);
  paid(title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await openMyGig(ann, title);
  await talk(ann, ben, title, previous);
}

async function talk(ann: Phone, ben: Phone, title: string, previous?: string) {
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ann, `About ${title}`);
  await ben.sees(`About ${title}`);
  await chat(ben, `Yes, ${title}`);
  await ann.sees(`Yes, ${title}`);
  if (previous) {
    expect(ann.reads(`Yes, ${previous}`)).toBe(false);
    expect(ben.reads(`About ${previous}`)).toBe(false);
  }
  await ann.goBack();
  await ben.goBack();
  ann.putAway();
  ben.putAway();
}

async function markDone(ann: Phone, ben: Phone) {
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  await ann.answer('Gig updated');
  await ann.sees('Is the work done?');
}

async function confirm(ann: Phone, ben: Phone) {
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await ann.answer('Gig completed');
  await ann.sees('Completed');
  await ben.answer('Gig updated');
  await ben.sees('Completed');
}

/** Nothing to press on a gig that is over, on either phone, but the chat of a completed one. */
function over(...phones: Phone[]) {
  for (const phone of phones) {
    for (const gone of [...(phone.reads('Completed') || phone.reads('The dispute is settled') ? [] : [/^Chat with/]), /^Accept/, 'Mark as done', "Confirm it's done", 'Cancel gig', 'Edit gig', 'Agree to cancel', 'Report a problem']) {
      expect({ owner: phone.owner, gone, there: phone.hasButton(gone) }).toEqual({ owner: phone.owner, gone, there: false });
    }
  }
}

function ended(title: string, how: Ending) {
  books.posted[title] = how;
  books.helped[title] = how;
}

async function askToCancel(ann: Phone, ben: Phone) {
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  await ben.answer('Gig updated');
  await ben.sees('Cancellation requested');
}

test('eight gigs in a row, every ending, then the phone changes hands: nothing is left over', async () => {
  const location = somewhere();
  const annEmail = emailFor('Ann');
  const benEmail = emailFor('Ben');
  const ann = await newcomer(phoneFor('Ann'), location, annEmail);
  const ben = await newcomer(phoneFor('Ben'), location, benEmail);

  // 1: finished
  await start(ann, ben, 'One');
  await markDone(ann, ben);
  await confirm(ann, ben);
  over(ann, ben);
  ended('One', 'Completed');
  earned('One');
  await check(ann, ben);

  // 2: the helper drops out, it opens again, the same helper takes it back and finishes
  await start(ann, ben, 'Two', 'One');
  await ben.tap('Cancel gig');
  await ben.answer('Drop out of this gig?', 'Drop out');
  await ben.answer('You dropped out');
  await ann.answer('Gig updated');
  await ann.sees('Open');
  expect(ann.hasButton(/^Chat with/)).toBe(false);
  books.posted.Two = 'Open';
  await check(ann, ben);
  await ben.goHome();
  await openNearbyGig(ben, 'Two');
  await accept(ben);
  // What the two said before is still there, e.g. the door code
  await ben.tap('Chat with Ann');
  await ben.sees('About Two');
  await ben.sees('Yes, Two');
  await ben.goBack();
  await openMyGig(ann, 'Two');
  await markDone(ann, ben);
  await confirm(ann, ben);
  over(ann, ben);
  ended('Two', 'Completed');
  earned('Two');
  await check(ann, ben);

  // 3: cancelled before anyone took it
  await ann.goHome();
  await postGig(ann, 'Three');
  paid('Three');
  await openMyGig(ann, 'Three');
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Gig cancelled');
  await ann.sees('Cancelled');
  over(ann);
  books.posted.Three = 'Cancelled';
  refunded('Three');
  await check(ann, ben);

  // 4: cancelled with the helper agreeing
  await start(ann, ben, 'Four', 'Two');
  await askToCancel(ann, ben);
  await ben.tap('Agree to cancel');
  await ben.answer('Agree to cancel?', 'Agree');
  await ben.sees('Cancelled');
  await ann.answer('Gig updated');
  await ann.sees('Cancelled');
  over(ann, ben);
  ended('Four', 'Cancelled');
  refunded('Four');
  await check(ann, ben);

  // 5: cancellation declined, then the helper gives up
  await start(ann, ben, 'Five', 'Four');
  await askToCancel(ann, ben);
  await ben.tap('Decline');
  await ben.answer('Decline cancellation?', 'Decline');
  await ben.sees('Cancellation declined');
  await ben.tap('Cancel gig');
  await ben.answer('Cancel this gig?', 'Cancel gig');
  await ben.answer('Gig cancelled');
  await ben.sees('Cancelled');
  await ann.sees('Cancelled');
  ann.putAway();
  over(ann, ben);
  ended('Five', 'Cancelled');
  refunded('Five');
  await check(ann, ben);

  // The next day: after three cancelled gigs she has to wait that long
  database(`UPDATE orders SET "paidCancelAt" = "paidCancelAt" - interval '1 day' WHERE "paidCancelAt" IS NOT NULL`);

  // 6: a problem is reported, then they sort it out and the requester confirms
  await start(ann, ben, 'Six', 'Five');
  await markDone(ann, ben);
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ann.sees('Problem reported');
  await ben.answer('Gig updated');
  await confirm(ann, ben);
  await ann.doesNotSee('Problem reported');
  await ben.doesNotSee('Problem reported');
  over(ann, ben);
  ended('Six', 'Completed');
  earned('Six');
  await check(ann, ben);

  // 7: a problem is reported and PinGig refunds it
  await start(ann, ben, 'Seven', 'Six');
  await ann.tap('Chat with Ben');
  await chat(ann, 'Not done [fake:refund]');
  await ann.sees('Not done [fake:refund]');
  await ann.goBack();
  await markDone(ann, ben);
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ben.answer('Gig updated');
  await ann.sees('Cancelled');
  await ben.sees('Cancelled');
  expect((await ben.answer('Gig updated')).message).toMatch(/refunded the requester/);
  ann.putAway();
  ben.putAway();
  over(ann, ben);
  ended('Seven', 'Cancelled');
  refunded('Seven');
  await check(ann, ben);

  // 8: left open, typed-but-unsent details and a changed distance, then the phone changes hands
  await ann.goHome();
  await postGig(ann, 'Eight');
  paid('Eight');
  books.posted.Eight = 'Open';
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', "Ann's unsent idea");
  await ann.tap('Close');
  await ann.tap('10 km');
  const away = { latitude: location.latitude + 0.05, longitude: location.longitude };
  await ann.tap('Profile');
  await ann.tap('Change password');
  await ann.type('Current password', 'Sunny123day');
  await logOut(ann);
  expect(ann.lines().filter((line) => /Ann|Sunny123day/.test(line))).toEqual([]);

  // Ben logs in on Ann's phone
  await logIn(ann, benEmail);
  await ann.sees('Gigs near you');
  await myGigs(ann, 'Helping', books.helped);
  await myGigs(ann, 'Posted', {});
  await wallet(ann, books.earned);
  await ann.tap('Profile');
  await ann.sees('Ben');
  expect(ann.lines()).not.toContain('Ann');
  await ann.tap('Change password');
  expect(ann.lines()).not.toContain('Sunny123day');
  await ann.tap('Nearby');
  await ann.tap('Post a gig');
  expect(ann.lines()).not.toContain("Ann's unsent idea");
  await ann.tap('Close');
  // Ben shares his location far from Ann's open gig: it is none of his business
  await ann.tap('Nearby');
  ann.device.notified.length = 0;
  ann.device.location = away;
  await ann.toggle('Share my location');
  for (let i = 0; i < 5; i++) await ann.rest();
  expect(ann.device.notified).toEqual([]);
  expect(ann.device.dialogs.map((d) => d.title)).toEqual([]);
  await ann.toggle('Share my location');
  ann.device.location = { ...location };

  // And Ann logs in again
  await ann.goHome();
  await logOut(ann);
  await logIn(ann, annEmail);
  await ann.sees('Gigs near you');
  await myGigs(ann, 'Posted', books.posted);
  await wallet(ann, books.paid);
});
