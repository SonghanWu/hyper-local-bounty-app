/**
 * Somebody does something and logs out at once, and a housemate logs in on the
 * same phone, while one answer of the phone itself (its storage, the keychain,
 * a permission, GPS, Stripe's sheet) is still to come. Then it comes. Each
 * action is done once for each answer it needs, and that one is the late one:
 * whatever is left of the action, it is not for the housemate to hear of, pay
 * for or have done in their name.
 *
 * Every fifth or tenth answer of each action by default; ALL=1 takes every one (ONLY=post picks an action).
 */
import { database, phoneFor, type Phone } from './support';
import { accept, chat, chatIsLive, emailFor, logIn, logOut, newcomer, openMyGig, openNearbyGig, PASSWORD, postGig, somewhere } from './support/people';

const ALL = process.env.ALL === '1';
/** The housemate must never see it. */
const HERS = 'Zebra';

interface Scene {
  phone: Phone;
  email: string;
  /** Someone else's gig nearby and one of hers, new for each try. */
  offer: string;
  hers: string;
}
interface Action {
  before?: (scene: Scene) => Promise<unknown>;
  act: (scene: Scene) => Promise<unknown>;
  /** Which answer is the first to be late when only some are tried: these once went wrong. */
  from?: number;
}
const form = async ({ phone, hers }: Scene, card: Phone['device']['card']) => {
  phone.device.card = card;
  await phone.tap('Nearby');
  await phone.tap('Post a gig');
  await phone.type('What do you need done?', hers);
  await phone.type('Reward in dollars', '20');
};
const openUnpaid = async (scene: Scene) => {
  const { phone, hers } = scene;
  await form(scene, 'cancel');
  await phone.tap('Continue to payment');
  await phone.answer('Payment needed');
  await openMyGig(phone, hers);
};

const actions: Record<string, Action> = {
  post: {
    from: 5,
    before: (scene) => form(scene, 'pay'),
    act: ({ phone }) => phone.tap('Continue to payment'),
  },
  'post without paying': {
    before: (scene) => form(scene, 'cancel'),
    act: ({ phone }) => phone.tap('Continue to payment'),
  },
  'pay later': {
    from: 1,
    before: openUnpaid,
    act: async ({ phone }) => {
      phone.device.card = 'pay';
      await phone.tap(/^Pay \$/);
    },
  },
  'pay with a card that is declined': {
    from: 5,
    before: openUnpaid,
    act: async ({ phone }) => {
      phone.device.card = 'decline';
      await phone.tap(/^Pay \$/);
    },
  },
  accept: {
    before: ({ phone, offer }) => openNearbyGig(phone, offer),
    act: async ({ phone }) => {
      await phone.tap(/^Accept for \$/);
      await phone.answer('Accept this gig?', 'Accept');
    },
  },
  'change a name': {
    before: async ({ phone }) => {
      await phone.tap('Profile');
      await phone.type('Name', `${HERS} Lee${'e'.repeat(Date.now() % 20)}`);
    },
    act: ({ phone }) => phone.tap('Save changes'),
  },
  'set up payouts': {
    from: 1,
    before: async ({ phone, email }) => {
      database(`UPDATE users SET "stripePayoutsEnabled" = false, "stripeAccountId" = NULL WHERE email = $1`, [email]);
      await phone.tap('Wallet');
      await phone.sees('Set up payouts');
    },
    act: ({ phone }) => phone.tap('Set up payouts'),
  },
  'cancel a gig': {
    before: openUnpaid,
    act: async ({ phone }) => {
      await phone.tap('Cancel gig');
      await phone.answer('Cancel this gig?', 'Cancel gig');
    },
  },
  'send a message': {
    before: async ({ phone, offer }) => {
      await openNearbyGig(phone, offer);
      await accept(phone);
      await phone.tap('Chat with Nia');
      await chatIsLive(phone);
    },
    act: ({ phone }) => chat(phone, `${HERS} is on the way`),
  },
  'switch alerts off and on': {
    act: async ({ phone }) => {
      await phone.toggle('Alerts for new gigs');
      await phone.toggle('Alerts for new gigs');
    },
  },
  'change the password': {
    before: async ({ phone }) => {
      await phone.tap('Profile');
      await phone.tap('Change password');
      await phone.type('Current password', PASSWORD);
      await phone.type('New password', 'Rainy456day');
      await phone.type('Confirm new password', 'Rainy456day');
    },
    act: ({ phone }) => phone.tap('Save changes'),
  },
  'look around': {
    act: async ({ phone }) => {
      await phone.tap('Map');
      await phone.tap('Wallet');
      await phone.leaveAndReturn();
    },
  },
};

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
/** What the next person must not get: a pop-up, a word of hers on screen, a payment sheet or a page opened. */
const leftovers = (phone: Phone) => [
  ...phone.device.dialogs.map(({ title, message }) => `pop-up "${title}: ${message}"`),
  ...phone.lines().filter((line) => line.includes(HERS)).map((line) => `on screen "${line}"`),
];
/** Log out, putting away whatever news comes up over it. False if the phone keeps it waiting. */
let asked = false;
async function leave(phone: Phone, patience: number, goesOn = false): Promise<boolean> {
  if (!goesOn) asked = false;
  for (const end = Date.now() + patience; Date.now() < end; await pause(20)) {
    const top = phone.device.dialogs[phone.device.dialogs.length - 1];
    if (top) {
      await phone.answer(top.title, top.title === 'Log out?' ? 'Log out' : top.buttons[0]?.text ?? 'OK');
      asked ||= top.title === 'Log out?';
    } else if (phone.reads('New to PinGig?')) return true;
    // One thing at a time, as news can come up after each
    else if (asked) continue;
    else if (phone.hasButton('Log out')) await phone.tapNow('Log out');
    else if (phone.hasButton('Profile')) await phone.tapNow('Profile');
    else if (phone.canGoBack()) await phone.goBack();
  }
  return false;
}
const everythingOf = (id: string) => [
  database(
    `SELECT name, phone, "notificationRadius", "pushNotificationsEnabled", "stripeAccountId", "stripeCustomerId" FROM users WHERE id = $1`,
    [id],
  ),
  database(`SELECT id FROM orders WHERE "requesterId" = $1 OR "helperId" = $1`, [id]),
  database(`SELECT id FROM chat_messages WHERE "senderId" = $1`, [id]),
];

