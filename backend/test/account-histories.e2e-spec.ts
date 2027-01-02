/**
 * Random histories of a few people with a few addresses, numbers and phones: sign-ups, logins,
 * codes, forgotten passwords, suspensions and deletions in any order, checked after every step
 * against a small model. A failure prints its seed and steps: SEEDS=17 replays it.
 */
import { randomUUID } from 'crypto';
import { MailService } from '../src/mail/mail.service';
import { UsersService } from '../src/users/users.service';
import { Harness } from './harness';

const [from, to] = (process.env.SEEDS ?? '1-25').split('-').map(Number);
const SEEDS = Array.from({ length: (to ?? from) - from + 1 }, (_, i) => from + i);
const STEPS = Number(process.env.STEPS ?? 60);

jest.setTimeout(90000);

const PASSWORDS = ['Sunny123day', 'Rainy456night', 'Windy789noon'];
const NAMES = ['Ann', 'Ben', 'Cleo', 'Dov'];

/** mulberry32, as in money-histories */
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

interface Code { code: string; at: number; tries: number }
interface Account {
  id: string;
  email: string;
  phone: string | null;
  name: string;
  password: string;
  verified: boolean;
  created: number;
  suspended: boolean;
  gone: boolean;
  /** Goes up whenever all its logins end. */
  session: number;
  verification: Code | null;
  verificationSent: number | null;
  reset: Code | null;
  changes: number;
  push: string | null;
}
interface Phone { push: string; login: { token: string; account: Account; session: number } | null }

let h: Harness;
let mails: Array<{ to: string; text: string }> = [];
let isMailDown = false;

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(h.get(MailService), 'send').mockImplementation(async (to, _subject, text) => {
    if (isMailDown) throw new Error('mail is down');
    mails.push({ to, text });
  });
});
afterAll(() => h.stop());

