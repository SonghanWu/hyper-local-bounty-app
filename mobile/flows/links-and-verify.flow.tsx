/** Links and promises against the website and the server, and verifying the email late. */
import fs from 'fs';
import path from 'path';
import { mailedCode, phoneFor, type Phone } from './support';
import { emailFor, newcomer, openMyGig, openNearbyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const ROOT = path.resolve(__dirname, '../..');
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
/** A page of the website as a person reads it. */
const page = (file: string) =>
  read(`website/${file}`)
    .replace(/<(style|script)[\s\S]*?<\/\1>/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ');

/** The website file behind an address, as Vercel serves it with clean addresses. */
function served(url: string) {
  const { protocol, host, pathname } = new URL(url);
  expect([protocol, host]).toEqual(['https:', 'pin-gig.com']);
  return `website${pathname}.html`;
}

const lastLink = (phone: Phone) => phone.device.openedLinks[phone.device.openedLinks.length - 1];

/** Signed up, but skipped the mailed code. */
async function unverified(name: string, location = somewhere()) {
  const phone = phoneFor(name);
  phone.device.location = { ...location };
  await phone.openApp();
  const email = emailFor(name, 'example.com');
  await phone.tap('Create account');
  await phone.type('Name', name);
  await phone.type('Email', email);
  await phone.type('Password', 'Sunny123day');
  await phone.type('Confirm password', 'Sunny123day');
  await phone.tap('Create account');
  await phone.sees('Check your email');
  await phone.tap("I'll do this later");
  await phone.sees('Gigs near you');
  return { phone, email };
}

async function verifyNow(phone: Phone, email: string) {
  await phone.answer('Verify your email first', 'Send code');
  await phone.sees('Check your email');
  await phone.type('6-digit code', await mailedCode(email));
  await phone.tap('Verify email');
  await phone.answer('Email verified');
  for (let i = 0; i < 5; i++) await phone.rest();
}

test('every link and mail address leads somewhere real, on iPhone and Android', async () => {
  for (const config of ['vercel.json', 'website/vercel.json']) {
    expect(JSON.parse(read(config)).cleanUrls).toBe(true);
  }
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  await ann.tap('Profile');
  for (const [label, file] of [['Help and support', 'support'], ['Terms of Use', 'terms'], ['Privacy Policy', 'privacy']]) {
    await ann.tap(label);
    expect(served(lastLink(ann))).toBe(`website/${file}.html`);
    expect(fs.existsSync(path.join(ROOT, served(lastLink(ann))))).toBe(true);
  }

  // Where Stripe sends people after the bank form, and the way back into the app
  const payments = read('backend/src/payments/payments.service.ts');
  const returns = [...payments.matchAll(/STRIPE_CONNECT_\w+_URL'\) \?\? '([^']+)'/g)].map((m) => m[1]);
  expect(returns).toHaveLength(2);
  const scheme = JSON.parse(read('mobile/app.json')).expo.scheme;
  for (const url of returns) {
    expect(read(served(url))).toContain(`href="${scheme}://`);
  }

  // One mail address, the same in the app, the server and the website
  const addresses = ['website/support.html', 'website/terms.html', 'website/privacy.html', 'website/delete-account.html',
    'mobile/src/screens/OrderDetailScreen.tsx']
    .flatMap((file) => read(file).match(/[\w+.-]+@pin-gig\.com/g) ?? []);
  expect(new Set(addresses)).toEqual(new Set(['team@pin-gig.com']));

  await paidGig(ann, 'On the map');
  for (const [os, pattern] of [
    ['ios', /^https:\/\/maps\.apple\.com\/\?daddr=([-\d.]+),([-\d.]+)$/],
    ['android', /^https:\/\/www\.google\.com\/maps\/dir\/\?api=1&destination=([-\d.]+),([-\d.]+)$/],
  ] as const) {
    const phone = phoneFor(os, undefined, os);
    await newcomer(phone, location);
    await openNearbyGig(phone, 'On the map');
    await phone.tap('Open in Maps');
    const [, latitude, longitude] = lastLink(phone).match(pattern) ?? [];
    expect(Number(latitude)).toBeCloseTo(location.latitude, 4);
    expect(Number(longitude)).toBeCloseTo(location.longitude, 4);

    const blind = phoneFor(`${os}2`, undefined, os);
    blind.device.locationAllowed = false;
    await newcomer(blind, location);
    await blind.tap('Open Settings');
    await blind.tap('Map');
    await blind.answer('Turn on location');
    await blind.tap('Open Settings');
    expect(blind.device.openedLinks).toEqual(['settings:', 'settings:']);
  }
});

test('fees, limits, payout day and waiting times agree: app, website and server', async () => {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann'), location);
  const ben = await newcomer(phoneFor('Ben'), location);
  const rules = await ann.call('get', '/payments/config');
  const { minRewardUsd: min, maxRewardUsd: max, minPayoutUsd: payout, platformFeePercentage: fee } = rules;

  const orders = read('backend/src/orders/orders.service.ts');
  expect(orders).toContain('CANCEL_RESPONSE_MS = 48 * 60 * 60 * 1000');
  expect(orders).toContain('DONE_RESPONSE_MS = 72 * 60 * 60 * 1000');
  expect(orders).toContain("'AI_DISPUTE_DELAY_HOURS', 24");
  expect(orders).toContain('now.getUTCDate() !== 1');

  const terms = page('terms.html');
  expect(terms).toContain(`between $${min} and $${max}`);
  expect(terms).toMatch(new RegExp(`on the 1st, when the balance is at least \\$${payout}\\b`));
  for (const words of ['72 hours', '48 hours', 'after 24 hours', 'reports within 24 hours']) {
    expect(terms).toContain(words);
  }
  const support = page('support.html');
  expect(support).toContain(`1st of each month once they reach $${payout}`);
  for (const words of ['72 hours', '48 hours', 'after 24 hours', 'every report within 24 hours']) {
    expect(support).toContain(words);
  }
  expect(page('privacy.html')).toContain('after 24 hours');

  await ann.tap('Post a gig');
  await ann.sees(new RegExp(`^\\$${min}–\\$${max}\\..*minus PinGig's ${fee}% fee`));
  await ann.tap('Close');
  await setUpPayouts(ben);
  const id = await paidGig(ann, 'Clear the gutter', 40);
  await ben.call('post', `/orders/${id}/accept`);
  await openMyGig(ann, 'Clear the gutter');
  await ann.tap('Cancel gig');
  expect((await ann.answer('Cancel this gig?', 'Keep it')).message).toContain('48 hours');
  await openMyGig(ben, 'Clear the gutter', 'Helping');
  await ben.sees(`The helper receives $${((40 * (100 - fee)) / 100).toFixed(2)} after PinGig's ${fee}% fee.`);
  await ben.tap('Mark as done');
  expect((await ben.answer('Work finished?', 'Mark as done')).message).toContain('72 hours');
  await ann.answer('Gig updated');
  await ann.sees(/report a problem by /);
  const [, deadline] = ann.lines().join(' ').match(/report a problem by (.+?), or the helper is paid/)!;
  const hoursLeft = (Date.parse(deadline.replace(/\u202f/g, ' ')) - Date.now()) / 3_600_000;
  expect(hoursLeft).toBeGreaterThan(71.9);
  expect(hoursLeft).toBeLessThan(72.1);
  await ann.goBack();
  await ann.tap('Wallet');
  await ann.tap('How payouts work');
  const help = (await ann.answer('How payouts work')).message;
  expect(help).toContain('1st of each month');
  expect(help).toContain(`$${payout}`);
});

test('the support page names the button that the code screen really has', async () => {
  const [, named] = page('support.html').match(/tap "([^"]+)" in the App/) ?? [];
  expect(named).toBeTruthy();
  const phone = phoneFor('Sue');
  phone.device.location = somewhere();
  await phone.openApp();
  await phone.tap('Create account');
  await phone.type('Name', 'Sue');
  await phone.type('Email', emailFor('Sue', 'example.com'));
  await phone.type('Password', 'Sunny123day');
  await phone.type('Confirm password', 'Sunny123day');
  await phone.tap('Create account');
  await phone.sees('Check your email');
  expect(phone.buttons()).toContain(named);
});

test('unverified, Post: after the code, the gig that was typed is still there', async () => {
  const { phone: ann, email } = await unverified('Uma');
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'Carry my boxes');
  await ann.type('Details (optional)', 'Third floor, no lift, bring gloves');
  await ann.type('Reward in dollars', '35');
  await ann.tap('Continue to payment');
  await verifyNow(ann, email);

  await ann.sees('Gigs near you');
  if (!ann.hasButton('Continue to payment')) await ann.tap('Post a gig');
  await ann.sees('Reward in dollars');
  expect(['Carry my boxes', 'Third floor, no lift, bring gloves', '35'].filter((text) => !ann.reads(text))).toEqual([]);
});

test('unverified, Accept: after the code, back on the same gig', async () => {
  const location = somewhere();
  const ben = await newcomer(phoneFor('Ben'), location);
  await paidGig(ben, 'Shovel the path');
  const { phone: ann, email } = await unverified('Val', location);
  await openNearbyGig(ann, 'Shovel the path');
  await ann.tap(/^Accept for \$/);
  await ann.answer('Accept this gig?', 'Accept');
  await verifyNow(ann, email);

  expect({ onTheGig: ann.reads('Requester'), title: ann.reads('Shovel the path') }).toEqual({
    onTheGig: true,
    title: true,
  });
  expect(ann.hasButton(/^Accept for \$/)).toBe(true);
});

test('unverified, "Not now": the typed gig is still there', async () => {
  const { phone: ann } = await unverified('Wes');
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', 'Hang a picture');
  await ann.type('Reward in dollars', '15');
  await ann.tap('Continue to payment');
  await ann.answer('Verify your email first', 'Not now');
  await ann.tap('Post a gig');
  await ann.sees('Hang a picture');
  await ann.sees('15');
});