test.each(Object.keys(actions).filter((name) => !process.env.ONLY || name === process.env.ONLY))(
  '%s, log out, and the housemate logs in: a late answer of the phone is not for them',
  async (name) => {
    const home = somewhere();
    const neighbour = await newcomer(phoneFor('Nia'), home);
    const bo = emailFor('Bo');
    const amy = emailFor('Amy');
    const phone = await newcomer(phoneFor('Bo'), home, bo);
    const { id: boId } = (await phone.call('get', '/users/me')).user;
    await logOut(phone);
    await phone.tap('Create account');
    await phone.type('Name', 'Amy');
    await phone.type('Email', amy);
    await phone.type('Password', PASSWORD);
    await phone.type('Confirm password', PASSWORD);
    await phone.tap('Create account');
    await phone.sees('Check your email');
    await phone.tap("I'll do this later");
    await phone.sees('Gigs near you');
    database(`UPDATE users SET "stripeAccountId" = $2, "stripePayoutsEnabled" = true WHERE email = $1`, [amy, `acct_slow_${Date.now()}`]);
    const clean = JSON.stringify(everythingOf(boId));
    const { act, before, from } = actions[name];
    const [{ password }] = database('SELECT password FROM users WHERE email = $1', [amy]);
    /** Amy again, with nothing in the way of doing the same once more. */
    const backIn = async () => {
      database('UPDATE users SET password = $2 WHERE email = $1', [amy, password]);
      database(`UPDATE orders SET status = 'CANCELLED' WHERE "helperId" = (SELECT id FROM users WHERE email = $1)`, [amy]);
      await logIn(phone, amy);
      await phone.sees('Gigs near you');
    };
    const wrong: string[] = [];
    const held: string[] = [];

    for (let n = ALL ? 1 : from ?? 3; n < 80; n += ALL ? 1 : from ? 5 : 10) {
      const offer = `Carry box ${n}`;
      if (name === 'accept' || name === 'send a message') await postGig(neighbour, offer);
      const scene = { phone, email: amy, offer, hers: `${HERS} ${n}` };
      await before?.(scene).catch((error) => {
        throw new Error(`#${n}, after ${held[held.length - 1]}: ${error.message}`);
      });
      let seen = 0;
      let late = '';
      let comes!: () => void;
      const over = new Promise<void>((done) => (comes = done));
      phone.device.slowStep = (what) => {
        if (++seen !== n) return;
        late = what;
        return over;
      };
      await act(scene);
      for (const end = Date.now() + 2_500; !late && Date.now() < end; ) await pause(20);
      if (!late) {
        phone.device.slowStep = undefined;
        break;
      }
      await pause(100);
      // Some answers the log out itself has to wait for: no test of this
      if (!(await leave(phone, 4_000))) {
        comes();
        phone.device.slowStep = undefined;
        held.push(`${late} (holds up the log out)`);
        if (!(await leave(phone, 10_000, true))) throw new Error(`#${n} ${late}: still not out. ${phone.lines().join(' | ')}`);
        await backIn();
        continue;
      }
      held.push(late);
      await logIn(phone, bo);
      await phone.sees('Gigs near you');
      const sheets = phone.device.sheetsShown;
      const pages = phone.device.openedLinks.length;
      comes();
      await pause(1_200);
      // A gig that is paid is there for everyone nearby
      const found = leftovers(phone).filter((line) => !/^on screen "Zebra \d+"$/.test(line) || !/^(post|pay later)$/.test(name));
      if (phone.device.sheetsShown > sheets) found.push("the other's payment sheet");
      if (phone.device.openedLinks.length > pages) found.push(`a page: ${phone.device.openedLinks.pop()}`);
      if (JSON.stringify(everythingOf(boId)) !== clean) found.push(`in their name: ${JSON.stringify(everythingOf(boId))}`);
      const me = await phone.call('get', '/users/me').catch((error) => ({ user: { email: String(error) } }));
      if (me.user.email !== bo) found.push(`the phone is on the login of ${me.user.email}`);
      const saved = JSON.parse((await phone.device.storage.getItem('user')) ?? '{}');
      if (saved.email !== bo) found.push(`the phone remembers ${saved.email}`);
      if (found.length) wrong.push(`#${n} ${late}: ${found.join('; ')}`);
      phone.device.slowStep = undefined;
      expect(await leave(phone, 10_000)).toBe(true);
      await backIn();
    }
    process.stdout.write(`${name}: ${held.length} answers\n  ${held.join('\n  ')}\n`);
    expect(wrong).toEqual([]);
  },
  ALL ? 900_000 : 180_000,
);
