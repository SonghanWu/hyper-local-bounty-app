/**
 * Unusual but real phones and places: keyboards of other languages, other time
 * zones, a clock that gets corrected, the ends of the map, the edge of the
 * search distance, and text that isn't one Latin letter after another.
 */
import { database, mailedCode, phoneFor, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  fillInGig,
  logIn,
  logOut,
  neighbours,
  newcomer,
  openMyGig,
  openNearbyGig,
  PASSWORD,
  postGig,
  publicSpot,
  somewhere,
} from './support/people';
import { paidGig } from './support/seed';
import { happenedAt, phoneClock, phoneZone } from './support/time';
import { PIN } from './support/pin';

type Spot = { latitude: number; longitude: number };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(done: () => boolean, ms = 15_000) {
  for (const end = Date.now() + ms; !done() && Date.now() < end; ) await sleep(100);
}

/** What the number keyboard of an Arabic or Persian phone types. */
const arabicDigits = (text: string) => text.replace(/\d/g, (d) => String.fromCharCode(0x660 + Number(d)));
const persianDigits = (text: string) => text.replace(/\d/g, (d) => String.fromCharCode(0x6f0 + Number(d)));
const fullWidthDigits = (text: string) => text.replace(/\d/g, (d) => String.fromCharCode(0xff10 + Number(d)));

const field = (phone: Phone, label: string) =>
  phone.elements().find((n) => (n.type as string) === 'TextInput' && n.props.accessibilityLabel === label)?.props.value;

/** Fill in the gig form and say what came of it: the reward the server has, or what the form said. */
async function rewardPosted(ann: Phone, title: string, typed: string) {
  await fillInGig(ann, title, typed);
  await until(() => ann.device.dialogs.length > 0 || ann.reads('Enter a reward in dollars.'));
  if (ann.reads('Enter a reward in dollars.')) return 'Enter a reward in dollars.';
  await ann.answer('Gig posted');
  return Number((await ann.myGigs()).find((gig) => gig.title === title)!.rewardAmount);
}

// ── Keyboards of other languages ───────────────────────────────────────

test.each([
  ['Arabic digits', arabicDigits('25'), 25],
  ['Arabic digits and the Arabic decimal sign', `${arabicDigits('12')}\u066b${arabicDigits('50')}`, 12.5],
  ['Persian digits', persianDigits('30'), 30],
  ['full-width digits', fullWidthDigits('20'), 20],
])('a reward typed in %s is taken as the amount it says', async (_, typed, amount) => {
  const [ann] = await neighbours('Ann');
  expect(await rewardPosted(ann, `Reward ${amount}`, typed)).toBe(amount);
});

async function signUpUnverified(phone: Phone, email: string) {
  phone.device.location = somewhere();
  await phone.openApp();
  await phone.tap('Create account');
  await phone.type('Name', phone.owner);
  await phone.type('Email', email);
  await phone.type('Password', PASSWORD);
  await phone.type('Confirm password', PASSWORD);
  await phone.tap('Create account');
  await phone.sees('Check your email');
}

test('the mailed 6-digit code typed on an Arabic number keyboard verifies the email', async () => {
  const layla = phoneFor('ليلى');
  const email = emailFor('layla', 'example.com');
  await signUpUnverified(layla, email);
  await layla.paste('6-digit code', arabicDigits(await mailedCode(email)));
  // What stays in the field is what they see of their typing
  expect(field(layla, '6-digit code')).not.toBe('');
  await layla.tap('Verify email');
  await layla.answer('Email verified');
});

test('the 8-digit reset code typed on an Arabic number keyboard changes the password', async () => {
  const omar = phoneFor('عمر');
  const email = emailFor('omar');
  omar.device.location = somewhere();
  await newcomer(omar, omar.device.location, email);
  await logOut(omar);
  await omar.tap('Forgot password?');
  await omar.type('Email', email);
  await omar.tap('Send code');
  await omar.sees(/we sent it an 8-digit code/);
  await omar.paste('8-digit code', arabicDigits(await mailedCode(email, 8)));
  expect(field(omar, '8-digit code')).not.toBe('');
  await omar.type('New password', 'Rainy456day');
  await omar.tap('Change password');
  await omar.answer('Password changed');
});

test('a phone number given in Arabic digits at sign-up logs in typed either way', async () => {
  const sara = phoneFor('سارة');
  const email = emailFor('sara');
  const phone = `+1555${String(Math.floor(Math.random() * 1e7)).padStart(7, '0')}`;
  sara.device.location = somewhere();
  await sara.openApp();
  await sara.tap('Create account');
  await sara.type('Name', 'سارة');
  await sara.type('Email', email);
  await sara.type('Phone (optional)', `+${arabicDigits(phone.slice(1))}`);
  await sara.type('Password', PASSWORD);
  await sara.type('Confirm password', PASSWORD);
  await sara.tap('Create account');
  await sara.sees('Check your email');
  await sara.tap("I'll do this later");
  await logOut(sara);
  await logIn(sara, phone);
  await sara.sees('Gigs near you');
  await logOut(sara);
  await logIn(sara, arabicDigits(phone).replace('+', '+ '));
  await sara.sees('Gigs near you');
});

