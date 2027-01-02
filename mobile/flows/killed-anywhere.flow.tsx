/**
 * The phone closes the app in the middle of something: once at each answer of
 * the phone itself (storage, keychain, permissions, GPS, Stripe's sheet) that
 * the action needs. The person opens it again and goes on with what they see.
 * In the end it is as if nothing had happened: done once, paid once, nothing
 * typed is lost, and nobody is stuck.
 *
 * And the same with a phone that can't do one of those things (a full disk, a locked
 * keychain), or while they look at another app at that moment: the app stays open,
 * and the person goes on with what they see.
 *
 * Every fifth answer (every twentieth if the app stays open) of each action by default; ALL=1 takes every one (ONLY=post picks an action).
 */
import { database, phoneFor, type Phone } from './support';
import { accept, chatIsLive, emailFor, logIn, newcomer, openMyGig, openNearbyGig, PASSWORD, postGig, somewhere } from './support/people';

const ALL = process.env.ALL === '1';
const NEW_PASSWORD = 'Rainy456day';
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

interface Scene {
  phone: Phone;
  email: string;
  /** New for each try: someone else's gig, and the words for what they do themselves. */
  offer: string;
  words: string;
  n: number;
}
interface Action {
  /** Which answer is the first after which the app is closed, when only some are tried. */
  from?: number;
  needsOffer?: boolean;
  before?: (scene: Scene) => Promise<unknown>;
  act: (scene: Scene) => Promise<unknown>;
  /** What the person does after opening the app again. */
  goOn: (scene: Scene) => Promise<unknown>;
  /** What is then on the server. */
  end: (scene: Scene) => unknown;
  wanted: unknown;
  /** The button that an impatient person taps again. */
  button?: string | RegExp;
  /** What they are told when it is done. */
  news?: string;
}

const field = (phone: Phone, label: string): string | null =>
  phone.elements().find(({ props }) => props.accessibilityLabel === label && props.onChangeText)?.props.value ?? null;
const TITLE = 'What do you need done?';
const form = async ({ phone, words }: Scene) => {
  await phone.tap('Nearby');
  await phone.tap('Post a gig');
  await phone.type(TITLE, words);
  await phone.type('Reward in dollars', '20');
};
const gigs = ({ words }: Scene) =>
  database('SELECT id, "paymentStatus" AS paid, status FROM orders WHERE title = $1', [words]) as unknown as Array<{ id: string; paid: string; status: string }>;
const payIfAsked = async (scene: Scene) => {
  const { phone, words } = scene;
  phone.device.card = 'pay';
  await openMyGig(phone, words);
  await pause(300);
  if (phone.buttons().some((label) => label.startsWith('Pay $'))) {
    await phone.tap(/^Pay \$/);
    await phone.answer('Payment received');
  }
};
const quiet = async (phone: Phone) => {
  while (phone.device.dialogs.length) {
    const { title, buttons } = phone.device.dialogs[phone.device.dialogs.length - 1];
    await phone.answer(title, buttons[0]?.text ?? 'OK');
  }
};
const openUnpaid = async (scene: Scene) => {
  await form(scene);
  scene.phone.device.card = 'cancel';
  await scene.phone.tap('Continue to payment');
  await scene.phone.answer('Payment needed');
  await openMyGig(scene.phone, scene.words);
};

/** Another account on the same phone. */
const second = ({ words }: Scene) => `${words.replace(/ /g, '_').toLowerCase()}@test.com`;
const signUpWords = async (scene: Scene) => {
  for (const [label, text] of [['Name', 'Zoe'], ['Email', second(scene)], ['Password', PASSWORD], ['Confirm password', PASSWORD]]) {
    await scene.phone.type(label, text);
  }
};

