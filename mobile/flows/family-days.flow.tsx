/**
 * Random days of two people with one phone between them: messages and gigs half written or just
 * sent, logging out at once, logins that end by themselves, no signal, the app killed anywhere.
 * Every word is written once, so it can be followed. Whose login ended by itself finds their words
 * again if they are the next to log in. Otherwise the words are gone, from the phone's storage too,
 * and nobody ever sees a word of the other. SEEDS=7 STEPS=40 replays one.
 */
import { database, phoneFor, type Phone } from './support';
import { Faulty } from './support/faults';
import { emailFor, logIn, newcomer, openMyGig, signUp, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const SEEDS: number[] = String(process.env.SEEDS || '1,2').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 20);
const MESSAGE = 'Type a message';
const TITLE = 'What do you need done?';
const PATIENCE_MS = 25_000;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

jest.setTimeout(300_000);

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

interface Member { name: string; email: string; id: string; chatOf: string }
interface Word {
  by: Member;
  place: 'chat' | 'form';
  /** The texts it was sent in. In two different ones it may be there twice. */
  sentIn: Set<string>;
  /** Nobody may find it any more, except where it was sent to. */
  isGone: boolean;
}

const wordsIn = (text: string | null | undefined) => text?.match(/\bw\d+\b/g) ?? [];
const connections: Faulty[] = [];
afterEach(() => connections.splice(0).forEach((each) => each.stop()));

