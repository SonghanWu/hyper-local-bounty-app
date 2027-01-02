/**
 * Random days of tapping notifications, new and old: with the app open, in a pocket, closed or
 * without a signal, from a chat or a half-filled form, and after the phone changed hands.
 * A tap shows its own gig as it is now, or says that there is nothing to see any more, and
 * never anything of the person who used the phone before. SEEDS=7 STEPS=40 replays one.
 */
import fs from 'fs';
import { database, Network, phoneFor } from './support';
import { chat, emailFor, logIn, logOut, newcomer, signUp, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const SEEDS: number[] = String(process.env.SEEDS || '1,2').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 24);
/** Longer than a request on a dead connection takes to be given up, and tried again. */
const PATIENCE_MS = 30_000;
jest.setTimeout(240_000);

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

type Push = { to: string; title: string; body: string; data: { type: string; orderId?: string } };
const pushesTo = (token: string): Push[] =>
  fs
    .readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8')
    .split('\n')
    .filter((line) => line.startsWith('FLOW push ') && line.includes(token))
    .map((line) => JSON.parse(line.slice('FLOW push '.length)));

const nets: Network[] = [];
afterEach(() => nets.splice(0).forEach((net) => net.stop()));

async function days(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T,>(of: readonly T[]) => of[Math.floor(r() * of.length)];
  const home = somewhere();
  const net = await Network.start();
  nets.push(net);

  // Ann and Ben share a phone. Cal deals with both of them on another one
  const phone = phoneFor('Ann', net);
  const { device } = phone;
  const token = (device.pushToken = `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`);
  const emails = { Ann: emailFor('Ann'), Ben: emailFor('Ben') };
  type Who = keyof typeof emails;
  const cal = await newcomer(phoneFor('Cal'), home);
  await setUpPayouts(cal);
  await newcomer(phone, home, emails.Ann);
  const gigs: Array<{ id: string; title: string; of: Who | 'Cal' }> = [];
  for (const title of ['Feed the cat', 'Carry a sofa']) gigs.push({ id: await paidGig(phone, title), title, of: 'Ann' });
  await logOut(phone);
  (phone as { owner: string }).owner = 'Ben';
  await signUp(phone, emails.Ben);
  await phone.sees('Gigs near you');
  await setUpPayouts(phone);
  gigs.push({ id: await paidGig(phone, 'Fix a shelf'), title: 'Fix a shelf', of: 'Ben' });
  gigs.push({ id: await paidGig(cal, 'Mow the lawn'), title: 'Mow the lawn', of: 'Cal' });
  await phone.call('post', `/orders/${gigs[3].id}/accept`);

  let who: Who | null = 'Ben';
  let isOpen = true;
  const row = (id: string) =>
    (database('SELECT status, "helperId" AS helper, "requesterId" AS requester FROM orders WHERE id = $1', [id]) as any[])[0];
  const idOf = (email: string) => (database('SELECT id FROM users WHERE email = $1', [email]) as any[])[0].id;
  const ids = { Ann: idOf(emails.Ann), Ben: idOf(emails.Ben) };

  const calm = async () => {
    while (device.dialogs.length) {
      const { title } = device.dialogs[device.dialogs.length - 1];
      log.push(`   reads "${title}"`);
      phone.putAway();
      await phone.rest();
    }
  };

  /** Which of the gigs this page is about, if it is a gig's. */
  const LABEL: Record<string, string> = { PENDING: 'Open', ACCEPTED: 'In progress', COMPLETED: 'Completed', CANCELLED: 'Cancelled' };
  const page = () => (phone.reads('Requester') ? gigs.find(({ title }) => phone.reads(title)) : undefined);
  const isShown = (id: string) => page()?.id === id && phone.reads(LABEL[row(id).status]);

  const tapNews = async (about: { orderId?: string; type: string }, how: 'open' | 'pocket' | 'closed') => {
    const gig = gigs.find(({ id }) => id === about.orderId)!;
    log.push(`   ${about.type} about "${gig.title}", ${how}`);
    if (how === 'closed') {
      if (isOpen) await phone.closeApp();
      device.startedFrom = about;
      await phone.openApp();
      isOpen = true;
    } else {
      if (!isOpen) return;
      if (how === 'pocket') await phone.goTo('background');
      device.tapNotification(about);
      if (how === 'pocket') await phone.goTo('active');
    }
    await phone.rest();
    if (!who) {
      // Nothing may happen at all
      for (let i = 0; i < 6; i++) {
        const [says] = device.dialogs;
        if (says || !phone.reads('New to PinGig?')) throw new Error(`Nobody is logged in, but: ${says?.title ?? phone.lines().join(' | ')}`);
        await phone.rest();
      }
      return;
    }
    // Without a signal it says so, and is tapped again once there is one. A page that was open stays, and catches up by itself
    if (!net.isOnline) {
      const isToldOff = () => device.dialogs.some(({ title }) => title === "Couldn't load this gig");
      await phone.until(() => isToldOff() || page()?.id === gig.id, 'word that there is no connection');
      const again = isToldOff();
      await calm();
      net.restore();
      log.push('   signal back');
      if (again) device.tapNotification(about);
      await phone.rest();
    }
    const { status, helper, requester } = row(gig.id);
    const mayRead = [helper, requester].includes(ids[who]) || status === 'PENDING';
    let toldGone = false;
    const end = Date.now() + PATIENCE_MS;
    const isRight = () => {
      const says = device.dialogs.map(({ title }) => title);
      if (says.some((title) => /^(Couldn't load this gig|No longer available)$/.test(title))) toldGone = true;
      return mayRead ? isShown(gig.id) : toldGone;
    };
    while (!isRight() && Date.now() < end) {
      // News about something else may be in front
      if (mayRead) phone.putAway();
      // It waits behind the form they were filling in
      if (phone.hasButton('Close')) await phone.tapNow('Close');
      await phone.rest();
    }
    if (!isRight()) throw new Error(`"${gig.title}" is ${status}, ${who} ${mayRead ? 'may see it' : 'may not see it'}, but: ${phone.lines().join(' | ')}`);
    if (mayRead && toldGone) log.push('   after "could not load"');
    await calm();
    if (!mayRead) {
      await phone.until(() => !phone.reads(gig.title) || !phone.reads('Requester'), 'the gig page to go');
    }
  };

  const moves: Record<string, () => Promise<unknown>> = {
    async tap() {
      const news = pushesTo(token).filter(({ data }) => gigs.some(({ id }) => id === data.orderId));
      if (!news.length) return;
      await tapNews(pick(news).data as any, pick(['open', 'pocket', 'closed'] as const));
    },
    async twice() {
      const news = pushesTo(token).filter(({ data }) => gigs.some(({ id }) => id === data.orderId));
      if (!news.length || !who || !isOpen || !net.isOnline) return;
      const first = pick(news).data;
      log.push(`   ${first.type} about "${gigs.find(({ id }) => id === first.orderId)!.title}", and at once`);
      device.tapNotification(first as any);
      await tapNews(pick(news).data as any, 'open');
    },
    async cal() {
      const gig = pick(gigs);
      const { status, helper } = row(gig.id);
      const isCals = helper === cals;
      const act = gig.of === 'Cal'
        ? (status === 'ACCEPTED' ? pick(['chat', 'chat', 'complete']) : null)
        : status === 'PENDING' ? 'accept' : status === 'ACCEPTED' && isCals ? pick(['chat', 'chat', 'cancel', 'mark-done']) : null;
      if (!act) return;
      log.push(`   ${act} "${gig.title}"`);
      if (act === 'chat') await say(gig.id);
      else await cal.call('post', `/orders/${gig.id}/${act}`).catch((error: any) => log.push(`   ${error.response?.data?.message}`));
    },
    async signal() {
      log.push(`   ${net.isOnline ? 'gone' : 'back'}`);
      if (net.isOnline) net.cut();
      else net.restore();
    },
    async hands() {
      if (!isOpen || !net.isOnline) return;
      await calm();
      if (who) {
        await phone.goHome();
        log.push(`   ${who} logs out`);
        await logOut(phone);
        who = null;
        return;
      }
      who = pick(['Ann', 'Ben'] as const);
      log.push(`   ${who} logs in`);
      await logIn(phone, emails[who]);
      await phone.sees('Gigs near you');
    },
    async close() {
      if (!isOpen) return;
      await phone.closeApp();
      isOpen = false;
    },
    async elsewhere() {
      if (!who || !isOpen || !net.isOnline) return;
      await calm();
      await phone.goHome();
      const to = pick(['form', 'chat', 'Wallet', 'Map', 'Profile']);
      log.push(`   ${to}`);
      if (to === 'form') {
        await phone.tap('Post a gig');
        await phone.type('What do you need done?', 'Half a thought');
      } else if (to === 'chat') {
        const mine = gigs.find(({ id }) => row(id).status === 'ACCEPTED' && [row(id).helper, row(id).requester].includes(ids[who!]));
        if (!mine) return;
        await phone.tap('My gigs');
        await phone.tap(row(mine.id).helper === ids[who!] ? /^Helping \(/ : /^Posted \(/);
        await phone.tap(mine.title);
        await phone.tap('Chat with Cal');
      } else await phone.tap(to);
    },
  };
  const cals = (database('SELECT "requesterId" AS id FROM orders WHERE id = $1', [gigs[3].id]) as any[])[0].id;
  const say = async (orderId: string) => {
    await cal.goHome();
    const { requester } = row(orderId);
    await cal.tap('My gigs');
    await cal.tap(requester === cals ? /^Posted \(/ : /^Helping \(/);
    const gig = gigs.find(({ id }) => id === orderId)!;
    for (let i = 0; i < 20 && !cal.reads(gig.title); i++) await cal.pullToRefresh();
    await cal.tap(gig.title);
    await cal.tap(/^Chat with /);
    await chat(cal, 'On my way');
    await cal.rest();
  };

  const names = [...Object.keys(moves), 'tap', 'tap', 'tap', 'cal', 'cal', 'elsewhere', 'hands'];
  for (let i = 0; i < STEPS; i++) {
    const what = pick(names);
    log.push(`${i}. ${what}`);
    await moves[what]();
  }
}

test.each(SEEDS)('tapped notifications, days %d', async (seed) => {
  const log: string[] = [];
  try {
    await days(seed, log);
  } catch (error: any) {
    throw new Error(`seed ${seed}\n${log.join('\n')}\n${error.stack ?? error.message}`);
  }
});
