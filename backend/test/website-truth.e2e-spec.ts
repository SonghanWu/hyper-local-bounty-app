/** The numbers and stamps on the front page are the ones the server works with. */
import { readFileSync } from 'fs';
import { join } from 'path';
import { POSITION_COUNTS_MS } from '../src/notifications/notifications.service';
import { AI_DISPUTE_DELAY_MS, CANCEL_RESPONSE_MS, DONE_RESPONSE_MS } from '../src/orders/orders.service';
import { stampsFor } from '../src/users/stamps';
import { Harness } from './harness';

jest.setTimeout(30000);

const read = (name: string) => readFileSync(join(__dirname, `../../website/${name}.html`), 'utf8');
const page = read('index');

let h: Harness;
beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());

it('says the fee, the smallest and largest reward and the smallest payout', async () => {
  const { body } = await h.http('GET', '/payments/config', { as: await h.user('Ann') });
  expect(page).toContain(`const FEE = ${body.platformFeePercentage / 100};`);
  expect(page).toContain(`<b id="feeIs">${body.platformFeePercentage}%</b>`);
  expect(page).toContain(`min="${body.minRewardUsd}" max="${body.maxRewardUsd}"`);
  expect(page).toContain(`Anything between $${body.minRewardUsd} and $${body.maxRewardUsd}.`);
  expect(page).toContain(`once they reach $${body.minPayoutUsd}.`);
});

it('names each stamp and says how it is earned', () => {
  const shown = [...page.matchAll(/stamp-[a-z-]+\.png"[^>]*><strong>([^<]+)<\/strong><span>([^<]+)<\/span>/g)];
  expect(shown.map(([, name, how]) => [name, `${how}.`])).toEqual(stampsFor([], 'me').map((s) => [s.name, s.how]));
});

it('gives everybody the hours that the server gives them', () => {
  const hours = (ms: number) => `${ms / 3_600_000} hours`;
  const [done, cancel, review] = [DONE_RESPONSE_MS, CANCEL_RESPONSE_MS, AI_DISPUTE_DELAY_MS].map(hours);
  expect(page).toContain(`paid after ${done}`);
  expect(page).toContain(`settled it after ${review}, an AI model`);
  expect(read('terms')).toContain(`the requester has ${done} to confirm`);
  expect(read('terms')).toContain(`still open after ${review}, an AI model`);
  expect(read('terms')).toContain(`not respond within ${cancel}, the gig is cancelled`);
  expect(read('support')).toContain(`don't respond within ${cancel}, the gig is cancelled`);
  expect(read('support')).toContain(`automatically ${done} after the helper marks it done`);
  expect(read('privacy')).toContain(`settled it after ${review}, the gig details`);
  expect(read('privacy')).toContain(`for ${hours(POSITION_COUNTS_MS)} after that we use it`);
});

it.each(['index', 'privacy', 'terms', 'delete-account', 'support', 'payouts/done', 'payouts/retry'])(
  '%s says what it is about to search engines, or asks to be left out',
  (name) => {
    const html = read(name);
    expect(html).toMatch(/<title>[^<]*PinGig[^<]*<\/title>/);
    if (name.startsWith('payouts/')) expect(html).toContain('<meta name="robots" content="noindex" />');
    else expect(html).toMatch(/<meta name="description" content="[^"]{50,160}" \/>/);
  },
);