async function days(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T,>(of: readonly T[]) => of[Math.floor(r() * of.length)];
  const home = somewhere();
  const line = await Faulty.start();
  connections.push(line);
  const cat = await newcomer(phoneFor('Cat'), home);
  await setUpPayouts(cat);

  let phone: Phone = phoneFor('Ann', line);
  const family: Member[] = [];
  for (const name of ['Ann', 'Ben']) {
    const email = emailFor(name);
    if (!family.length) await newcomer(phone, home, email);
    else await signUp(phone, email);
    await phone.sees('Gigs near you');
    const chatOf = await paidGig(phone, `${name} needs a hand`);
    await cat.call('post', `/orders/${chatOf}/accept`);
    family.push({ name, email, chatOf, id: (await phone.call('get', '/users/me')).user.id });
    if (name === 'Ann') await logOut();
  }
  await cat.closeApp();

  let who: Member | null = family[1];
  let isOnline = true;
  const words = new Map<string, Word>();

  const field = (label: string): string | null => {
    const input = phone.elements().find(({ props }) => props.accessibilityLabel === label && props.onChangeText !== undefined);
    return input ? input.props.value ?? '' : null;
  };
  const isOut = () => phone.reads('New to PinGig?');
  const nap = async (times: number) => {
    for (let i = 0; i < times; i++) await phone.rest();
  };
  /** Nothing on screen, in a field or in a pop-up is of the other. */
  const look = () => {
    const typed = phone.elements().map(({ props }) => (typeof props.value === 'string' ? props.value : ''));
    const told = phone.device.dialogs.map(({ title, message }) => `${title} ${message ?? ''}`);
    const ofTheOther = (text: string) => wordsIn(text).filter((word) => words.get(word)!.by !== who);
    const wrong = [
      ...ofTheOther([...typed, ...told].join('\n')),
      // A gig is there for everyone once it is posted
      ...ofTheOther(phone.lines().join('\n')).filter((word) => words.get(word)!.place === 'chat' || !words.get(word)!.sentIn.size),
    ];
    if (wrong.length) throw new Error(`${who?.name ?? 'Nobody'} is logged in, and on screen is the other's ${wrong.join(', ')}: ${JSON.stringify([...typed, ...told].filter((text) => ofTheOther(text).length))}`);
  };
  const calm = async () => {
    look();
    while (phone.device.dialogs.length) {
      const { title, message, buttons } = phone.device.dialogs[phone.device.dialogs.length - 1];
      log.push(`   reads "${title}": ${message}`);
      await phone.answer(title, buttons[0]?.text ?? 'OK');
    }
  };
  /** Word of something from before can come up at any moment. */
  const calmly = async (step: () => Promise<unknown>) => {
    await calm();
    await step().catch(async (error) => {
      if (!phone.device.dialogs.length) throw error;
      await calm();
      await step();
    });
  };
  async function logOut() {
    await phone.tap('Profile');
    await phone.tap('Log out');
    await phone.answer('Log out?', 'Log out');
    await phone.sees('New to PinGig?');
  }
  /** To the log out question. On an iPhone, word of the gig posted just before can come up over it. */
  const sayYes = async () => {
    for (;;) {
      await phone.until(() => phone.device.dialogs.length > 0, 'for the question');
      const { title, message, buttons } = phone.device.dialogs[phone.device.dialogs.length - 1];
      if (title === 'Log out?') return phone.answer(title, 'Log out');
      log.push(`   reads over the question "${title}": ${message}`);
      await phone.answer(title, buttons[0]?.text ?? 'OK');
    }
  };
  const signal = (on: boolean) => {
    if (on === isOnline) return;
    if (on) line.restore();
    else line.cut();
    isOnline = on;
  };
  const leave = async () => {
    await calm();
    // A slow answer may close it by itself, with word of that
    await calmly(async () => field(TITLE) !== null && phone.tap('Close'));
    await calmly(() => phone.goHome());
  };
  const openChat = async () => {
    await calm();
    if (field(MESSAGE) !== null) return true;
    if (!isOnline) return false;
    await leave();
    await calmly(() => openMyGig(phone, `${who!.name} needs a hand`));
    await calmly(() => phone.tap('Chat with Cat'));
    await phone.until(() => field(MESSAGE) !== null, 'for the field');
    await nap(8);
    await calm();
    return true;
  };
  const openForm = async () => {
    await calm();
    if (field(TITLE) !== null) return true;
    await leave();
    if (!phone.buttons().includes('Post a gig')) return false;
    await calmly(() => phone.tap('Post a gig'));
    await phone.until(() => field(TITLE) !== null, 'for the form');
    await nap(8);
    await calm();
    return true;
  };
  const write = async (label: string, place: Word['place']) => {
    const word = `w${words.size + 1}`;
    words.set(word, { by: who!, place, sentIn: new Set(), isGone: false });
    const before = field(label);
    log.push(`   ${word} in the ${place}${before ? ` after "${before}"` : ''}`);
    await calmly(() => phone.type(label, before ? `${before} ${word}` : word));
  };
  const isSent = (text: string) => wordsIn(text).forEach((word) => words.get(word)!.sentIn.add(text));
  const nextPerson = async () => {
    signal(true);
    const next = pick(family);
    log.push(`   ${next.name} logs in`);
    await calm();
    await calmly(() => logIn(phone, next.email));
    await phone.until(() => phone.reads('Gigs near you'), 'for the first page');
    for (const word of words.values()) if (word.by !== next) word.isGone = true;
    who = next;
    look();
  };
  /** Neither the words of who logged out nor those of who was here before stay on the phone. */
  const storageIsClean = async () => {
    const left = async () => {
      for (const key of await phone.device.storage.getAllKeys()) {
        for (const word of wordsIn(await phone.device.storage.getItem(key))) if (words.get(word)!.isGone) return `${word} is still in ${key}`;
      }
    };
    for (const end = Date.now() + 5_000; (await left()) && Date.now() < end; ) await phone.rest();
    const still = await left();
    if (still) throw new Error(`The phone kept it: ${still}`);
  };

  const moves: Record<string, () => Promise<unknown>> = {
    async note() {
      if (await openChat()) await write(MESSAGE, 'chat');
    },
    async send() {
      if (!(await openChat())) return;
      if (!field(MESSAGE)) await write(MESSAGE, 'chat');
      const text = field(MESSAGE)!;
      const trouble = r();
      if (isOnline && trouble < 0.3) line.deafen();
      log.push(`   "${text}"${isOnline ? (trouble < 0.3 ? ', answers get lost' : '') : ', offline'}`);
      isSent(text);
      await calmly(() => phone.tap('send'));
      await nap(Math.floor(r() * 6));
    },
    async plan() {
      if (await openForm()) await write(TITLE, 'form');
    },
    async post() {
      if (!(await openForm())) return;
      if (!field(TITLE)) await write(TITLE, 'form');
      await calmly(() => phone.type('Reward in dollars', '20'));
      phone.device.card = pick(['pay', 'pay', 'cancel']);
      if (isOnline && r() < 0.5) line.next = pick(['lost', 'slow', '502 late', '502']);
      const text = field(TITLE)!;
      log.push(`   "${text}", card: ${phone.device.card}, next answer: ${line.next ?? 'fine'}${isOnline ? '' : ', offline'}`);
      isSent(text);
      await calmly(() => phone.tap('Continue to payment')).catch((error) => {
        // The one from before was still on its way, and its form has closed by now
        if (field(TITLE) !== null) throw error;
      });
      await nap(Math.floor(r() * 25));
      line.next = null;
    },
    async logOut() {
      await leave();
      await calmly(() => phone.tap('Profile'));
      await calmly(() => phone.tap('Log out'));
      await sayYes();
      await phone.sees('New to PinGig?');
      for (const word of words.values()) word.isGone = true;
      who = null;
      await storageIsClean();
      if (r() < 0.3) await moves.kill();
      await nextPerson();
    },
    /** As when the password was changed on another phone. */
    async expire() {
      signal(true);
      database(`UPDATE users SET "sessionsValidFrom" = now() + interval '1 second' WHERE id = $1`, [who!.id]);
      await wait(2_100);
      if (r() < 0.5) await phone.leaveAndReturn();
      await nap(10);
      if (!isOut()) {
        await leave().catch((error) => {
          if (!isOut()) throw error;
        });
        if (!isOut()) await phone.tap('My gigs').catch(() => undefined);
      }
      await phone.until(isOut, 'for the login page');
      await nap(5);
      await calm();
      if (r() < 0.4) await moves.kill();
      await nextPerson();
    },
    async kill() {
      log.push('   killed');
      await phone.closeApp();
      const next = phoneFor('Ann', line);
      next.device.location = phone.device.location;
      for (const [key, value] of phone.device.keychain) next.device.keychain.set(key, value);
      for (const key of await phone.device.storage.getAllKeys()) {
        await next.device.storage.setItem(key, await phone.device.storage.getItem(key));
      }
      phone = next;
      await phone.openApp();
      look();
    },
    async pocket() {
      await phone.leaveAndReturn();
    },
    async signal() {
      signal(!isOnline);
      log.push(`   ${isOnline ? 'back' : 'gone'}`);
    },
    async door() {
      await leave();
    },
  };

  const check = async () => {
    signal(true);
    await calm();
    const inField = new Map<Word['place'], string[]>();
    const wrong = () => {
      const chats = new Map(family.map((member) => [member, database('SELECT message FROM chat_messages WHERE "orderId" = $1', [member.chatOf]).flatMap(({ message }) => wordsIn(message))]));
      const gigs = new Map(family.map((member) => [member, database('SELECT title FROM orders WHERE "requesterId" = $1', [member.id]).flatMap(({ title }) => wordsIn(title))]));
      for (const [name, { by, place, sentIn, isGone }] of words) {
        const there = place === 'chat' ? chats : gigs;
        const count = (all: string[]) => all.filter((each) => each === name).length;
        const other = family.find((member) => member !== by)!;
        if (count(there.get(other)!)) return `${by.name}'s ${name} was sent as ${other.name}`;
        const sent = count(there.get(by)!);
        if (sent && !sentIn.size) return `${name} was never sent, and is there`;
        if (sent > sentIn.size) return `${name} is there ${sent} times`;
        const typed = by === who ? count(inField.get(place)!) : 0;
        if (isGone && typed) return `${name} is back in the ${place} of ${by.name}, who left it behind`;
        if (!isGone && !sent && !typed) return `${by.name}'s ${name} is nowhere`;
        // Sent once more, the form keeps the gig's id
        if (place === 'chat' && sent && typed && sentIn.size < 2) return `${name} is in the chat and in the field`;
      }
    };
    for (const end = Date.now() + PATIENCE_MS; ; ) {
      await openChat();
      await nap(4);
      await calm();
      inField.set('chat', wordsIn(field(MESSAGE)));
      await openForm();
      await nap(4);
      inField.set('form', wordsIn(field(TITLE)));
      await leave();
      const problem = wrong();
      if (!problem) break;
      if (Date.now() > end) throw new Error(problem);
    }
    await storageIsClean();
    log.push('   all is well');
  };

  const names = [...Object.keys(moves), 'note', 'send', 'send', 'post', 'expire', 'logOut'];
  for (let i = 0; i < STEPS; i++) {
    await calm();
    const what = pick(names);
    log.push(`${i}. ${who!.name}: ${what}`);
    await moves[what]();
    look();
    if (r() < 0.25) await check();
  }
  await check();
}

test.each(SEEDS)('two people with one phone, days %d', async (seed) => {
  const log: string[] = [];
  try {
    await days(seed, log);
  } catch (error: any) {
    // Not the error itself: one of a request can't be passed on to Jest
    throw new Error(`seed ${seed}\n${log.join('\n')}\n${error.stack ?? error.message}`);
  }
});