// ── The phone's language and time zone ─────────────────────────────────

const RealNumberFormat = Number.prototype.toLocaleString;
const realDateFormats = (['toLocaleString', 'toLocaleDateString'] as const).map(
  (name) => [name, Date.prototype[name]] as const,
);
/** Whatever is formatted without naming a language comes out in the phone's. */
function phoneLanguage(language: string) {
  Number.prototype.toLocaleString = function (locales?: any, options?: any) {
    return RealNumberFormat.call(this, locales ?? language, options);
  };
  for (const [name, real] of realDateFormats) {
    (Date.prototype as any)[name] = function (locales?: any, options?: any) {
      return (real as any).call(this, locales ?? language, options);
    };
  }
}
afterEach(() => {
  Number.prototype.toLocaleString = RealNumberFormat;
  for (const [name, real] of realDateFormats) (Date.prototype as any)[name] = real;
});

test.each(['de-DE', 'fr-FR', 'zh-CN', 'ar-EG'])(
  'a phone set to %s shows the same amounts and dates as any other',
  async (language) => {
    phoneLanguage(language);
    const [ann, ben] = await neighbours('Ann', 'Ben');
    const id = await paidGig(ann, `Language ${language}`, 12.5);
    happenedAt(id, 'createdAt', new Date('2026-03-04T12:00:00Z'));
    phoneZone('UTC');
    await openNearbyGig(ben, `Language ${language}`);
    await ben.sees('Accept for $12.50');
    await ben.sees('Mar 4, 2026, 12:00 PM');
    expect(ben.reads(/^The helper receives \$10\.62 /)).toBe(true);
    await ann.tap('Wallet');
    await ann.sees(`Paid: Language ${language}`);
    await ann.sees('−$12.50');
  },
);

test.each([
  ['Pacific/Honolulu', 'Jan 15, 2026', '12:30 AM'],
  ['Asia/Kathmandu', 'Jan 15, 2026', '4:15 PM'],
  ['Pacific/Kiritimati', 'Jan 16, 2026', '12:30 AM'],
])('%s: list and gig page give the local day and time of an older gig', async (zone, day, time) => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  const title = `Old gig ${zone.split('/')[1]}`;
  const id = await paidGig(ann, title);
  happenedAt(id, 'createdAt', new Date('2026-01-15T10:30:00Z'));
  phoneZone(zone);
  await ben.pullToRefresh();
  await ben.sees(new RegExp(`posted ${day}$`));
  await ben.tap(title);
  await ben.sees(`${day}, ${time}`);
});

test('a gig finished 72 hours later across both US clock changes reads in wall-clock time', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  const id = await paidGig(ann, 'Across the clock change');
  await openNearbyGig(ben, 'Across the clock change');
  await accept(ben);
  await ben.goBack();
  await ben.call('post', `/orders/${id}/mark-done`);
  await ann.call('post', `/orders/${id}/complete`);
  phoneZone('America/New_York');
  for (const [done, completed, shownDone, shownCompleted] of [
    ['2026-03-07T17:00:00Z', '2026-03-10T17:00:00Z', 'Mar 7, 2026, 12:00 PM', 'Mar 10, 2026, 1:00 PM'],
    ['2026-10-30T16:00:00Z', '2026-11-02T16:00:00Z', 'Oct 30, 2026, 12:00 PM', 'Nov 2, 2026, 11:00 AM'],
  ]) {
    happenedAt(id, 'doneAt', new Date(done));
    happenedAt(id, 'completedAt', new Date(completed));
    await openMyGig(ann, 'Across the clock change');
    await ann.sees(shownDone);
    await ann.sees(shownCompleted);
    await ann.goBack();
  }
});

// ── The phone's clock is corrected while the app is open ───────────────

const lastPosition = (email: string) =>
  database('SELECT "lastLatitude"::float8 AS latitude FROM users WHERE email = $1', [email])[0]?.latitude;