async function history(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T>(of: T[]) => of[Math.floor(r() * of.length)];
  const users = h.get(UsersService);
  const own = randomUUID().slice(0, 8);
  const emails = [1, 2, 3].map((i) => `p${i}-${own}@test.com`);
  const line = String(2_000_000 + Math.floor(Math.random() * 7_999_000));
  const numbers = ['212', '646', '917'].map((area) => `+1${area}${line}`);
  const accounts: Account[] = [];
  const phones: Phone[] = [0, 1, 2, 3].map((i) => ({ push: `ExponentPushToken[${own}-${i}]`, login: null }));
  const mailed = { verification: new Map<string, number>(), reset: new Map<string, number>() };
  /** Codes that were mailed at some time, also those that no longer work. */
  const seen: string[] = ['000000'];
  const seenResets: string[] = ['00000000'];
  /** The newest reset code mailed to each address, also once it is spent or cancelled. */
  const newest = new Map<string, string>();
  let now = 0;

  const alive = () => accounts.filter((a) => !a.gone);
  const withEmail = (email: string) => alive().find((a) => a.email === email);
  const withNumber = (number: string) => alive().find((a) => a.phone === number);
  /** As people type it. */
  const typed = (email: string) => pick([email, email.toUpperCase(), ` ${email} `, email]);
  const dialled = (number: string) => {
    const [area, a, b] = [number.slice(2, 5), number.slice(5, 8), number.slice(8)];
    return pick([number, `(${area}) ${a}-${b}`, `1-${area}-${a}-${b}`, `001 ${area} ${a} ${b}`, `${area}${a}${b}`]);
  };
  const codeIn = (address: string, digits: number) => {
    const mine = mails.filter((m) => m.to.toLowerCase() === address && !/password was changed/i.test(m.text));
    return mine.at(-1)?.text.match(new RegExp(`code is (\\d{${digits}})\\.`))?.[1];
  };
  const count = (of: Map<string, number>, address: string, by = 1) => of.set(address, (of.get(address) ?? 0) + by);

  const endLogins = (a: Account) => {
    a.session++;
    a.push = null;
  };
  const holds = (p: Phone) => {
    const l = p.login;
    return !!l && !l.account.gone && !l.account.suspended && l.account.session === l.session;
  };
  const expectStatus = (got: { status: number; body: any }, want: number) => {
    if (got.status !== want) throw new Error(`should be ${want}, was ${got.status} ${JSON.stringify(got.body).slice(0, 200)}`);
  };

  const steps: Record<string, (p: Phone) => Promise<void>> = {
    async register(p) {
      const email = pick(emails);
      const number = r() < 0.5 ? pick(numbers) : null;
      const password = pick(PASSWORDS);
      const name = pick(NAMES);
      isMailDown = r() < 0.15;
      log.push(`   ${email.slice(0, 2)} ${number?.slice(2, 5) ?? 'no number'} ${password} ${name}${isMailDown ? ', mail is down' : ''}`);
      mails = [];
      const got = await h.http('POST', '/auth/register', {
        body: { email: typed(email), password, name, ...(number && { phone: dialled(number) }) },
      });
      const wasDown = isMailDown;
      isMailDown = false;
      const there = withEmail(email);
      const taken = !!number && !!withNumber(number) && withNumber(number) !== there;
      if (there) {
        // The same sign-up once more, as its answer may have been lost
        if (there.verified || now - there.created > 15 || there.password !== password) return expectStatus(got, 409);
        if (there.suspended) return expectStatus(got, 403);
        if (taken) return expectStatus(got, 409);
        expectStatus(got, 201);
        expect(mails).toEqual([]);
        expect(got.body.user.id).toBe(there.id);
        expect(got.body.codeSent).toBe(there.verificationSent === null ? false : undefined);
        Object.assign(there, { name, phone: number });
        p.login = { token: got.body.token, account: there, session: there.session };
        return;
      }
      if (taken) return expectStatus(got, 409);
      expectStatus(got, 201);
      const a: Account = {
        id: got.body.user.id, email, phone: number, name, password, verified: false, created: now, suspended: false, gone: false, session: 0,
        verification: null, verificationSent: null, reset: null, changes: 0, push: null,
      };
      accounts.push(a);
      const sent = !wasDown && (mailed.verification.get(email) ?? 0) < 10;
      expect(got.body.codeSent).toBe(sent ? undefined : false);
      expect(mails).toHaveLength(sent ? 1 : 0);
      if (sent) noteVerification(a);
      p.login = { token: got.body.token, account: a, session: 0 };
    },
    async login(p) {
      const email = r() < 0.6 ? pick(emails) : null;
      const number = pick(numbers);
      const a = email ? withEmail(email) : withNumber(number);
      const password = a && r() < 0.75 ? a.password : pick(PASSWORDS);
      log.push(`   ${email?.slice(0, 2) ?? number.slice(2, 5)} ${password}`);
      const got = await h.http('POST', '/auth/login', { body: { identifier: email ? typed(email) : dialled(number), password } });
      if (!a || a.password !== password) return expectStatus(got, 401);
      if (a.suspended) return expectStatus(got, 403);
      expectStatus(got, 201);
      expect(got.body.user.id).toBe(a.id);
      p.login = { token: got.body.token, account: a, session: a.session };
    },
    async logout(p) {
      const got = await h.http('POST', '/auth/forget-phone', { body: { expoPushToken: p.push } });
      expectStatus(got, 200);
      accounts.forEach((a) => a.push === p.push && (a.push = null));
      p.login = null;
    },
    async resend(p) {
      if (!p.login) return;
      const a = p.login.account;
      mails = [];
      const got = await h.http('POST', '/auth/resend-verification', { token: p.login.token });
      if (!holds(p)) return expectStatus(got, 401);
      if (a.verified) return expectStatus(got, 400);
      if ((mailed.verification.get(a.email) ?? 0) >= 10) return expectStatus(got, 429);
      if (a.verificationSent !== null && now - a.verificationSent < 1) return expectStatus(got, 429);
      expectStatus(got, 200);
      noteVerification(a);
    },
    async verify(p) {
      if (!p.login) return;
      const a = p.login.account;
      const guesses = r() < 0.2 ? 4 + Math.floor(r() * 3) : 0;
      const code = (guesses || r() < 0.6) && a.verification ? a.verification.code : pick(seen);
      log.push(`   ${guesses ? `${guesses} wrong guesses, then ` : ''}${code}`);
      for (let i = 0; i < guesses; i++) {
        const wrong = await h.http('POST', '/auth/verify-email', { token: p.login.token, body: { code: 'x' } });
        expectStatus(wrong, !holds(p) ? 401 : a.verified ? 200 : 400);
        if (holds(p) && a.verification && now - a.verification.at < 15) a.verification.tries = Math.min(5, a.verification.tries + 1);
      }
      const got = await h.http('POST', '/auth/verify-email', { token: p.login.token, body: { code: pick([code, ` ${code} `]) } });
      if (!holds(p)) return expectStatus(got, 401);
      if (a.verified) return expectStatus(got, 200);
      const v = a.verification;
      if (!v || now - v.at >= 15 || v.tries >= 5) return expectStatus(got, 400);
      v.tries++;
      if (v.code !== code) return expectStatus(got, 400);
      expectStatus(got, 200);
      Object.assign(a, { verified: true, verification: null });
    },
    async forgot() {
      const email = pick(emails);
      isMailDown = r() < 0.15;
      log.push(`   ${email.slice(0, 2)}${isMailDown ? ', mail is down' : ''}`);
      mails = [];
      const got = await h.http('POST', '/auth/forgot-password', { body: { email: typed(email) } });
      expectStatus(got, 200);
      expect(got.body.message).toBe('If this email has an account, we sent a code to it.');
      // The mail, or what follows when it fails, comes after the answer
      await new Promise((done) => setTimeout(done, isMailDown ? 60 : 15));
      const wasDown = isMailDown;
      isMailDown = false;
      const a = withEmail(email);
      const wait = (mailed.reset.get(email) ?? 0) < 10 ? 1 : 60;
      const sent = !!a && !wasDown && (!a.reset || now - a.reset.at >= wait);
      expect(mails.map((m) => m.to)).toEqual(sent ? [email] : []);
      if (!sent) return;
      // Nobody is greeted by the name a stranger may have signed them up with
      expect(mails[0].text.startsWith(a.verified ? `Hi ${a.name},` : 'Hi,')).toBe(true);
      a.reset = { code: codeIn(email, 8)!, at: now, tries: 0 };
      seenResets.push(a.reset.code);
      newest.set(email, a.reset.code);
      if (wait === 1) count(mailed.reset, email);
    },
    async reset() {
      const email = pick(emails);
      const a = withEmail(email);
      const code = r() < 0.75 ? newest.get(email) ?? '11111111' : pick(seenResets);
      const newPassword = pick(PASSWORDS);
      log.push(`   ${email.slice(0, 2)} ${code} ${newPassword}`);
      mails = [];
      const got = await h.http('POST', '/auth/reset-password', { body: { email: typed(email), code, newPassword } });
      if (!a?.reset || now - a.reset.at > 15 || a.reset.tries >= 20) return expectStatus(got, 400);
      a.reset.tries++;
      if (a.reset.code !== code) return expectStatus(got, 400);
      expectStatus(got, 200);
      Object.assign(a, { password: newPassword, reset: null, verified: true, verification: null });
      endLogins(a);
      expect(mails.map((m) => m.to)).toEqual([email]);
    },
    async password(p) {
      if (!p.login) return;
      const a = p.login.account;
      if (a.changes >= 9) return;
      const currentPassword = r() < 0.8 ? a.password : pick(PASSWORDS);
      const newPassword = pick(PASSWORDS);
      log.push(`   ${currentPassword} -> ${newPassword}`);
      mails = [];
      const got = await h.http('PATCH', '/users/me', { token: p.login.token, body: { currentPassword, newPassword } });
      if (!holds(p)) return expectStatus(got, 401);
      a.changes++;
      if (currentPassword !== a.password) return expectStatus(got, 400);
      expectStatus(got, 200);
      Object.assign(a, { password: newPassword, reset: null });
      endLogins(a);
      p.login = { token: got.body.token, account: a, session: a.session };
      expect(mails.map((m) => m.to)).toEqual([a.email]);
    },
    async rename(p) {
      if (!p.login) return;
      const name = pick(NAMES);
      const got = await h.http('PATCH', '/users/me', { token: p.login.token, body: { name } });
      if (!holds(p)) return expectStatus(got, 401);
      expectStatus(got, 200);
      p.login.account.name = name;
    },
    async alerts(p) {
      if (!p.login) return;
      const isOn = r() < 0.75;
      log.push(`   ${isOn ? 'on' : 'off'}`);
      const got = await h.http(isOn ? 'POST' : 'DELETE', '/users/push-token', { token: p.login.token, body: { expoPushToken: p.push } });
      if (!holds(p)) return expectStatus(got, 401);
      expectStatus(got, isOn ? 201 : 200);
      if (isOn) {
        accounts.forEach((a) => a.push === p.push && (a.push = null));
        p.login.account.push = p.push;
      } else if (p.login.account.push === p.push) p.login.account.push = null;
    },
    async suspend() {
      const a = pick(alive());
      if (!a) return;
      log.push(`   ${a.email.slice(0, 2)}`);
      await users.suspend(a.id);
      if (!a.suspended) endLogins(a);
      a.suspended = true;
    },
    async unsuspend() {
      const a = pick(alive().filter((x) => x.suspended));
      if (!a) return;
      await users.unsuspend(a.id);
      a.suspended = false;
    },
    async delete(p) {
      if (!p.login) return;
      const a = p.login.account;
      const onlyUnverified = r() < 0.5;
      log.push(`   ${a.email.slice(0, 2)}${onlyUnverified ? ', if unverified' : ''}`);
      const got = await h.http('DELETE', `/users/me${onlyUnverified ? '?unverifiedOnly=true' : ''}`, { token: p.login.token });
      if (!holds(p)) return expectStatus(got, 401);
      if (onlyUnverified && a.verified) return expectStatus(got, 409);
      expectStatus(got, 200);
      Object.assign(a, { gone: true, push: null });
    },
    async time() {
      const minutes = pick([2, 2, 10, 20, 70]);
      log.push(`   ${minutes} minutes`);
      now += minutes;
      await h.db.query(
        `UPDATE users SET ${['emailVerificationSentAt', 'emailVerificationExpiresAt', 'passwordResetSentAt', 'createdAt']
          .map((c) => `"${c}" = "${c}" - $2 * interval '1 minute'`)
          .join(', ')} WHERE id = ANY($1)`,
        [accounts.map((a) => a.id), minutes],
      );
    },
  };
  const noteVerification = (a: Account) => {
    expect(mails.map((m) => m.to)).toEqual([a.email]);
    a.verification = { code: codeIn(a.email, 6)!, at: now, tries: 0 };
    a.verificationSent = now;
    seen.push(a.verification.code);
    count(mailed.verification, a.email);
  };

  const check = async () => {
    for (const [i, p] of phones.entries()) {
      if (!p.login) continue;
      const a = p.login.account;
      const got = await h.http('GET', '/auth/me', { token: p.login.token });
      if (got.status !== (holds(p) ? 200 : 401)) throw new Error(`phone ${i}: its login ${holds(p) ? 'should work' : 'should have ended'}, was ${got.status}`);
      if (holds(p)) {
        const { id, email, name, emailVerified } = got.body;
        expect({ id, email, name, emailVerified }).toEqual({ id: a.id, email: a.email, name: a.name, emailVerified: a.verified });
      }
    }
    const rows = await h.db.query(`SELECT id, "expoPushToken" AS push, phone, email FROM users WHERE id = ANY($1)`, [accounts.map((a) => a.id)]);
    for (const a of accounts) {
      const { push, phone, email } = rows.find((x: any) => x.id === a.id);
      expect({ push, email, phone: phone?.replace(/^(\+?1|001)?(?=\d{10}$)/, '+1') ?? null }).toEqual({
        push: a.push,
        email: a.gone ? null : a.email,
        phone: a.gone ? null : a.phone,
      });
    }
  };

  const often = ['register', 'login', 'login', 'verify', 'forgot', 'reset', 'password', 'alerts', 'time'];
  const all = [...often, ...often, ...often, 'logout', 'resend', 'resend', 'rename', 'suspend', 'unsuspend', 'unsuspend', 'delete'];
  for (let i = 0; i < STEPS; i++) {
    const what = i < 2 ? 'register' : pick(all);
    const p = pick(phones);
    log.push(`${i}. ${what} on phone ${phones.indexOf(p)}`);
    await steps[what](p);
    await check();
  }
}

it.each(SEEDS)('accounts, history %d', async (seed) => {
  const log: string[] = [];
  isMailDown = false;
  try {
    await history(seed, log);
  } catch (error) {
    error.message = `seed ${seed}\n${log.join('\n')}\n${error.message}`;
    throw error;
  }
});
