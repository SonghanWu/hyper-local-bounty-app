/**
 * Random days of watching: Ann and Ben each leave a screen open and touch nothing, while what
 * they do happens on their other phones, answers come late or not at all, and the live
 * connection drops. Once things are quiet, each open screen says what the same screen says
 * when it is opened anew on another phone.
 * SEEDS=7 STEPS=40 replays one.
 */
import { database, phoneFor, ServerTrouble, stripeEvent, type Phone } from './support';
import { emailFor, logIn, newcomer, openMyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const SEEDS: number[] = String(process.env.SEEDS || '3,7').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 16);
/** The live connection may take a while to come back, and then everything is asked again. */
const PATIENCE_MS = 30_000;

jest.setTimeout(240_000);

type Screen = 'page' | 'Posted' | 'Helping' | 'Wallet';

interface Person {
  name: string;
  watches: Phone;
  /** For what they do, and to see how things really are. */
  other: Phone;
  server: ServerTrouble;
  screen: Screen;
  /** Their server is up again. */
  isUp: Promise<void>;
}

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

const servers: ServerTrouble[] = [];
afterEach(() => servers.splice(0).forEach((each) => each.stop()));

async function days(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T,>(of: readonly T[]) => of[Math.floor(r() * of.length)];
  const home = somewhere();
  const people: Person[] = [];
  for (const name of ['Ann', 'Ben']) {
    const server = await ServerTrouble.start();
    servers.push(server);
    const email = emailFor(name);
    const watches = await newcomer(phoneFor(name, server), home, email);
    const other = phoneFor(name);
    other.device.location = { ...home };
    await other.openApp();
    await logIn(other, email);
    await other.sees('Gigs near you');
    people.push({ name, watches, other, server, screen: 'Helping', isUp: Promise.resolve() });
  }
  const [ann, ben] = people;
  await setUpPayouts(ben.other);

  let count = 0;
  let gig = { id: '', title: '' };
  const post = async () => {
    const title = `Errand ${++count}`;
    gig = { id: await paidGig(ann.other, title, 10 + Math.floor(r() * 50)), title };
    log.push(`   ${title}`);
  };
  const row = () => database('SELECT * FROM orders WHERE id = $1', [gig.id])[0];

  const read = (p: Person, phone: Phone) => {
    for (const { title, message } of phone.news()) if (phone === p.watches) log.push(`   ${p.name} reads "${title}": ${message}`);
    phone.putAway();
  };
  const open = async (p: Person, phone: Phone, screen: Screen) => {
    read(p, phone);
    await phone.goHome();
    if (screen === 'page') await openMyGig(phone, gig.title, p === ann ? 'Posted' : 'Helping');
    else if (screen === 'Wallet') await phone.tap('Wallet');
    else {
      await phone.tap('My gigs');
      await phone.tap(new RegExp(`^${screen} \\(`));
    }
  };
  const isTheirs = (p: Person) => p === ann || row().helperId !== null;
  const look = async (p: Person, screen: Screen) => {
    await p.isUp;
    log.push(`   ${p.name} opens ${screen === 'page' ? gig.title : screen}`);
    await open(p, p.watches, screen);
    p.screen = screen;
  };

  const does = async (p: Person, what: string, method: 'post' | 'put', url: string, data?: object) => {
    log.push(`   ${p.name}: ${what}`);
    await p.other.call(method, url, data).catch((error) => log.push(`   ${error.response?.data?.message ?? error.message}`));
    // They cancel more here than the server allows in a day
    database('UPDATE orders SET "paidCancelAt" = NULL WHERE id = $1', [gig.id]);
    // Their own other phone isn't told of what they do themselves
    p.server.calm();
    const isGone = p.screen === 'page' && p === ben && !isTheirs(ben);
    await look(p, isGone ? 'Helping' : p.screen);
  };
  /** Whatever can come next for the gig. */
  const happens = async () => {
    const now = row();
    const at = `/orders/${gig.id}`;
    if (now.status === 'CANCELLED' || now.status === 'COMPLETED') {
      await post();
      await look(ann, ann.screen);
      if (ben.screen === 'page') await look(ben, 'Helping');
    } else if (now.status === 'PENDING') {
      if (r() < 0.8) await does(ben, 'accepts', 'post', `${at}/accept`);
      else await does(ann, 'cancels', 'post', `${at}/cancel`);
    } else if (now.cancelRequestedAt && !now.cancelDeclinedAt) {
      const answer = pick(['approve', 'decline']);
      await does(ben, answer, 'post', `${at}/cancel-request/${answer}`);
    } else if (now.doneAt) {
      if (r() < 0.75) await does(ann, 'confirms', 'post', `${at}/complete`);
      else await does(ann, 'reports a problem', 'post', `${at}/dispute`);
    } else {
      await pick([
        () => does(ben, 'is done', 'post', `${at}/mark-done`),
        () => does(ben, 'is done', 'post', `${at}/mark-done`),
        () => does(ben, 'drops out', 'post', `${at}/cancel`),
        () => does(ann, 'asks to cancel', 'post', `${at}/cancel`),
      ])();
    }
  };

  let disputes = 0;
  const disputeOf = new Map<string, string>();
  /** The bank, PinGig's team or time does something to a gig, this one or an earlier one. Neither of them did. */
  const fromOutside = async () => {
    const all = database(
      `SELECT id, title, "paymentStatus" AS paid, "paymentIntentId" AS payment, "rewardAmount" AS reward,
              "chargebackAt" IS NOT NULL AS held FROM orders WHERE "requesterId" = (SELECT "requesterId" FROM orders WHERE id = $1)`,
      [gig.id],
    ) as unknown as Array<{ id: string; title: string; paid: string; payment: string; reward: string; held: boolean }>;
    // 48 or 72 hours without an answer: the server's timer decides
    const now = row();
    const waits = now.status === 'ACCEPTED' && !now.disputedAt && !now.cancelDeclinedAt && !now.chargebackAt && (now.doneAt || now.cancelRequestedAt);
    if (waits && r() < 0.5) {
      log.push(`   three days pass without an answer about ${gig.title}`);
      const back = `- interval '73 hours'`;
      database(
        `UPDATE orders SET "createdAt" = "createdAt" ${back}, "acceptedAt" = "acceptedAt" ${back}, "doneAt" = "doneAt" ${back}, "cancelRequestedAt" = "cancelRequestedAt" ${back} WHERE id = $1`,
        [gig.id],
      );
      for (const end = Date.now() + 20_000; row().status === 'ACCEPTED' && Date.now() < end; ) await ann.other.rest();
      if (row().status === 'ACCEPTED') throw new Error(`Nothing happened to ${gig.title}`);
      return;
    }
    const it = pick(all.filter(({ id, held, paid }) => (!held || disputeOf.has(id)) && (paid === 'PAID' || paid === 'PAID_OUT')));
    if (!it) return;
    const charge = { payment_intent: it.payment, charge: `ch_${it.id}` };
    const dispute = { ...charge, amount: Math.round(Number(it.reward) * 100), currency: 'usd', reason: 'fraudulent' };
    if (it.held) {
      const status = pick(['won', 'lost']);
      log.push(`   the bank's answer on ${it.title}: ${status}`);
      await stripeEvent('charge.dispute.closed', { ...dispute, id: disputeOf.get(it.id), status });
      disputeOf.delete(it.id);
    } else if (r() < 0.6) {
      disputeOf.set(it.id, `dp_watch_${process.pid}_${seed}_${++disputes}`);
      log.push(`   a chargeback on ${it.title}`);
      await stripeEvent('charge.dispute.created', { ...dispute, id: disputeOf.get(it.id), status: 'needs_response' });
    } else {
      log.push(`   ${it.title} is refunded in Stripe's dashboard`);
      await stripeEvent('charge.refunded', { id: charge.charge, payment_intent: it.payment, refunded: true });
    }
  };

  const check = async () => {
    for (const p of people) {
      await p.isUp;
      p.server.calm();
    }
    log.push('   quiet');
    for (const p of people) {
      const end = Date.now() + PATIENCE_MS;
      let differs = '';
      do {
        await p.watches.rest();
        read(p, p.watches);
        // The page of a gig that is no longer theirs closes by itself
        if (p.screen === 'page' && !p.watches.canGoBack()) p.screen = p === ann ? 'Posted' : 'Helping';
        await open(p, p.other, p.screen);
        for (let i = 0; i < 4; i++) await p.other.rest();
        read(p, p.other);
        read(p, p.watches);
        const [seen, really] = [p.watches, p.other].map((phone) =>
          // Nothing depends on stamps, so a page without an answer about them has none
          phone.lines().join('\n').replace(/\nThis gig earned you (.|\n)*?(?=\nOpen in Maps)/, '').split('\n'));
        differs = seen.join('\n') === really.join('\n')
          ? ''
          : `${p.name}'s ${p.screen} says\n  ${seen.join('\n  ')}\nbut it is\n  ${really.join('\n  ')}`;
      } while (differs && Date.now() < end);
      if (differs) throw new Error(differs);
    }
  };

  const trouble: Record<string, (p: Person) => Promise<unknown>> = {
    async slow(p) {
      for (let i = 0; i < 3; i++) p.server.on(/^GET \/(?!socket)/, { delayMs: Math.floor(r() * 4000) });
    },
    async failing(p) {
      p.server.on(/^GET \/(?!socket)/, { status: 502, times: 1 + Math.floor(r() * 2) });
    },
    async dropped(p) {
      await p.isUp;
      p.isUp = p.server.restart(Math.floor(r() * 2500));
    },
    async looks(p) {
      const screens: Screen[] = ['Posted', 'Helping', 'Wallet', 'Wallet', 'page', 'page', 'page'];
      const screen = pick(screens);
      // Opening it is another matter; here it is open already
      p.server.calm();
      await look(p, screen === 'page' && !isTheirs(p) ? 'Helping' : screen);
    },
  };

  await post();
  await look(ann, 'page');
  await look(ben, 'Helping');
  for (let i = 0; i < STEPS; i++) {
    if (r() < 0.5) {
      const [p, what] = [pick(people), pick(Object.keys(trouble))];
      log.push(`${i}. ${p.name}: ${what}`);
      await trouble[what](p);
    } else {
      log.push(`${i}.`);
      if (r() < 0.3) await fromOutside();
      else await happens();
    }
    if (r() < 0.3) await check();
  }
  await check();
}

test.each(SEEDS)('two screens left open, days %d', async (seed) => {
  const log: string[] = [];
  try {
    await days(seed, log);
  } catch (error: any) {
    // Not the error itself: one of a request can't be passed on to Jest
    throw new Error(`seed ${seed}\n${log.join('\n')}\n${error.stack ?? error.message}`);
  }
});
