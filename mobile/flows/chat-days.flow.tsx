/**
 * Random days in one chat, tapped on two phones: writing on, sending, going in and out,
 * no signal, answers and questions that get lost, apps closed, somebody blocked and let back in.
 * Every word is different, so it can be followed: once the signal is good again it is either
 * in the chat, once, or back in the field of who wrote it. SEEDS=7 STEPS=40 replays one.
 */
import { database, Network, phoneFor, type Phone } from './support';
import { newcomer, openMyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const SEEDS: number[] = String(process.env.SEEDS || '2,9').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 16);
/** Longer than a message waits for a connection and then for its answer, and a few tries to come back. */
const PATIENCE_MS = 45_000;
const FIELD = 'Type a message';

// Waiting for lost answers takes most of it
jest.setTimeout(240_000);

interface Seat {
  phone: Phone;
  net: Network;
  other: string;
  inChat: boolean;
  isOpen: boolean;
  /** Its live connection is gone without the phone knowing. In real life a notification would tell of news. */
  isDeaf: boolean;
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

const wordsIn = (text: string) => text.match(/\bw\d+\b/g) ?? [];
const nets: Network[] = [];
afterEach(() => nets.splice(0).forEach((net) => net.stop()));

async function days(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T,>(of: readonly T[]) => of[Math.floor(r() * of.length)];
  const home = somewhere();
  const seats: Seat[] = [];
  for (const [name, other] of [['Ann', 'Ben'], ['Ben', 'Ann']]) {
    const net = await Network.start();
    nets.push(net);
    const phone = await newcomer(phoneFor(name, net), home);
    seats.push({ phone, net, other, inChat: false, isOpen: true, isDeaf: false });
  }
  const [ann, ben] = seats;
  await setUpPayouts(ben.phone);
  const title = 'Carry a desk';
  const orderId = await paidGig(ann.phone, title);
  await ben.phone.call('post', `/orders/${orderId}/accept`);
  const [{ a, b }] = database('SELECT "requesterId" AS a, "helperId" AS b FROM orders WHERE id = $1', [orderId]) as any[];

  const isGood = ({ net }: Seat) => net.isOnline && !net.swallows && !net.loss;
  let words = 0;
  const writer = new Map<string, Phone>();
  /** Sent once already, and then again among other words: then only they know whether that is twice. */
  const sentIn = new Map<string, string>();
  const reworded = new Set<string>();

  /** What is in the field, or null without one: still opening, or nobody can write. */
  const field = ({ phone }: Seat) =>
    phone.elements().some(({ props }) => props.accessibilityLabel === FIELD && props.onChangeText) ? phone.typedIn(FIELD) : null;
  const calm = async ({ phone }: Seat) => {
    while (phone.device.dialogs.length) {
      const { title: says } = phone.device.dialogs[phone.device.dialogs.length - 1];
      log.push(`   ${phone.owner} reads "${says}"`);
      await phone.answer(says);
    }
  };
  const enter = async (s: Seat) => {
    if (!s.isOpen) {
      await s.phone.openApp();
      s.isOpen = true;
    }
    await calm(s);
    if (s.inChat) return;
    await s.phone.goHome();
    const steps = [
      () => s.phone.tap('My gigs'),
      async () => {
        // The first question can go to a connection that is gone, which takes its time to be given up
        for (const end = Date.now() + PATIENCE_MS; !s.phone.reads(title) && Date.now() < end; ) await s.phone.rest();
        await openMyGig(s.phone, title, s === ann ? 'Posted' : 'Helping');
      },
      () => s.phone.tap(`Chat with ${s.other}`),
    ];
    for (const step of steps) {
      await step().catch(async (error) => {
        // Word of a message that wasn't sent can come up at any moment
        if (!s.phone.device.dialogs.length) throw error;
        await calm(s);
        await step();
      });
    }
    s.inChat = true;
    // It stays empty until the phone has laid it out; to who is blocked it has no field
    for (let i = 0; i < 40 && field(s) === null; i++) await s.phone.rest();
  };
  const moves: Record<string, (s: Seat) => Promise<unknown>> = {
    async write(s) {
      if (!s.inChat || field(s) === null) return;
      const word = `w${++words}`;
      writer.set(word, s.phone);
      const before = field(s)!;
      wordsIn(before).forEach((each) => sentIn.has(each) && reworded.add(each));
      log.push(`   ${word}${before ? ` after "${before}"` : ''}`);
      await s.phone.type(FIELD, before ? `${before} ${word}` : word);
    },
    async send(s) {
      const text = s.inChat ? field(s) : null;
      if (!text?.trim()) return moves.write(s);
      for (const word of wordsIn(text)) {
        if (sentIn.has(word) && sentIn.get(word) !== text) reworded.add(word);
        sentIn.set(word, text);
      }
      log.push(`   "${text}"`);
      await s.phone.tap('send');
    },
    async door(s) {
      if (!s.inChat) {
        if (isGood(s)) await enter(s);
        return;
      }
      log.push('   leaves the chat');
      await s.phone.goBack();
      s.inChat = false;
    },
    async signal(s) {
      log.push(`   ${s.net.isOnline ? 'gone' : 'back'}`);
      if (s.net.isOnline) s.net.cut();
      else s.net.restore();
    },
    async swallow(s) {
      s.net.swallows = s.net.swallows ? null : pick(['up', 'down'] as const);
      // What was swallowed never comes, and a real network would not go on after that as if nothing were missing
      if (s.net.swallows) s.isDeaf = true;
      log.push(`   ${s.net.swallows ?? 'nothing'}`);
    },
    /** The message gets there but its answer doesn't, until the app gives up; half of the time they send it again. */
    async insist(s) {
      if (!s.inChat || field(s) === null || !isGood(s)) return;
      if (!field(s)) await moves.write(s);
      s.net.swallows = 'down';
      s.isDeaf = true;
      await moves.send(s);
      await s.phone.until(() => s.phone.device.dialogs.length > 0, 'for word of the message').catch(() => undefined);
      await s.phone.until(() => s.phone.device.dialogs.length > 0, 'for word of the message').catch(() => undefined);
      await calm(s);
      s.net.swallows = null;
      if (r() < 0.5 && field(s)) await moves.send(s);
    },
    async forget(s) {
      s.net.forget();
      s.isDeaf = true;
    },
    async kill(s) {
      await s.phone.closeApp();
      Object.assign(s, { isOpen: false, inChat: false, isDeaf: false });
    },
    async pocket(s) {
      await s.phone.leaveAndReturn();
    },
    async block(s) {
      const [me, them] = s === ann ? [a, b] : [b, a];
      const [there] = database('SELECT 1 FROM user_blocks WHERE "blockerId" = $1 AND "blockedId" = $2', [me, them]) as any[];
      if (!isGood(s)) return;
      log.push(`   ${there ? 'lets them back in' : 'blocks them'}`);
      await s.phone.call(there ? ('delete' as any) : 'post', `/users/${them}/block`).catch((error) => log.push(`   ${error.message}`));
    },
  };

  const inTheChat = () =>
    database('SELECT message, "senderId" AS by FROM chat_messages WHERE "orderId" = $1 ORDER BY "createdAt"', [orderId]) as Array<{ message: string; by: string }>;
  const whatIsWrong = () => {
    const chat = inTheChat();
    const said = chat.flatMap(({ message }) => wordsIn(message));
    for (const [word, phone] of writer) {
      const times = said.filter((each) => each === word).length;
      const inField = wordsIn(field(seats.find((s) => s.phone === phone)!) ?? '').filter((each) => each === word).length;
      if (times + inField === 0) return `${phone.owner}'s ${word} is nowhere`;
      if (times + inField > 1 && !reworded.has(word)) return `${phone.owner}'s ${word} is ${times} times in the chat and ${inField} in the field`;
    }
    for (const s of seats) {
      const shown = s.phone.lines();
      if (shown.includes('Sending…')) return `${s.phone.owner} still sees Sending…`;
      const lines = shown.filter((line) => chat.some(({ message }) => message === line)).reverse();
      const all = chat.map(({ message }) => message);
      if (JSON.stringify(lines) !== JSON.stringify(all)) return `${s.phone.owner} sees ${JSON.stringify(lines)}, not ${JSON.stringify(all)}: ${JSON.stringify(shown)}`;
    }
  };
  const check = async () => {
    for (const s of seats) {
      s.net.restore();
      s.net.swallows = null;
    }
    log.push('   all is well again');
    for (const s of seats) {
      await enter(s);
    }
    const end = Date.now() + PATIENCE_MS;
    for (let look = Date.now(); whatIsWrong() && Date.now() < end; ) {
      for (const s of seats) {
        if (s.isDeaf && Date.now() > look) await s.phone.leaveAndReturn();
        if (s === ben && Date.now() > look) look = Date.now() + 16_000;
        await s.phone.rest();
        await calm(s);
      }
    }
    const wrong = whatIsWrong();
    if (wrong) throw new Error(wrong);
  };

  const names = [...Object.keys(moves), 'write', 'send', 'send', 'send', 'write', 'door', 'signal'];
  for (const s of seats) await enter(s);
  for (let i = 0; i < STEPS; i++) {
    const s = pick(seats);
    if (!s.isOpen) {
      await s.phone.openApp();
      s.isOpen = true;
    }
    await calm(s);
    const what = pick(names);
    log.push(`${i}. ${s.phone.owner}: ${what}`);
    await moves[what](s);
    if (r() < 0.2) await check();
  }
  await check();
}

test.each(SEEDS)('one chat, days %d', async (seed) => {
  const log: string[] = [];
  try {
    await days(seed, log);
  } catch (error: any) {
    // Not the error itself: one of a request can't be passed on to Jest
    throw new Error(`seed ${seed}\n${log.join('\n')}\n${error.stack ?? error.message}`);
  }
});