const actions: Record<string, Action> = {
  post: {
    button: 'Continue to payment',
    news: 'Gig posted',
    before: form,
    act: ({ phone }) => phone.tap('Continue to payment'),
    goOn: async (scene) => {
      const { phone, words } = scene;
      phone.device.card = 'pay';
      if (!gigs(scene).length) {
        await phone.tap('Nearby');
        await phone.tap('Post a gig');
        await phone.until(() => field(phone, TITLE) !== null, 'for the form');
        await pause(200);
        if (field(phone, TITLE) !== words) throw new Error(`The words are lost: "${field(phone, TITLE)}"`);
        await phone.tap('Continue to payment');
        return phone.answer('Gig posted');
      }
      await payIfAsked(scene);
    },
    end: (scene) => gigs(scene).map(({ paid }) => paid),
    wanted: ['PAID'],
  },
  'pay later': {
    button: /^Pay \$/,
    news: 'Payment received',
    before: openUnpaid,
    act: async ({ phone }) => {
      phone.device.card = 'pay';
      await phone.tap(/^Pay \$/);
    },
    goOn: payIfAsked,
    end: (scene) => gigs(scene).map(({ paid }) => paid),
    wanted: ['PAID'],
  },
  accept: {
    button: /^Accept for \$/,
    news: 'Gig accepted',
    needsOffer: true,
    before: ({ phone, offer }) => openNearbyGig(phone, offer),
    act: async ({ phone }) => {
      await phone.tap(/^Accept for \$/);
      await phone.answer('Accept this gig?', 'Accept');
    },
    goOn: async ({ phone, offer }) => {
      const [{ status }] = database('SELECT status FROM orders WHERE title = $1', [offer]);
      if (status === 'ACCEPTED') return openMyGig(phone, offer, 'Helping');
      await openNearbyGig(phone, offer);
      await accept(phone);
    },
    end: ({ offer }) => database('SELECT status, "helperId" IS NOT NULL AS helped FROM orders WHERE title = $1', [offer])[0],
    wanted: { status: 'ACCEPTED', helped: true },
  },
  'change a name': {
    button: 'Save changes',
    news: 'Changes saved',
    before: async ({ phone, words }) => {
      await phone.tap('Profile');
      await phone.type('Name', words);
    },
    act: ({ phone }) => phone.tap('Save changes'),
    goOn: async ({ phone, email, words }) => {
      await phone.tap('Profile');
      await phone.until(() => field(phone, 'Name') !== null, 'for the profile');
      await pause(300);
      if (database('SELECT name FROM users WHERE email = $1', [email])[0].name === words) return expect(field(phone, 'Name')).toBe(words);
      await phone.type('Name', words);
      await phone.tap('Save changes');
      await phone.answer('Changes saved');
    },
    end: ({ email, words }) => database('SELECT name FROM users WHERE email = $1', [email])[0].name === words,
    wanted: true,
  },
  'change the password': {
    button: 'Save changes',
    news: 'Changes saved',
    before: async ({ phone, n }) => {
      await phone.tap('Profile');
      await phone.tap('Change password');
      await phone.type('Current password', PASSWORD);
      await phone.type('New password', NEW_PASSWORD + n);
      await phone.type('Confirm new password', NEW_PASSWORD + n);
    },
    act: ({ phone }) => phone.tap('Save changes'),
    goOn: async ({ phone, email, n }) => {
      // Logged out by it, the new one is the one that counts
      await phone.until(() => phone.reads('New to PinGig?') || phone.reads('Gigs near you'), 'for some page');
      await pause(500);
      await quiet(phone);
      if (!phone.reads('New to PinGig?')) return;
      await logIn(phone, email, NEW_PASSWORD + n);
      await phone.sees('Gigs near you');
    },
    end: () => 'not stuck',
    wanted: 'not stuck',
  },
  'send a message': {
    button: 'send',
    needsOffer: true,
    before: async ({ phone, offer, words }) => {
      await openNearbyGig(phone, offer);
      await accept(phone);
      await phone.tap('Chat with Nia');
      await chatIsLive(phone);
      await phone.type('Type a message', words);
      await pause(100);
    },
    act: ({ phone }) => phone.tap('send'),
    goOn: async ({ phone, offer, words }) => {
      await openMyGig(phone, offer, 'Helping');
      await phone.tap('Chat with Nia');
      await phone.until(() => field(phone, 'Type a message') !== null, 'for the chat');
      await pause(1000);
      if (field(phone, 'Type a message') === words) await phone.tap('send');
      await phone.sees(words);
      await phone.until(() => !phone.reads('Sending…'), 'for it to be sent');
    },
    end: ({ words }) => database('SELECT message FROM chat_messages WHERE message = $1', [words]).length,
    wanted: 1,
  },
  'log out': {
    button: 'Log out',
    from: 5,
    before: ({ phone }) => phone.tap('Profile'),
    act: async ({ phone }) => {
      await phone.tap('Log out');
      await phone.answer('Log out?', 'Log out');
    },
    goOn: async ({ phone, email }) => {
      await phone.until(() => phone.reads('New to PinGig?') || phone.reads('Gigs near you'), 'for some page');
      await pause(300);
      if (!phone.reads('New to PinGig?')) throw new Error('Still logged in');
      for (const [key, value] of phone.device.keychain) if (key === 'token' && value) throw new Error('The login is still on the phone');
      await logIn(phone, email);
      await phone.sees('Gigs near you');
    },
    end: () => 'out and in again',
    wanted: 'out and in again',
  },
  'log in': {
    button: 'Log in',
    before: async ({ phone }) => {
      await phone.tap('Profile');
      await phone.tap('Log out');
      await phone.answer('Log out?', 'Log out');
      await phone.sees('New to PinGig?');
    },
    act: ({ phone, email }) => logIn(phone, email),
    goOn: async ({ phone, email }) => {
      await phone.until(() => phone.reads('New to PinGig?') || phone.reads('Gigs near you'), 'for some page');
      if (phone.reads('New to PinGig?')) await logIn(phone, email);
      await phone.sees('Gigs near you');
    },
    end: () => 'in',
    wanted: 'in',
  },
  'edit a gig': {
    button: 'Save changes',
    before: async (scene) => {
      await openUnpaid(scene);
      await scene.phone.tap('Edit gig');
      await scene.phone.type(TITLE, `${scene.words} b`);
    },
    act: ({ phone }) => phone.tap('Save changes'),
    goOn: async ({ phone, words }) => {
      const isIn = () => database('SELECT id FROM orders WHERE title = $1', [`${words} b`]).length > 0;
      // What came back is either the new title or the old one
      await openMyGig(phone, isIn() ? `${words} b` : words);
      if (isIn()) return;
      await phone.tap('Edit gig');
      await phone.type(TITLE, `${words} b`);
      await phone.tap('Save changes');
      await phone.sees(`${words} b`);
      await phone.until(isIn, 'for it to be saved');
    },
    end: ({ words }) => database('SELECT title FROM orders WHERE title LIKE $1', [`${words}%`]).length,
    wanted: 1,
  },
  'cancel a gig': {
    button: 'Cancel gig',
    before: openUnpaid,
    act: async ({ phone }) => {
      await phone.tap('Cancel gig');
      await phone.answer('Cancel this gig?', 'Cancel gig');
    },
    goOn: async (scene) => {
      if (gigs(scene)[0].status === 'CANCELLED') return;
      await openMyGig(scene.phone, scene.words);
      await scene.phone.tap('Cancel gig');
      await scene.phone.answer('Cancel this gig?', 'Cancel gig');
      await scene.phone.until(() => gigs(scene)[0].status === 'CANCELLED', 'for it to be cancelled');
    },
    end: (scene) => gigs(scene).map(({ status }) => status),
    wanted: ['CANCELLED'],
  },
  'sign up': {
    button: 'Create account',
    before: async (scene) => {
      const { phone } = scene;
      await actions['log in'].before!(scene);
      await phone.tap('Create account');
      await signUpWords(scene);
    },
    act: ({ phone }) => phone.tap('Create account'),
    goOn: async (scene) => {
      const { phone } = scene;
      const isThere = () => database('SELECT id FROM users WHERE email = $1', [second(scene)]).length > 0;
      if (phone.reads('New to PinGig?')) {
        if (isThere()) await logIn(phone, second(scene));
        else {
          await phone.tap('Create account');
          await signUpWords(scene);
          await phone.tap('Create account');
        }
      }
      await phone.until(() => phone.reads('Check your email') || phone.reads('Gigs near you'), 'to be in');
      if (phone.reads('Check your email')) await phone.tap("I'll do this later");
      await phone.sees('Gigs near you');
      await phone.tap('Profile');
      await phone.sees(second(scene));
    },
    end: (scene) => database('SELECT id FROM users WHERE email = $1', [second(scene)]).length,
    wanted: 1,
  },
  'delete an account': {
    button: 'Delete account',
    before: async (scene) => {
      await actions['sign up'].before!(scene);
      await scene.phone.tap('Create account');
      await scene.phone.sees('Check your email');
      await scene.phone.tap("I'll do this later");
      await scene.phone.sees('Gigs near you');
      await scene.phone.tap('Profile');
    },
    act: async ({ phone }) => {
      await phone.tap('Delete account');
      await phone.answer('Delete account?', 'Delete');
    },
    goOn: async (scene) => {
      const { phone } = scene;
      const isThere = () => database('SELECT id FROM users WHERE email = $1', [second(scene)]).length > 0;
      if (isThere()) {
        if (phone.reads('New to PinGig?')) throw new Error('Logged out, and the account is still there');
        await phone.tap('Profile');
        await actions['delete an account'].act(scene);
        await phone.answer('Account deleted');
      }
      await phone.sees('New to PinGig?');
    },
    end: (scene) => database('SELECT id FROM users WHERE email = $1', [second(scene)]).length,
    wanted: 0,
  },
};

