/** The numbers and stamps on the front page are the ones the server works with. */
import { readFileSync } from 'fs';
import { join } from 'path';
import { stampsFor } from '../src/users/stamps';
import { Harness } from './harness';

jest.setTimeout(30000);

const page = readFileSync(join(__dirname, '../../website/index.html'), 'utf8');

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
