/**
 * Random days of two accounts on three phones, all by tapping: sign up, log in and out, forgotten
 * and changed passwords, new names, closed apps, deleted accounts and answers that get lost.
 * A small model says who is logged in where; every phone is looked at after every step.
 * SEEDS=7 STEPS=40 replays one.
 */
import { database, mailedCode, phoneFor, type Phone } from './support';
import { Faulty } from './support/faults';
import { emailFor, logIn, somewhere } from './support/people';

const SEEDS: number[] = String(process.env.SEEDS || '1,2,3').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 18);

const PASSWORDS = ['Sunny123day', 'Rainy456night', 'Windy789noon'];
const NAMES = ['Ann', 'Ben', 'Cleo'];

interface Account { email: string; name: string; password: string; verified: boolean; session: number; gone: boolean }
interface Seat { phone: Phone; net: Faulty; login: { account: Account; session: number } | null; push: string }

function random(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const nets: Faulty[] = [];
afterEach(() => nets.splice(0).forEach((net) => net.cut()));

async function days(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T,>(of: readonly T[]) => of[Math.floor(r() * of.length)];
  const emails = [emailFor('One', 'example.com'), emailFor('Two', 'example.com')];
  const accounts: Account[] = [];
  const at = (email: string) => accounts.find((a) => a.email === email && !a.gone);
  const spot = somewhere();
  const seats: Seat[] = [];
  for (const i of [0, 1, 2]) {
    const net = await Faulty.start();
    nets.push(net);
    const phone = phoneFor(`Phone ${i}`, net);
    const push = `ExponentPushToken[${seed}-${i}-${Math.random().toString(36).slice(2)}]`;
    phone.device.location = { ...spot };
    phone.device.pushToken = push;
    await phone.openApp();
    seats.push({ phone, net, login: null, push });
  }
  const holds = ({ login }: Seat) => !!login && !login.account.gone && login.account.session === login.session;
  /** Codes are mailed once a minute at most. */
  const aMinuteLater = () =>
    database(
      `UPDATE users SET "passwordResetSentAt" = "passwordResetSentAt" - interval '2 minutes',
        "emailVerificationSentAt" = "emailVerificationSentAt" - interval '2 minutes' WHERE email = ANY($1)`,
      [emails],
    );

  /** To the first tab, or to the login screen when the login has ended. */
  const ready = async (s: Seat) => {
    if (holds(s)) return s.phone.goHome();
    await s.phone.until(() => {
      const { dialogs } = s.phone.device;
      if (dialogs.at(-1)?.title === 'Please log in again' || (s.login && dialogs.length)) dialogs.length = 0;
      else if (s.phone.reads('New to PinGig?')) return true;
      else if (s.phone.canGoBack()) void s.phone.goBack();
      else void s.phone.tapNow(s.phone.reads('Gigs near you') ? 'My gigs' : 'Nearby');
      return false;
    }, 'the login screen');
    s.login = null;
  };
  const isIn = (s: Seat, account: Account) => (s.login = { account, session: account.session });

  const signUp = async (s: Seat) => {
    const email = pick(emails);
    const [name, password] = [pick(NAMES), pick(PASSWORDS)];
    const isLost = r() < 0.3;
    log.push(`   ${email} ${name} ${password}${isLost ? ', the answer is lost' : ''}`);
    await s.phone.tap('Create account');
    for (const [label, text] of [['Name', name], ['Email', email], ['Password', password], ['Confirm password', password]]) {
      await s.phone.type(label, text);
    }
    const there = at(email);
    if (isLost) s.net.next = 'lost';
    await s.phone.tap('Create account');
    // The app tries again by itself, or they do
    const done = () => s.phone.reads('Check your email') || s.phone.reads(/already registered/);
    await s.phone.until(() => {
      if (!done() && s.net.hits && s.phone.hasButton('Create account')) void s.phone.tapNow('Create account');
      return done();
    }, 'an answer to the sign-up');
    const isSame = !!there && !there.verified && there.password === password;
    if (there && !isSame) {
      await s.phone.sees(/already registered/);
      return;
    }
    await s.phone.sees('Check your email');
    const account = there ?? { email, name, password, verified: false, session: 0, gone: false };
    account.name = name;
    if (!there) accounts.push(account);
    isIn(s, account);
    if (r() < 0.4) return s.phone.tap("I'll do this later");
    // (A sign-up repeated much later may find only an older code)
    await s.phone.type('6-digit code', await mailedCode(email));
    await s.phone.tap('Verify email');
    await s.phone.answer('Email verified');
    account.verified = true;
  };
  const enter = async (s: Seat) => {
    const email = pick(emails);
    const account = at(email);
    const password = account && r() < 0.8 ? account.password : pick(PASSWORDS);
    log.push(`   ${email} ${password}`);
    await logIn(s.phone, email, password);
    if (account?.password !== password) return s.phone.sees('Wrong email, phone number or password.');
    if (!account.verified) {
      await s.phone.sees('Check your email');
      await s.phone.tap("I'll do this later");
    }
    await s.phone.sees('Gigs near you');
    isIn(s, account);
  };
  const forgot = async (s: Seat) => {
    const email = pick(emails);
    const account = at(email);
    const password = pick(PASSWORDS);
    const isLost = r() < 0.3;
    log.push(`   ${email} ${password}${isLost ? ', the answer is lost' : ''}`);
    aMinuteLater();
    await s.phone.tap('Forgot password?');
    await s.phone.type('Email', email);
    await s.phone.tap('Send code');
    await s.phone.sees(/we sent it an 8-digit code/);
    await s.phone.type('8-digit code', account ? await mailedCode(email, 8) : '12345678');
    await s.phone.type('New password', password);
    if (isLost) s.net.next = 'lost';
    await s.phone.tap('Change password');
    if (!account) {
      await s.phone.until(() => s.phone.hasButton('Change password'), 'the button again');
      return s.phone.sees(isLost ? /Can't reach PinGig/ : /wrong or has expired/);
    }
    Object.assign(account, { password, verified: true });
    account.session++;
    if (!isLost) return void (await s.phone.answer('Password changed'));
    await s.phone.until(() => s.phone.hasButton('Change password'), 'the button again');
    await s.phone.tap('Change password');
    await s.phone.sees(/may already be changed/);
  };
  const changePassword = async (s: Seat) => {
    const { account } = s.login!;
    const current = r() < 0.8 ? account.password : pick(PASSWORDS);
    const next = pick(PASSWORDS);
    const isLost = r() < 0.3;
    log.push(`   ${current} -> ${next}${isLost ? ', the answer is lost' : ''}`);
    await s.phone.tap('Profile');
    // Still open after a wrong one
    if (!s.phone.hasButton('Change password')) await s.phone.sees('Current password');
    else await s.phone.tap('Change password');
    await s.phone.type('Current password', current);
    await s.phone.type('New password', next);
    await s.phone.type('Confirm new password', next);
    if (isLost) s.net.next = 'lost';
    await s.phone.tap('Save changes');
    if (current !== account.password) {
      // Without an answer the app tries the new password, and this one happens to be theirs already
      await s.phone.answer(isLost && next === account.password ? 'Changes saved' : 'Could not save your changes');
      for (const label of ['Current password', 'New password', 'Confirm new password']) {
        if (s.phone.reads(label)) await s.phone.type(label, '');
      }
      return;
    }
    await s.phone.answer('Changes saved');
    account.password = next;
    account.session++;
    isIn(s, account);
  };
  const rename = async (s: Seat) => {
    const name = pick(NAMES);
    log.push(`   ${name}`);
    await s.phone.tap('Profile');
    await s.phone.type('Name', name);
    await s.phone.tap('Save changes');
    await s.phone.answer('Changes saved');
    s.login!.account.name = name;
  };
  const verifyLater = async (s: Seat) => {
    const { account } = s.login!;
    if (account.verified) return;
    aMinuteLater();
    await s.phone.tap('Post a gig');
    await s.phone.type('What do you need done?', 'Carry boxes');
    await s.phone.type('Reward in dollars', '20');
    await s.phone.tap('Continue to payment');
    await s.phone.answer('Verify your email first', 'Send code');
    await s.phone.sees('Check your email');
    await s.phone.type('6-digit code', await mailedCode(account.email));
    await s.phone.tap('Verify email');
    await s.phone.answer('Email verified');
    account.verified = true;
  };
  const leave = async (s: Seat) => {
    await s.phone.tap('Profile');
    await s.phone.tap('Log out');
    await s.phone.answer('Log out?', 'Log out');
    await s.phone.sees('New to PinGig?');
    s.login = null;
  };
  const remove = async (s: Seat) => {
    const isLost = r() < 0.3;
    if (isLost) log.push('   the answer is lost');
    await s.phone.tap('Profile');
    await s.phone.tap('Delete account');
    if (isLost) s.net.next = 'lost';
    await s.phone.answer('Delete account?', 'Delete');
    await s.phone.answer('Account deleted');
    s.login!.account.gone = true;
    await s.phone.sees('New to PinGig?');
    s.login = null;
  };
  const restart = async (s: Seat) => {
    await s.phone.closeApp();
    await s.phone.openApp();
  };

  const outside = { signUp, signUp2: signUp, enter, enter2: enter, enter3: enter, forgot, restart };
  const inside = { changePassword, changePassword2: changePassword, rename, verifyLater, leave, remove, restart };

  const check = async () => {
    for (const s of seats) {
      await ready(s);
      if (!holds(s)) continue;
      const { account } = s.login!;
      await s.phone.tap('Profile');
      await s.phone.until(() => s.phone.typedIn('Email') === account.email && s.phone.typedIn('Name') === account.name, `${account.name}, ${account.email}`);
      await s.phone.tap('Nearby');
    }
    // No notification for an account reaches a phone that isn't logged in to it
    for (const { email, push } of database('SELECT email, "expoPushToken" AS push FROM users WHERE "expoPushToken" = ANY($1)', [seats.map((s) => s.push)])) {
      const s = seats.find((x) => x.push === push)!;
      expect([push, email]).toEqual([push, holds(s) ? s.login!.account.email : null]);
    }
  };

  for (let i = 0; i < STEPS; i++) {
    const s = pick(seats);
    await ready(s);
    const moves: Record<string, (s: Seat) => Promise<unknown>> = holds(s) ? inside : outside;
    const what = accounts.length ? pick(Object.keys(moves)) : 'signUp';
    log.push(`${i}. ${s.phone.owner}: ${what}`);
    s.net.hits = 0;
    await moves[what](s);
    s.net.next = null;
    await check();
  }
}

test.each(SEEDS)('accounts on three phones, days %d', async (seed) => {
  const log: string[] = [];
  try {
    await days(seed, log);
  } catch (error: any) {
    error.message = `seed ${seed}\n${log.join('\n')}\n${error.message}`;
    throw error;
  }
});