test.each([
  ['left alone', 0],
  ['corrected back by 3 hours', 3],
])('sharing my location, the clock %s: the server still hears where the phone moves', async (_, hoursFast) => {
  phoneClock(hoursFast);
  const spot = somewhere();
  const email = emailFor('Ben');
  const ben = await newcomer(phoneFor('Ben'), spot, email);
  await ben.toggle('Share my location');
  await ben.walkTo({ ...spot, latitude: spot.latitude + 0.01 });
  await until(() => Math.abs(lastPosition(email) - (spot.latitude + 0.01)) < 1e-6);
  expect(lastPosition(email)).toBeCloseTo(spot.latitude + 0.01, 5);

  // The phone sets its clock right from the network
  phoneClock(0);
  await ben.walkTo({ ...spot, latitude: spot.latitude + 0.05 });
  // The app tells the server at most every 5 seconds
  await until(() => Math.abs(lastPosition(email) - (spot.latitude + 0.05)) < 1e-6);
  expect(lastPosition(email)).toBeCloseTo(spot.latitude + 0.05, 5);
});

// ── The ends of the map ────────────────────────────────────────────────

/** Where "Open in Maps" sends them. */
async function mapsLink(phone: Phone): Promise<Spot> {
  await phone.tap('Open in Maps');
  const link = phone.device.openedLinks.at(-1)!;
  const [latitude, longitude] = link.match(/(?:daddr|destination)=([^&]+)/)![1].split(',').map(Number);
  return { latitude, longitude };
}

test.each([
  ['at exactly 0, 0', { latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0 }],
  ['just across the equator', { latitude: -0.0004, longitude: 32.5 }, { latitude: 0.0004, longitude: 32.5 }],
  ['on Svalbard, far north', { latitude: 78.223, longitude: 15.6469 }, { latitude: 78.223, longitude: 15.68 }],
])('a gig %s: list, map, gig page, Maps and accepting all work', async (where, there, here) => {
  const ann = await newcomer(phoneFor('Ann'), there);
  const title = `Gig ${where}`;
  const id = await paidGig(ann, title);
  const ben = await newcomer(phoneFor('Ben'), here);
  await ben.sees(title);
  await ben.tap('Map');
  await ben.sees(/^1 gig within/);
  await ben.tap(PIN);
  await ben.sees(/ away$/);
  await ben.tap(title);
  await ben.sees('Requester');
  const before = await mapsLink(ben);
  expect(before).toEqual(publicSpot(there));
  await accept(ben);
  const after = await mapsLink(ben);
  expect(after.latitude).toBeCloseTo(there.latitude, 7);
  expect(after.longitude).toBeCloseTo(there.longitude, 7);
  await ann.call('post', `/orders/${id}/cancel`);
});

test('a gig a metre east of the 180° meridian (Taveuni, Fiji): Maps is sent a longitude that exists', async () => {
  const there = { latitude: -16.8, longitude: -179.99999 };
  const ann = await newcomer(phoneFor('Ann'), there);
  const id = await paidGig(ann, 'On the date line');
  const ben = await newcomer(phoneFor('Ben'), { latitude: -16.8, longitude: 179.999 });
  await openNearbyGig(ben, 'On the date line');
  const link = await mapsLink(ben);
  // Out of the way of the next run
  await ann.call('post', `/orders/${id}/cancel`);
  expect(link.longitude).toBeGreaterThanOrEqual(-180);
  expect(link.longitude).toBeLessThanOrEqual(180);
});

test('a phone that gives no accuracy at all: posting, finding and the far-away warning still work', async () => {
  const spot = somewhere();
  const ann = phoneFor('Ann');
  const ben = phoneFor('Ben');
  ann.device.accuracy = ben.device.accuracy = null as unknown as number;
  await newcomer(ann, spot);
  await newcomer(ben, spot);
  await postGig(ann, 'No accuracy');
  await openNearbyGig(ben, 'No accuracy');
  await accept(ben);
  await ben.goHome();
  await ben.toggle('Share my location');
  await ben.walkTo({ ...spot, latitude: spot.latitude + 0.02 });
  await ben.answer('You are far from this gig');
});

// ── The edge of the search distance ────────────────────────────────────

/** A spot from which the server measures the only gig around as this far away. */
async function metersFrom(scout: Phone, gig: Spot, meters: number): Promise<Spot> {
  let latitude = gig.latitude + meters / 111_100;
  for (let i = 0; i < 6; i++) {
    const { orders } = await scout.call(
      'get',
      `/orders/nearby?latitude=${latitude}&longitude=${gig.longitude}&radius=2000`,
    );
    latitude += (meters - orders[0].distance) / 111_100;
  }
  return { latitude, longitude: gig.longitude };
}

/** Ben, standing this far from Ann's gig. */
async function atDistance(meters: number, title: string) {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  await paidGig(ann, title);
  const ben = await newcomer(phoneFor('Ben'), spot);
  ben.device.location = await metersFrom(ben, spot, meters);
  await ben.closeApp();
  await ben.openApp();
  await ben.sees('Gigs near you');
  return ben;
}

test('999 m away: the gig is in the 1 km list and on the 1 km map', async () => {
  const ben = await atDistance(999, 'Just inside');
  await ben.sees('999 m away, posted just now');
  await ben.tap('Map');
  await ben.tap('1 km');
  await ben.sees('1 gig within 1 km');
});

