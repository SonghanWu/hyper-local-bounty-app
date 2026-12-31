/**
 * On a weak network an answer can come after a newer one, or after the news of
 * what has changed since it was given. It must not put the old truth back.
 */
import { phoneFor, ServerTrouble, type Phone } from './support';
import { emailFor, newcomer, somewhere } from './support/people';
import { finishedGig, paidGig, setUpPayouts } from './support/seed';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The phones' clocks can be moved on, instead of waiting. */
const realNow = Date.now.bind(Date);
let ahead = 0;
beforeAll(() => void jest.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead));

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

async function until(condition: () => boolean, tries = 200) {
  for (let i = 0; i < tries && !condition(); i++) await sleep(50);
  expect(condition()).toBe(true);
}

/**
 * Amy, on a phone behind the server, and Ben next door, who does gigs. Each test
 * asks once, changes something, asks again and lets the first answer in last.
 */
async function pair() {
  const spot = somewhere();
  const amy = await newcomer(phoneFor('Amy', server), spot);
  const ben = await newcomer(phoneFor('Ben'), spot, emailFor('Ben'));
  await setUpPayouts(ben);
  return { spot, amy, ben };
}

/** Let a held answer arrive, after all the others. */
async function arrives(release: () => void, phone: Phone) {
  release();
  await sleep(700);
  await phone.rest();
}

test('the chat of a gig cancelled meanwhile doesn\'t get its message box back', async () => {
  const { amy, ben } = await pair();
  const id = await paidGig(amy, 'Carry a box');
  await ben.call('post', `/orders/${id}/accept`);
  await amy.tap('My gigs');
  await amy.tap('Carry a box');
  await amy.tap('Chat with Ben');
  await until(() => amy.hasButton('Report or block'));

  // The gig's page under the chat asks too, and first
  const holds = [1, 2].map(() => server.hold(new RegExp(`^GET /orders/${id}$`)));
  await amy.leaveAndReturn();
  await until(() => holds.every((hold) => hold.answered()));
  await amy.call('post', `/orders/${id}/cancel`);
  await ben.call('post', `/orders/${id}/cancel-request/approve`);
  await amy.sees(/nobody can write here/);
  await arrives(() => holds.forEach((release) => release()), amy);

  expect(amy.reads(/nobody can write here/)).toBe(true);
});

test('a gig taken by someone else meanwhile doesn\'t come back onto the map', async () => {
  const { amy, ben } = await pair();
  // Ben's gig, on Amy's map
  await setUpPayouts(amy);
  const id = await paidGig(ben, 'Water the roses');
  await amy.tap('Map');
  await amy.sees(/^1 gig within/);

  const release = server.hold(/^GET \/orders\/nearby/);
  await amy.leaveAndReturn();
  await until(release.answered);
  await ben.call('post', `/orders/${id}/cancel`);
  await amy.leaveAndReturn();
  await amy.sees(/^0 gigs within/);
  await arrives(release, amy);

  expect(amy.reads(/^0 gigs within/)).toBe(true);
});

test('bank details added meanwhile stay added in the wallet', async () => {
  const { amy } = await pair();
  await amy.tap('Wallet');
  await amy.sees('Not set up yet');

  const release = server.hold(/^GET \/payments\/connect\/status$/);
  await amy.leaveAndReturn();
  await until(release.answered);
  await setUpPayouts(amy);
  await amy.leaveAndReturn();
  await amy.sees('Ready to receive payments');
  await arrives(release, amy);

  expect(amy.lines().join('\n')).toContain('Ready to receive payments');
});

test('a stamp earned meanwhile stays earned in the profile', async () => {
  const { amy, ben } = await pair();
  await amy.tap('Profile');
  await amy.sees('Stamps');
  const earned = () => amy.buttons().filter((label) => label.endsWith(', earned')).length;
  expect(earned()).toBe(0);

  const release = server.hold(/^GET \/users\/me\/stamps$/);
  await amy.leaveAndReturn();
  await until(release.answered);
  await finishedGig(amy, ben, 'Sweep the steps', 20);
  await amy.leaveAndReturn();
  await until(() => earned() > 0);
  await arrives(release, amy);

  expect(earned()).toBeGreaterThan(0);
});

/** How often Amy, walking well away from the gig, is told that she is far from it. */
async function walkAway(amy: Phone, spot: { latitude: number; longitude: number }) {
  ahead += 30_000;
  await amy.walkTo({ latitude: spot.latitude + 0.01, longitude: spot.longitude });
  for (let i = 0; i < 4; i++) await amy.rest();
  return amy.device.notified.filter((n) => n.title === 'You are far from this gig').length;
}

/** Amy sharing where she is, on the first screen. */
async function share(amy: Phone) {
  await amy.toggle('Share my location');
  for (let i = 0; i < 4; i++) await amy.rest();
}

test('no distance alert for a gig marked as done after the list of gigs was asked for', async () => {
  const { spot, amy, ben } = await pair();
  const id = await paidGig(amy, 'Fix the gate');
  await ben.call('post', `/orders/${id}/accept`);
  await share(amy);

  const release = server.hold(/^GET \/orders\/my-orders$/);
  await amy.leaveAndReturn();
  await until(release.answered);
  await ben.call('post', `/orders/${id}/mark-done`);
  await sleep(500);
  await arrives(release, amy);

  expect(await walkAway(amy, spot)).toBe(0);
});

test('distance alerts stay on for a gig accepted after the list of gigs was asked for', async () => {
  const { spot, amy, ben } = await pair();
  const id = await paidGig(amy, 'Mend a fence');
  await share(amy);

  const release = server.hold(/^GET \/orders\/my-orders$/);
  await amy.leaveAndReturn();
  await until(release.answered);
  await ben.call('post', `/orders/${id}/accept`);
  // Amy looks, and hears of Ben
  await amy.tap('My gigs');
  await amy.tap('Mend a fence');
  await amy.sees('In progress');
  await arrives(release, amy);

  expect(await walkAway(amy, spot)).toBe(1);
});