const TROUBLES = ['closes the app', 'fails once', 'shows something else', 'is slow, so they tap again,'] as const;

/** The process is gone; what it had stored is there when the app is opened again. */
async function killed(phone: Phone): Promise<Phone> {
  await phone.closeApp();
  phone.device.slowStep = undefined;
  const next = phoneFor(phone.owner);
  next.device.location = phone.device.location;
  for (const [key, value] of phone.device.keychain) next.device.keychain.set(key, value);
  for (const key of await phone.device.storage.getAllKeys()) {
    await next.device.storage.setItem(key, await phone.device.storage.getItem(key));
  }
  await next.openApp();
  return next;
}

const names = Object.keys(actions).filter((name) => !process.env.ONLY || name === process.env.ONLY);
const cases = TROUBLES.filter((each) => !process.env.TROUBLE || each === process.env.TROUBLE).flatMap((trouble, i) =>
  names.filter((name) => ALL || i < 2 || name === 'post' || name === 'pay later').map((name) => [name, trouble] as const),
);
test.each(cases)(
  '%s, and the phone %s half way: the person goes on, and it is done once',
  async (name, trouble) => {
    const action = actions[name];
    const home = somewhere();
    const neighbour = await newcomer(phoneFor('Nia'), home);
    const email = emailFor('Amy');
    let phone = await newcomer(phoneFor('Amy'), home, email);
    const [{ password }] = database('SELECT password FROM users WHERE email = $1', [email]);
    database(`UPDATE users SET "stripeAccountId" = $2, "stripePayoutsEnabled" = true WHERE email = $1`, [email, `acct_killed_${Date.now()}`]);
    const run = Date.now().toString(36);
    const wrong: string[] = [];
    const tried: string[] = [];

    for (let n = ALL ? 1 : action.from ?? 2; n < 80; n += ALL ? 1 : trouble === 'closes the app' ? 5 : 20) {
      const scene: Scene = { phone, email, n, offer: `Box ${run} ${n}`, words: `Zoe ${run} ${n}` };
      if (action.needsOffer) await postGig(neighbour, scene.offer);
      await action.before?.(scene);
      let seen = 0;
      let last = '';
      if (trouble === 'fails once') {
        phone.device.failStep = (what) => {
          if (++seen !== n) return false;
          last = what;
          return true;
        };
      } else if (trouble === 'shows something else') {
        // They look at another app the moment the answer comes, and are back a little later
        phone.device.slowStep = (what) => {
          if (++seen !== n) return;
          last = what;
          void phone.goTo('background');
          return pause(700) as Promise<void>;
        };
      } else if (trouble === 'is slow, so they tap again,') {
        phone.device.slowStep = async (what) => {
          if (++seen !== n) return;
          last = what;
          for (let i = 0; i < 3; i++) {
            await pause(150);
            if (!phone.device.dialogs.length) await phone.tapNow(action.button!);
          }
        };
      } else phone.device.slowStep = (what) => {
        if (++seen < n) return;
        last ||= what;
        // Nothing of the old process goes on
        return new Promise(() => {});
      };
      void action.act(scene).catch(() => undefined);
      for (const end = Date.now() + 2_500; !last && Date.now() < end; ) await pause(10);
      if (!last) {
        phone.device.failStep = phone.device.slowStep = undefined;
        break;
      }
      tried.push(last);
      if (ALL) process.stdout.write(`${name} #${n} ${last} ${new Date().toISOString()}\n`);
      try {
        if (trouble !== 'closes the app') {
          if (trouble === 'shows something else') {
            await pause(1500);
            await phone.goTo('active');
            if (action.news) await phone.until(() => phone.device.dialogs.some(({ title }) => title === action.news), `to be told "${action.news}"`);
          }
          await pause(1500);
          await quiet(phone);
          // Logged out by it, they get the first page of all; signed up, the one about their email
          await phone.goHome().catch((error) => {
            if (!phone.reads('New to PinGig?') && !phone.reads('Check your email')) throw error;
          });
        } else phone = scene.phone = await killed(phone);
        await phone.until(() => ['New to PinGig?', 'Gigs near you', 'Check your email'].some((text) => phone.reads(text)), 'for the first page');
        await pause(300);
        await quiet(phone);
        await action.goOn(scene);
        phone.device.failStep = phone.device.slowStep = undefined;
        const end = action.end(scene);
        if (JSON.stringify(end) !== JSON.stringify(action.wanted)) throw new Error(`In the end: ${JSON.stringify(end)}`);
      } catch (error: any) {
        wrong.push(`#${n} ${last}: ${error.message.slice(0, 600)}`);
        if (ALL) process.stdout.write(`${wrong[wrong.length - 1]}\n`);
      }
      // A fresh start for the next try
      await phone.closeApp();
      database('UPDATE users SET password = $2 WHERE email = $1', [email, password]);
      database(`UPDATE orders SET status = 'CANCELLED' WHERE "helperId" = (SELECT id FROM users WHERE email = $1)`, [email]);
      phone = phoneFor('Amy');
      phone.device.location = { ...home };
      await phone.openApp();
      await logIn(phone, email);
      await phone.sees('Gigs near you');
    }
    process.stdout.write(`${name}: ${tried.length} answers\n  ${tried.join('\n  ')}\n`);
    expect(wrong).toEqual([]);
  },
  ALL ? 900_000 : 180_000,
);