test('1001 m away: not in the 1 km list or map, but in the 2 km ones', async () => {
  const ben = await atDistance(1001, 'Just outside');
  await ben.sees('No gigs within 1 km');
  await ben.tap('Map');
  await ben.tap('1 km');
  await ben.sees('0 gigs within 1 km');
  await ben.tap('Nearby');
  await ben.tap('2 km');
  await ben.sees('1 km away, posted just now');
});

test('999.7 m away reads "1 km", not "1000 m"', async () => {
  const ben = await atDistance(999.75, 'Nearly a kilometre');
  await ben.tap('2 km');
  await ben.sees(/ away, posted/);
  expect(ben.lines().find((line) => / away, posted/.test(line))).toBe('1 km away, posted just now');
});

// ── Names and words that aren't one Latin letter after another ─────────

test.each([
  ['a flag', '🇩🇪'],
  ['a family', '👨‍👩‍👧‍👦'],
  ['a skin tone', '👩🏽'],
])('a name starting with %s: the round picture shows all of it', async (_, emoji) => {
  const spot = somewhere();
  const rosa = await newcomer(phoneFor(`${emoji} Rosa`), spot, emailFor('rosa'));
  const ben = await newcomer(phoneFor('Ben'), spot);
  await paidGig(rosa, `Picture ${emoji}`);
  await openNearbyGig(ben, `Picture ${emoji}`);
  await ben.sees(`${emoji} Rosa`);
  const lines = ben.lines();
  expect(lines[lines.indexOf(`${emoji} Rosa`) - 1]).toBe(emoji);
});

test('right-to-left text with numbers and emoji families reaches the other phone, chat and wallet unchanged', async () => {
  const spot = somewhere();
  const dana = await newcomer(phoneFor('דנה 👨‍👩‍👧‍👦'), spot, emailFor('dana'));
  const yusuf = await newcomer(phoneFor('يوسف'), spot, emailFor('yusuf'));
  const title = 'להביא 2 ארגזים (קומה 3) 👨‍👩‍👧‍👦';
  const words = 'سأصل الساعة 5:30 👍🏽 Apt. #4';
  await postGig(dana, title);
  await openNearbyGig(yusuf, title);
  await openMyGig(dana, title);
  await accept(yusuf);
  await dana.answer('Gig updated');
  await dana.tap('Chat with يوسف');
  await yusuf.tap('Chat with דנה 👨‍👩‍👧‍👦');
  await chat(yusuf, words);
  await dana.sees(words);
  await dana.goBack();
  await dana.goBack();
  await dana.tap('Wallet');
  await dana.sees(`Paid: ${title}`);
});

test('nine emoji families fill a title to the limit of the field and are posted whole', async () => {
  const [ann, ben] = await neighbours('Ann', 'Ben');
  const title = '👨‍👩‍👧‍👦'.repeat(9);
  await postGig(ann, title);
  await openNearbyGig(ben, title);
  await ben.sees(title);
});

/** Post each of these as a gig and say which were refused. */
async function refused(phone: Phone, titles: string[]) {
  const no: string[] = [];
  for (const title of titles) {
    try {
      await phone.call('post', '/orders', { title, rewardAmount: 20, ...phone.device.location });
    } catch (error: any) {
      if (!/community guidelines/.test(error.response?.data?.message)) throw error;
      no.push(title);
    }
  }
  return no;
}

test('"帮Jack粉刷一下墙" (help Jack paint a wall) is not refused', async () => {
  const [ann] = await neighbours('Ann');
  // The first through the form, as a person would meet it
  await fillInGig(ann, '帮Jack粉刷一下墙');
  await ann.dialogSays(/./);
  expect(ann.device.dialogs.at(-1)!.title).toBe('Gig posted');
});

test.each(['OK 粉色那个就行', '帮我去看现代考古展排队', '帮忙去社区办证明'])(
  'the errand "%s" is not refused',
  async (title) => {
    const [ann] = await neighbours('Ann');
    expect(await refused(ann, [title])).toEqual([]);
  },
);

test('French: "Je suis en retard" (I am running late) can be said in the chat', async () => {
  const [ann, ben] = await neighbours('Amélie', 'Benoît');
  await postGig(ann, 'Aller chercher un colis');
  await openNearbyGig(ben, 'Aller chercher un colis');
  await accept(ben);
  await ben.tap('Chat with Amélie');
  await chat(ben, 'Désolé, je suis en retard de 5 minutes');
  await until(() => ben.device.dialogs.length > 0, 3000);
  expect(ben.device.dialogs.map((d) => `${d.title}: ${d.message}`)).toEqual([]);
  await ben.sees('Désolé, je suis en retard de 5 minutes');
});

