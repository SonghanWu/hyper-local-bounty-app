/**
 * Whatever someone does is refused once, with too many tries, by a server that
 * is busy or for want of a signal: they are told, nothing looks done that isn't, and the same buttons
 * work the next time. Or the login has run out: told so once, and after logging in
 * it can still be done.
 */
import { ServerTrouble, type Phone } from './support';
import { NO_ANSWER } from './support/server-trouble';
import { logIn, openMyGig, openNearbyGig } from './support/people';
import { busyAnn, settled } from './support/pages';

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

interface Deed {
  /** To the page with the button. */
  go: (ann: Phone) => Promise<unknown>;
  /** The button, and the yes to its question. */
  press: (ann: Phone) => Promise<unknown>;
  /** What the phone sends. */
  route: RegExp;
  /** On screen once it has worked. */
  done: (ann: Phone) => boolean;
}

const shows = (words: RegExp) => (ann: Phone) => ann.reads(words);

const own = (ann: Phone) => openMyGig(ann, 'Rake the leaves');
const nearby = (ann: Phone) => openNearbyGig(ann, 'Fix the fence');
const profile = (ann: Phone) => ann.tap('Profile');
const ask = (button: string | RegExp, question: string | RegExp, yes: string) => async (ann: Phone) => {
  await ann.tap(button);
  await ann.answer(question, yes);
};

const DEEDS: Record<string, Deed> = {
  'accept a gig': { go: nearby, press: ask(/^Accept for/, 'Accept this gig?', 'Accept'), route: /^POST .*\/accept$/, done: shows(/^Gig accepted$/) },
  'ask to cancel': { go: own, press: ask('Cancel gig', 'Cancel this gig?', 'Cancel gig'), route: /^POST .*\/cancel$/, done: shows(/^Cancellation requested$/) },
  'confirm the work': { go: own, press: ask("Confirm it's done", 'Is the work done?', 'Complete'), route: /^POST .*\/complete$/, done: shows(/^Completed$/) },
  'block someone': {
    go: nearby,
    press: async (ann) => {
      await ann.tap('Report or block');
      await ann.answer('Options', 'Block user');
      await ann.answer('Block Ben?', 'Block');
    },
    route: /^POST .*\/block$/,
    done: shows(/^Blocked$/),
  },
  'unblock someone': { go: profile, press: ask(/^Unblock /, 'Unblock Cat?', 'Unblock'), route: /^DELETE .*\/block$/, done: (ann) => !ann.reads('Blocked people') },
  'save a new name': {
    go: async (ann) => {
      await profile(ann);
      await ann.type('Name', 'Annabel');
    },
    press: (ann) => ann.tap('Save changes'),
    route: /^PATCH \/users\/me$/,
    done: shows(/^Changes saved$/),
  },
  'set up payouts': { go: (ann) => ann.tap('Wallet'), press: (ann) => ann.tap('Update payout details'), route: /^POST .*\/onboard$/, done: (ann) => ann.device.openedLinks.length > 0 },
  'delete the account': { go: profile, press: ask('Delete account', 'Delete account?', 'Delete'), route: /^DELETE \/users\/me$/, done: (ann) => !!ann.device.dialogs[0]?.message?.includes('1 open gig. ') /* Ann still has one */ },
};

const ANSWERS = { 'too many tries': 429, 'a busy server': 500, 'no signal': NO_ANSWER };

describe.each(Object.entries(ANSWERS))('%s', (_, status) => {
  // The app treats a 429 as it does a 500, but for the words; ALL=1 tries everything
  const deeds = Object.keys(DEEDS).slice(0, status === 429 && !process.env.ALL ? 2 : undefined);
  test.each(deeds)('%s: told, as it was, and done the next time', async (deed) => {
    const { go, press, route, done } = DEEDS[deed];
    const { ann } = await busyAnn(server);
    await ann.leaveAndReturn();
    await go(ann);
    const before = await settled(ann);
    server.on(route, { status });
    await press(ann);
    await ann.until(() => server.hits === 1, `to have tried to ${deed}`);
    await ann.until(() => ann.device.dialogs.length > 0, 'to be told');
    const [{ title, message }] = ann.device.dialogs;
    expect(title).toMatch(/^Could not /);
    if (status === 429) expect(message).toMatch(/Too many attempts/);
    ann.putAway();
    expect(await settled(ann)).toBe(before);

    await press(ann);
    await ann.until(() => done(ann), `the end of: ${deed}`);
  });
});

test.each(Object.keys(DEEDS))('the login has run out. %s: told so once, and done after logging in', async (deed) => {
  const { go, press, route, done } = DEEDS[deed];
  const { ann } = await busyAnn(server);
  const { user } = await ann.call('get', '/users/me');
  await go(ann);
  server.on(route, { status: 401 });
  await press(ann);
  await ann.sees('New to PinGig?');
  await settled(ann);
  expect(ann.news().map(({ title }) => title)).toEqual(['Please log in again']);
  ann.putAway();

  await logIn(ann, user.email);
  await ann.sees('Gigs near you');
  await go(ann);
  await press(ann);
  await ann.until(() => done(ann), `the end of: ${deed}`);
  expect(server.hits).toBe(1);
});
