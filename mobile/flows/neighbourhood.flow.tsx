/**
 * Five neighbours on four phones (two of them share one and swap logins) do
 * whatever comes to mind: post, find, take, chat, finish, argue, block, look at
 * their money. Signals drop, apps are left in the background or killed, answers
 * are slow or lost. Screens stay where they were left while the others act, so
 * people tap buttons that the world has moved past. A small model says what must
 * be true after every step, and every few steps each person walks through
 * everything they have.
 *
 *   SEEDS=1,2,3 STEPS=200   other neighbourhoods
 *   CHECK_EVERY=10          how often everyone looks at everything
 *   SHRINK=1                cut a failing run down to the steps that matter
 *   REPLAY=file.json        do exactly the steps in that file
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ReactTestInstance } from 'react-test-renderer';
import { database, phoneFor, stripeEvent, type Phone } from './support';
import { Faulty } from './support/faults';
import { checkBooks } from './support/model/books';
import { JARGON } from './support/model/days';
import {
  NOTICES,
  buttonsFor,
  keyOf,
  noticesFor,
  openTo,
  pill,
  price,
  toRefund,
  walletOf,
  type Gig as ModelGig,
  type Name,
  type World as ModelWorld,
} from './support/model/world';
import { PASSWORD, emailFor, fillInGig, logIn, logOut, somewhere } from './support/people';
import { PIN } from './support/pin';

const SEEDS = String(process.env.SEEDS || '5,21').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 8);
const CHECK_EVERY = Number(process.env.CHECK_EVERY || 15);

// ── The model ──────────────────────────────────────────────────────────

const PEOPLE = ['Ann', 'Bo', 'Cy', 'Di', 'Eve'] as const;
type Who = (typeof PEOPLE)[number];
/** Ann and Bo share the first phone. */
const PHONE_OF: Record<Who, number> = { Ann: 0, Bo: 0, Cy: 1, Di: 2, Eve: 3 };
const ANDROID = [false, true, false, false];

interface Gig {
  title: string;
  details: string;
  by: Who;
  reward: number;
  status: ModelGig['status'];
  money: ModelGig['money'];
  helper: Who | null;
  /** Who dropped out of it, and can still be blocked from it. */
  past: Who[];
  done: boolean;
  disputed: boolean;
  asked: boolean;
  declined: boolean;
  onHold: boolean;
  takenBack: boolean;
  chat: Array<{ from: Who; text: string; mine: boolean }>;
}
interface World {
  names: Record<string, never>;
  gigs: Gig[];
  blocks: string[];
}

// The rules of a screen are those of model-days, which only knows three names
const asGig = (g: Gig) => g as unknown as ModelGig;
const asWorld = (w: World) => w as unknown as ModelWorld;
const asName = (who: Who) => who as unknown as Name;

const gigNo = (w: World, n: number) => w.gigs.find((g) => g.title.startsWith(`Nbhd ${n} `));
const numberOf = (g: Gig) => Number(g.title.split(' ')[1]);
const buttonsOn = (w: World, g: Gig, who: Who) => buttonsFor(asWorld(w), asGig(g), asName(who));
const openFor = (w: World, who: Who) => openTo(asWorld(w), asName(who)) as unknown as Gig[];
const involved = (g: Gig, who: Who) => g.by === who || g.helper === who;
const blockedPair = (w: World, a: Who, b: Who) => w.blocks.includes(`${a}>${b}`) || w.blocks.includes(`${b}>${a}`);
/** Whether the server would still show this person the gig. */
const canSee = (w: World, g: Gig, who: Who) => involved(g, who) || openFor(w, who).includes(g);
/** What the requester reads is everything; a helper only what was said since they took it. */
const readable = (g: Gig, who: Who) => g.chat.filter((m) => g.by === who || m.mine).map((m) => m.text);
/** All that a gig page says, to tell whether one that is open has fallen behind. */
const pageOf = (w: World, g: Gig, who: Who) =>
  JSON.stringify([
    g.title,
    g.details,
    g.reward,
    pill(asGig(g)),
    g.helper,
    buttonsOn(w, g, who),
    noticesFor(asGig(g), asName(who)),
    canSee(w, g, who),
  ]);

type Press = 'accept' | 'done' | 'confirm' | 'dispute' | 'cancel' | 'agree' | 'decline' | 'pay';

const PRESS: Record<Press, { button: RegExp | string; dialog?: RegExp; answer?: RegExp; failed: string }> = {
  accept: { button: /^Accept for \$/, dialog: /^Accept this gig\?$/, answer: /^Accept$/, failed: 'Could not accept this gig' },
  done: { button: 'Mark as done', dialog: /^Work finished\?$/, answer: /^Mark as done$/, failed: 'Could not mark this gig as done' },
  confirm: { button: "Confirm it's done", dialog: /^Is the work done\?$/, answer: /^Complete$/, failed: 'Could not complete this gig' },
  dispute: { button: 'Report a problem', dialog: /^Report a problem\?$/, answer: /^Report problem$/, failed: 'Could not report the problem' },
  cancel: { button: 'Cancel gig', dialog: /^(Cancel this gig|Drop out of this gig)\?$/, answer: /^(Cancel gig|Drop out)$/, failed: 'Could not cancel this gig' },
  agree: { button: 'Agree to cancel', dialog: /^Agree to cancel\?$/, answer: /^Agree$/, failed: 'Could not cancel this gig' },
  decline: { button: 'Decline', dialog: /^Decline cancellation\?$/, answer: /^Decline$/, failed: 'Could not decline' },
  pay: { button: /^Pay \$/, failed: 'Payment failed' },
};
const pressFor = (label: string) =>
  (Object.keys(PRESS) as Press[]).find((p) => {
    const { button } = PRESS[p];
    return typeof button === 'string' ? button === label : button.test(label);
  });

/** What the server makes of a button: null if it refuses, else who is told. */
function serverDoes(w: World, who: Who, g: Gig, press: Press, shown?: Gig): Who[] | null {
  const running = g.status === 'ACCEPTED';
  const tell = (...to: Array<Who | null>) => to.filter((x): x is Who => !!x && x !== who);
  const forget = () => g.chat.forEach((m) => (m.mine = false));
  const refund = () => toRefund(asGig(g));
  switch (press) {
    case 'accept':
      if (running && g.helper === who) return [];
      if (g.status !== 'PENDING' || g.money !== 'PAID' || g.by === who || blockedPair(w, who, g.by)) return null;
      if (w.gigs.filter((x) => x.helper === who && x.status === 'ACCEPTED' && !x.done && !x.declined).length >= 5) return null;
      // They say yes to what was on their screen
      if (shown && (shown.title !== g.title || shown.details !== g.details)) return null;
      Object.assign(g, { status: 'ACCEPTED', helper: who, done: false, disputed: false, asked: false, declined: false });
      forget();
      return tell(g.by);
    case 'done':
      if (g.helper !== who || !running || g.declined || g.asked || g.done) return null;
      g.done = true;
      return tell(g.by);
    case 'confirm': {
      if (g.by !== who || !running) return null;
      g.status = 'COMPLETED';
      g.money = 'PAID_OUT';
      return tell(g.helper);
    }
    case 'dispute':
      if (g.by !== who || !running || !g.done || g.disputed) return null;
      g.disputed = true;
      return tell(g.helper);
    case 'cancel': {
      if (!involved(g, who) || g.status === 'COMPLETED' || g.status === 'CANCELLED') return null;
      const mine = g.by === who;
      if (mine && running) {
        if (g.done || g.declined || g.asked) return null;
        g.asked = true;
        return tell(g.helper);
      }
      if (mine || g.asked || g.disputed) {
        refund();
        return tell(mine ? g.helper : g.by);
      }
      if (!running) return null;
      const past = [...new Set([...g.past, who])].sort();
      Object.assign(g, { status: 'PENDING', helper: null, past, asked: false, declined: false, done: false });
      forget();
      return tell(g.by);
    }
    case 'agree':
    case 'decline':
      if (g.helper !== who || !running || !g.asked || g.declined) return null;
      if (press === 'agree') refund();
      else g.declined = true;
      return tell(g.by);
    case 'pay':
      return g.by === who && g.status === 'PENDING' && g.money === 'REQUIRES_PAYMENT' ? [] : null;
  }
}

// ── The steps ──────────────────────────────────────────────────────────

/** For the request a step sends. */
type Trouble = 'lost' | '502' | '502 late' | 'cut' | 'killed' | 'killed early' | 'slow';
const TROUBLES: Trouble[] = ['lost', '502', '502 late', 'cut', 'killed', 'killed early', 'slow'];
/** The server did it all the same. */
const reaches = (t?: Trouble) => !t || t === 'lost' || t === '502 late' || t === 'killed' || t === 'slow';
/** The app never hears of it, and says it failed. */
const fails = (t?: Trouble) => t === 'lost' || t === '502' || t === '502 late' || t === 'cut';
const killed = (t?: Trouble) => t === 'killed' || t === 'killed early';

type Card = 'pay' | 'cancel' | 'decline';
type Tab = 'Nearby' | 'Map' | 'My gigs' | 'Wallet' | 'Profile';

type Step =
  | { do: 'post'; who: Who; n: number; reward: number; card: Card; trouble?: Trouble; again?: boolean; twice?: boolean }
  | { do: 'edit'; who: Who; n: number; field: 'title' | 'details' | 'banned'; k: number; trouble?: Trouble; twice?: boolean }
  | { do: 'open'; who: Who; n: number; via: 'list' | 'map' | 'mine' }
  | { do: 'press'; who: Who; n: number; press: Press; card?: Card; trouble?: Trouble; leave?: boolean }
  | { do: 'write'; who: Who; n: number; k: number; odd: number; line?: 'blink' | 'down'; twice?: boolean }
  | { do: 'draft'; who: Who; n: number; k: number }
  | { do: 'block' | 'report'; who: Who; n: number; reason?: number; trouble?: Trouble }
  | { do: 'unblock'; who: Who; other: Who; trouble?: Trouble }
  | { do: 'look'; who: Who; tab: Tab; pull: boolean }
  | { do: 'back'; who: Who }
  | { do: 'relogin'; who: Who }
  | { do: 'hand'; who: Who }
  | { do: 'leave'; who: Who }
  | { do: 'stranded'; who: Who; tab: Tab }
  | { do: 'offline' | 'sleep' | 'return' | 'kill'; phone: number };

const ODD = ['', '', ' 👩‍👩‍👧 👍🏽', ' 明天下午三点可以吗', '\nsecond line', ' <b>&amp;</b> %s ${x}', ' مرحبا'];
const REASONS = ['Inappropriate content', 'Harassment', 'Scam or fraud', 'Safety concern', 'Spam', 'Other'];
const REWARDS = [10, 20, 33.33, 200, 15.5];

// ── The phones ─────────────────────────────────────────────────────────

type Page = { kind: 'home' } | { kind: 'gig'; n: number } | { kind: 'chat'; n: number; notes: string[] };

interface Device {
  phone: Phone;
  link: Faulty;
  holder: Who;
  away: null | 'offline' | 'asleep';
  page: Page;
  /** The open page has heard of everything that changed on it. */
  fresh: boolean;
  /** The gig as the open page last read it. */
  shown?: Gig;
  drafts: Map<number, string>;
}

interface Account {
  email: string;
  id: string;
  token: string;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
const textsIn = (node: ReactTestInstance) => {
  const read = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(read).join(''));
  return node.findAll((n) => (n.type as string) === 'Text').map(read);
};
const sortWorld = (w: World) => {
  w.gigs.sort((a, b) => numberOf(a) - numberOf(b));
  w.blocks.sort();
  return w;
};

/** What the app printed to the console since it was last read. */
const printed: string[] = [];
/** Trouble of the connection, which the app may well note in its console. */
const CONNECTION =
  /websocket error|timeout|Network Error|socket hang up|ECONNRESET|Failed to update location|status code 502|Not an answer|socket|xhr poll|Failed to catch up|Failed to (initialize chat|load|fetch)|Post order error|Failed to send/i;
/** Said when a gig or a chat is no longer for this person. */
const REFUSAL = /Failed to (join chat|catch up)|status code (400|403|404)|Post order error|Failed to initialize chat/i;

async function api(token: string | null, url: string, body?: object, method = body ? 'POST' : 'GET') {
  const response = await fetch(`${process.env.FLOW_URL}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body && JSON.stringify(body),
  });
  return { status: response.status, data: (await response.json()) as any };
}

class Neighbourhood {
  world: World = { names: {}, gigs: [], blocks: [] };
  readonly devices: Device[] = [];
  readonly accounts = {} as Record<Who, Account>;
  readonly log: string[] = [];
  private readonly charges = new Map<string, number>();
  private readonly orderIds = new Map<number, string>();
  /** How much trouble is around, to tell what the console may hold. */
  private shaky = 0;
  private refused = false;
  readonly tag = Math.random().toString(36).slice(2, 7);
  private readonly spot = somewhere();

  // ── Setting out ──

  async begin() {
    // The judge would settle disputes after seconds; here a day has not gone by
    database(`CREATE OR REPLACE FUNCTION neighbourhood_judge_waits() RETURNS trigger AS $$
      BEGIN
        IF OLD."disputedAt" IS NULL THEN NEW."disputedAt" := NEW."disputedAt" + interval '24 hours'; END IF;
        IF OLD."cancelDeclinedAt" IS NULL THEN NEW."cancelDeclinedAt" := NEW."cancelDeclinedAt" + interval '24 hours'; END IF;
        -- They cancel more in these few minutes than the server allows in a day
        NEW."paidCancelAt" := NULL;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    database(`CREATE OR REPLACE TRIGGER neighbourhood_judge_waits BEFORE UPDATE ON orders
      FOR EACH ROW WHEN (NEW.title LIKE 'Nbhd %') EXECUTE FUNCTION neighbourhood_judge_waits()`);
    for (const who of PEOPLE) {
      const email = emailFor(who);
      const { data } = await api(null, '/auth/register', { name: who, email, password: PASSWORD });
      this.accounts[who] = { email, id: data.user.id, token: data.token };
    }
    for (const [i, holder] of (['Ann', 'Cy', 'Di', 'Eve'] as const).entries()) {
      const link = await Faulty.start();
      const phone = phoneFor(holder, link, ANDROID[i] ? 'android' : 'ios');
      phone.device.location = { ...this.spot };
      const pay = phone.device.onPaid;
      phone.device.onPaid = (secret) => {
        const payment = secret.replace('_secret_fake', '');
        this.charges.set(payment, (this.charges.get(payment) ?? 0) + 1);
        pay(secret);
      };
      this.devices.push({ phone, link, holder, away: null, page: { kind: 'home' }, fresh: true, drafts: new Map() });
    }
    await Promise.all(
      this.devices.map(async ({ phone, holder }) => {
        await phone.openApp();
        await logIn(phone, this.accounts[holder].email);
        await phone.sees('Gigs near you');
      }),
    );
    for (const d of this.devices) await this.started(d);
    printed.length = 0;
  }

  async end() {
    for (const d of this.devices) {
      await d.phone.closeApp();
      d.link.stop();
    }
  }

  // ── Getting about ──

  private async until(done: () => boolean, what: () => string) {
    const deadline = Date.now() + 30_000;
    while (!done()) {
      if (Date.now() > deadline) throw new Error(what());
      await sleep(30);
    }
  }

  private async quiet(d: Device, ms = 250) {
    await this.until(
      () => d.link.quietFor(ms),
      () => `${d.holder}'s app never stops asking the server`,
    );
    await d.phone.rest();
  }

  /** The app has found the server and the phone itself, so a gig can be posted. */
  private async started(d: Device) {
    const ready = () => d.phone.buttons().includes('Post a gig');
    for (let i = 0; i < 300 && !ready(); i++) await d.phone.rest();
    if (!ready()) throw new Error(`${d.holder}'s app never finishes starting:\n  ${d.phone.lines().join('\n  ')}`);
  }

  /** The chat shares the app's connection, or has one of its own after a new login. */
  private async connected(d: Device) {
    await this.until(
      () => d.link.listening,
      () => `${d.holder}'s live connection does not come back. The app said:\n  ${printed.slice(-12).join('\n  ')}`,
    );
  }

  private async shows<T>(d: Device, read: () => T, expected: T, what: string) {
    for (let i = 0; i < 80 && JSON.stringify(read()) !== JSON.stringify(expected); i++) await d.phone.rest();
    try {
      expect(read()).toEqual(expected);
    } catch (error) {
      throw new Error(`${d.holder}, ${what}\nOn screen:\n  ${d.phone.lines().join('\n  ')}\n${(error as Error).message}`);
    }
  }

  /** Nothing keeps turning. */
  private async noSpinner(d: Device) {
    const spinning = () => d.phone.elements().some((n) => (n.type as string) === 'ActivityIndicator' || n.props.testID === 'loading');
    for (let i = 0; i < 100 && spinning(); i++) await d.phone.rest();
    if (spinning()) throw new Error(`${d.holder} is left waiting:\n  ${d.phone.lines().join('\n  ')}`);
  }

  private read(d: Device): string[] {
    const dialogs = d.phone.news();
    const read = dialogs.map((x) => `${x.title}${x.message ? `: ${x.message}` : ''}`);
    const titles = dialogs.map((x) => x.title);
    d.phone.putAway();
    if (read.length) this.log.push(`    ${d.holder} reads ${JSON.stringify(read)}`);
    for (const words of read) expect(words).not.toMatch(JARGON);
    return titles;
  }

  /** Exactly these pop-ups, no more. */
  private async hears(d: Device, expected: string[]) {
    await this.until(
      () => d.phone.news().length >= expected.length,
      () =>
        `${d.holder} waits for ${JSON.stringify(expected)}, has ${JSON.stringify(d.phone.news().map((x) => x.title))}:\n  ${d.phone.lines().join('\n  ')}`,
    );
    if (!d.away) await this.quiet(d);
    expect([d.holder, this.read(d).sort()]).toEqual([d.holder, [...expected].sort()]);
  }

  private async home(d: Device) {
    await d.phone.goHome();
    d.page = { kind: 'home' };
  }

  /** Bring a phone back: the signal returns, or the app is opened again. */
  private async return(d: Device) {
    if (!d.away) return;
    const asleep = d.away === 'asleep';
    d.away = null;
    d.link.restore();
    if (asleep) await d.phone.goTo('active');
    await this.connected(d);
    await this.quiet(d, 900);
    const expected: string[] = [];
    if (d.page.kind !== 'home') {
      const g = gigNo(this.world, d.page.n)!;
      if (d.page.kind === 'gig' && !canSee(this.world, g, d.holder)) {
        expected.push('No longer available');
        d.page = { kind: 'home' };
      } else {
        d.shown = clone(g);
        if (d.page.kind === 'chat' && involved(g, d.holder)) d.page.notes = readable(g, d.holder);
      }
    }
    d.fresh = true;
    await this.hears(d, expected);
    await this.checkOpenPage(d);
  }

  /** The phone this person holds, taking it over from the other one if need be. */
  private async hold(who: Who): Promise<Device> {
    const d = this.devices[PHONE_OF[who]];
    await this.return(d);
    if (d.holder !== who) {
      this.log.push(`    ${d.holder} hands the phone to ${who}`);
      await this.swapLogin(d, who);
    }
    return d;
  }

  private async swapLogin(d: Device, who: Who) {
    await this.home(d);
    await logOut(d.phone);
    d.drafts.clear();
    d.holder = who;
    await logIn(d.phone, this.accounts[who].email);
    await d.phone.sees('Gigs near you');
    await this.started(d);
    await this.quiet(d);
    this.read(d);
  }

  private async killApp(d: Device) {
    await d.phone.closeApp();
    await this.quiet(d, 900);
    d.phone.putAway();
    if (d.away) d.link.restore();
    d.away = null;
    d.drafts.clear();
    d.page = { kind: 'home' };
    await d.phone.openApp();
    await d.phone.sees('Gigs near you');
    await this.started(d);
  }

  /** Scroll a list until the gig is on it, then tap it. */
  private async tapInList(d: Device, title: string) {
    for (let y = 0; y <= 6000 && !d.phone.hasButton(title); y += 500) {
      if (y === 0) await d.phone.rest();
      else await d.phone.scrollTo(y);
    }
    await d.phone.tap(title);
  }

  private async openGig(d: Device, g: Gig, via: 'list' | 'map' | 'mine') {
    const { phone } = d;
    await this.home(d);
    if (via === 'mine') {
      await phone.tap('My gigs');
      await phone.tap(new RegExp(`^${g.by === d.holder ? 'Posted' : 'Helping'} \\(`));
      await this.quiet(d, 100);
      await this.tapInList(d, g.title);
    } else if (via === 'list') {
      await phone.tap('Nearby');
      await this.quiet(d, 100);
      await phone.pullToRefresh();
      await this.quiet(d, 100);
      await this.tapInList(d, g.title);
    } else {
      await phone.tap('Map');
      await this.quiet(d, 100);
      await phone.tap(PIN);
      await phone.tap(g.title);
    }
    await phone.sees('Requester');
    await this.quiet(d, 100);
    d.page = { kind: 'gig', n: numberOf(g) };
    d.shown = clone(g);
    d.fresh = true;
    await this.checkOpenPage(d);
  }

  /** Stay on the open gig page, or get to it the usual way. */
  private async onGigPage(d: Device, g: Gig) {
    const n = numberOf(g);
    if (d.page.kind === 'gig' && d.page.n === n) return;
    if (d.page.kind === 'chat' && d.page.n === n) {
      await d.phone.goBack();
      d.page = { kind: 'gig', n };
      await this.quiet(d, 100);
      await this.checkOpenPage(d);
      return;
    }
    await this.openGig(d, g, involved(g, d.holder) ? 'mine' : 'list');
  }

  private field(d: Device) {
    return d.phone
      .elements()
      .find((n) => (n.type as string) === 'TextInput' && n.props.placeholder === 'Type a message')?.props.value ?? '';
  }

  /** On the chat of this gig, opening it from the gig page if it isn't open. */
  private async onChat(d: Device, g: Gig): Promise<boolean> {
    const n = numberOf(g);
    if (d.page.kind === 'chat' && d.page.n === n) return true;
    await this.onGigPage(d, g);
    if (!d.phone.hasButton(/^Chat with /)) return false;
    await d.phone.tap(/^Chat with /);
    // Waits for the field, which only appears once the chat has its size
    const loaded = () => d.phone.elements().some((x) => x.props.placeholder === 'Type a message');
    for (let i = 0; i < 100 && !loaded(); i++) await d.phone.rest();
    if (!loaded()) throw new Error(`${d.holder}'s chat never loads:\n  ${d.phone.lines().join('\n  ')}`);
    d.page = { kind: 'chat', n, notes: readable(g, d.holder) };
    await this.connected(d);
    await this.quiet(d, 300);
    await this.shows(d, () => this.field(d), d.drafts.get(n) ?? '', `the words waiting in the chat of "${g.title}"`);
    await this.checkOpenPage(d);
    return true;
  }

  // ── Comparing ──

  private async checkGigPage(d: Device, g: Gig) {
    const { phone, holder } = d;
    const people = [g.by, ...(g.helper ? [g.helper] : [])];
    await this.shows(
      d,
      () => ({
        title: phone.reads(g.title),
        details: phone.reads(g.details),
        missing: people.filter((name) => !phone.reads(name)),
        price: phone.reads(price(g.reward)),
        status: phone.reads(pill(asGig(g))),
        notices: NOTICES.filter((notice) => phone.reads(notice)),
        buttons: phone.buttons().filter((b) => b !== 'Open in Maps').sort(),
      }),
      {
        title: true,
        details: true,
        missing: [],
        price: true,
        status: true,
        notices: noticesFor(asGig(g), asName(holder)),
        buttons: buttonsOn(this.world, g, holder),
      },
      `the page of "${g.title}"`,
    );
    await this.noSpinner(d);
  }

  private async checkNotes(d: Device, notes: string[]) {
    const wanted = [...notes].reverse();
    const pattern = /^Note \d+ from /;
    // What is still in the field was never sent
    const sent = (lines: string[]) => {
      const typed = lines.lastIndexOf(this.field(d));
      return lines.filter((line, i) => i !== typed && pattern.test(line));
    };
    if (wanted.length > 8) {
      expect([d.holder, sent(await d.phone.readThrough(pattern))]).toEqual([d.holder, wanted]);
    } else {
      await this.shows(d, () => sent(d.phone.lines()), wanted, 'the chat');
    }
  }

  private async checkOpenPage(d: Device) {
    if (d.away || d.page.kind === 'home') return;
    if (d.page.kind === 'chat') return this.checkNotes(d, d.page.notes);
    if (!d.fresh) return;
    const g = gigNo(this.world, d.page.n)!;
    d.shown = clone(g);
    await this.checkGigPage(d, g);
  }

  /** What the server has, as each person is shown it. */
  private async server(): Promise<{ world: World; orders: any[] }> {
    const nameOf = (id: string | null) => PEOPLE.find((p) => this.accounts[p].id === id) ?? null;
    const found = new Map<string, any>();
    const blocks: string[] = [];
    for (const who of PEOPLE) {
      const { token } = this.accounts[who];
      for (const o of (await api(token, '/orders/my-orders')).data.orders) found.set(o.id, o);
      for (const b of (await api(token, '/users/me/blocks')).data.blocks) blocks.push(`${who}>${nameOf(b.id)}`);
    }
    const gigs: Gig[] = [];
    const past = new Map<string, string[]>(
      database('SELECT id, "pastHelperIds" AS past FROM orders WHERE id = ANY($1::uuid[])', [[...found.keys()]]).map(
        (row: any) => [row.id, row.past],
      ),
    );
    for (const o of found.values()) {
      const by = nameOf(o.requesterId)!;
      const { messages } = (await api(this.accounts[by].token, `/chat/${o.id}/messages`)).data;
      const g: Gig = {
        title: o.title,
        details: o.description,
        by,
        reward: Number(o.rewardAmount),
        status: o.status,
        money: o.paymentStatus,
        helper: nameOf(o.helperId),
        past: PEOPLE.filter((p) => past.get(o.id)?.includes(this.accounts[p].id)),
        done: !!o.doneAt,
        disputed: !!o.disputedAt,
        asked: !!o.cancelRequestedAt,
        declined: !!o.cancelDeclinedAt,
        onHold: !!o.chargebackAt,
        takenBack: !!o.stripeTransferReversalId,
        chat: messages.map((m: any) => ({
          from: nameOf(m.senderId)!,
          text: m.message,
          mine: !!o.helperId && new Date(m.createdAt) >= new Date(o.acceptedAt),
        })),
      };
      this.orderIds.set(numberOf(g), o.id);
      gigs.push(g);
    }
    return { world: sortWorld({ names: {}, gigs, blocks }), orders: [...found.values()] };
  }

  private async serverAgrees() {
    const expected = sortWorld(clone(this.world));
    // Stripe's word of a payment comes a moment after the sheet closes
    for (let i = 0; i < 40 && JSON.stringify((await this.server()).world) !== JSON.stringify(expected); i++) {
      await sleep(100);
    }
    const { world, orders } = await this.server();
    expect(world).toEqual(expected);
    return orders;
  }

  private checkConsole() {
    const unexplained = printed.filter((line) => !(this.shaky && CONNECTION.test(line)) && !(this.refused && REFUSAL.test(line)));
    printed.length = 0;
    expect({ console: unexplained }).toEqual({ console: [] });
  }

  // ── One step ──

  /** Whether the step still makes sense, as when a failing run is cut down. */
  private possible(s: Step): boolean {
    const w = this.world;
    if (!('who' in s)) return true;
    if (s.do === 'post') return !gigNo(w, s.n);
    if (s.do === 'unblock') return w.blocks.includes(`${s.who}>${s.other}`);
    if (s.do === 'look' || s.do === 'relogin' || s.do === 'hand' || s.do === 'leave') return true;
    if (s.do === 'stranded') return true;
    const d = this.devices[PHONE_OF[s.who]];
    if (s.do === 'back') return d.holder === s.who && d.page.kind !== 'home';
    const g = gigNo(w, s.n);
    if (!g) return false;
    const parked = d.holder === s.who && d.page.kind !== 'home' && d.page.n === s.n;
    if (s.do === 'open') return s.via === 'mine' ? involved(g, s.who) : openFor(w, s.who).includes(g);
    if (s.do === 'write' || s.do === 'draft') {
      return (parked && d.page.kind === 'chat') || buttonsOn(w, g, s.who).some((b) => b.startsWith('Chat with '));
    }
    if (parked) return true;
    if (!canSee(w, g, s.who)) return false;
    if (s.do === 'press') return buttonsOn(w, g, s.who).some((b) => pressFor(b) === s.press);
    if (s.do === 'edit') return g.by === s.who && g.status === 'PENDING';
    return buttonsOn(w, g, s.who).includes('Report or block');
  }

  async take(s: Step, number: number) {
    if (!this.possible(s)) return;
    this.log.push(`${number}. ${JSON.stringify(s)}`);
    this.refused = false;
    this.shaky = Math.max(0, this.shaky - 1);
    if (('trouble' in s && s.trouble) || ('line' in s && s.line)) this.shaky = 2;
    if (s.do === 'stranded') this.shaky = 2;
    const before = clone(this.world);
    const told: Array<{ n: number; to: Who[] }> = [];
    const sent: Array<{ n: number; text: string }> = [];
    let actor: Device | undefined;
    if (!('who' in s)) {
      const d = this.devices[s.phone];
      this.shaky = 3;
      if (s.do === 'return') await this.return(d);
      else if (s.do === 'kill') await this.killApp(d);
      else if (!d.away) {
        // Out of signal, or the app put aside while the phone sleeps
        if (s.do === 'sleep') await d.phone.goTo('background');
        d.link.cut();
        d.away = s.do === 'sleep' ? 'asleep' : 'offline';
      }
      actor = d;
    } else {
      actor = await this.hold(s.who);
      if (!this.possible(s)) return;
      await this.act(actor, s, told, sent);
    }

    // Everyone else: pop-ups only where they are looking, and what is open is up to date
    const others = this.devices.map(async (d) => {
      if (d.away) {
        this.shaky = Math.max(this.shaky, 1);
        expect([d.holder, this.read(d)]).toEqual([d.holder, []]);
        return;
      }
      const page = d.page;
      if (page.kind !== 'home') {
        const g = gigNo(this.world, page.n)!;
        const news = d === actor ? [] : told.filter((t) => t.n === page.n && t.to.includes(d.holder));
        if (news.length) {
          await this.hears(d, news.map(() => 'Gig updated'));
          d.fresh = true;
        } else {
          const was = gigNo(before, page.n);
          if (d !== actor && was && pageOf(before, was, d.holder) !== pageOf(this.world, g, d.holder)) d.fresh = false;
          await this.hears(d, []);
        }
        if (page.kind === 'chat' && involved(g, d.holder)) {
          for (const m of sent) if (m.n === page.n && !page.notes.includes(m.text)) page.notes.push(m.text);
        }
        await this.checkOpenPage(d);
      } else {
        await this.hears(d, []);
      }
    });
    const looked = await Promise.allSettled(others);
    for (const one of looked) if (one.status === 'rejected') throw one.reason;
    await this.serverAgrees();
    this.checkConsole();
  }

  private async act(
    d: Device,
    s: Extract<Step, { who: Who }>,
    told: Array<{ n: number; to: Who[] }>,
    sent: Array<{ n: number; text: string }>,
  ) {
    const { phone, link } = d;
    const who = s.who;
    const w = this.world;
    const trouble = 'trouble' in s ? s.trouble : undefined;
    const hits = link.hits;
    /** Just before the tap that sends it. */
    const arm = () => {
      if (trouble === 'cut') link.cut();
      else if (trouble === 'killed') link.next = 'lost';
      else if (trouble === 'killed early') link.next = '502';
      else if (trouble) link.next = trouble;
    };
    /** Wait out the trouble and hear what the app says. */
    const settle = async (expected: string[], between?: () => Promise<void>) => {
      if (killed(trouble)) {
        await this.until(
          () => link.hits > hits,
          () => `${who}'s app never sent anything to be killed over`,
        );
        await this.killApp(d);
        return;
      }
      await between?.();
      await this.until(
        () => phone.news().length >= expected.length,
        () => `${who} waits for ${JSON.stringify(expected)}:\n  ${phone.lines().join('\n  ')}`,
      );
      link.next = null;
      if (trouble === 'cut') {
        link.restore();
        await this.connected(d);
      }
      await this.quiet(d, trouble ? 900 : 250);
      await this.hears(d, expected);
    };

    if (s.do === 'open') {
      await this.openGig(d, gigNo(w, s.n)!, s.via);
    } else if (s.do === 'post') {
      const title = `Nbhd ${s.n} ${this.tag}`;
      const gig: Gig = {
        title,
        details: `Please help with: ${title}`,
        by: who,
        reward: s.reward,
        status: 'PENDING',
        money: s.card === 'pay' && !trouble ? 'PAID' : 'REQUIRES_PAYMENT',
        helper: null,
        past: [],
        done: false,
        disputed: false,
        asked: false,
        declined: false,
        onHold: false,
        takenBack: false,
        chat: [],
      };
      if (trouble === 'slow') gig.money = s.card === 'pay' ? 'PAID' : 'REQUIRES_PAYMENT';
      const paid = s.card === 'pay' ? ['Gig posted'] : s.card === 'decline' ? ['Payment failed', 'Payment needed'] : ['Payment needed'];
      await this.home(d);
      phone.device.card = s.card;
      arm();
      // fillInGig ends with the tap that sends it
      await fillInGig(phone, title, String(s.reward));
      // While the first tap is being answered, a second does nothing
      if (s.twice && !fails(trouble) && !killed(trouble) && phone.hasButton('Continue to payment')) await phone.tapNow('Continue to payment');
      if (reaches(trouble)) w.gigs.push(gig);
      sortWorld(w);
      await settle(fails(trouble) ? ['Could not post your gig'] : paid);
      // The form is still there after a failure, and they try once more
      if (fails(trouble) && s.again && phone.hasButton('Continue to payment')) {
        this.log.push(`    ${who} presses the button again`);
        await phone.tap('Continue to payment');
        if (!gigNo(w, s.n)) w.gigs.push(gig);
        sortWorld(w);
        gig.money = s.card === 'pay' ? 'PAID' : 'REQUIRES_PAYMENT';
        await this.quiet(d, 400);
        await this.hears(d, paid);
      }
      d.page = { kind: 'home' };
      await this.home(d);
    } else if (s.do === 'press') {
      const g = gigNo(w, s.n)!;
      await this.onGigPage(d, g);
      const { button, dialog, answer, failed } = PRESS[s.press];
      // A page that fell behind may not offer it
      if (!phone.hasButton(button)) return;
      const label = phone.buttons().find((b) => pressFor(b) === s.press);
      if (!label) return;
      const shown = d.fresh ? undefined : d.shown;
      // The fake Stripe forgets bank details once the wallet asked about them
      if (s.press === 'accept') {
        const { token } = this.accounts[who];
        const { data } = await api(token, '/payments/connect/onboard', {});
        await stripeEvent('account.updated', { id: data.url.split('/').pop(), payouts_enabled: true });
      }
      const after = clone(w);
      const result = serverDoes(after, who, gigNo(after, s.n)!, s.press, shown);
      const now = gigNo(after, s.n)!;
      if (s.press === 'pay' && result && s.card === 'pay' && !trouble) now.money = 'PAID';
      // Gone before the slow answer: the sheet never comes over other work
      const walkedOff = s.press === 'pay' && trouble === 'slow' && !!s.leave;
      if (s.press === 'pay' && s.card === 'pay' && trouble === 'slow' && !walkedOff) now.money = 'PAID';
      if (reaches(trouble)) {
        this.world = after;
        if (result?.length) told.push({ n: s.n, to: result });
      }
      this.refused = !result;
      let expected: string[];
      if (s.press === 'pay') {
        phone.device.card = s.card!;
        arm();
        await phone.tap(button);
        expected =
          walkedOff && result
            ? []
            : fails(trouble)
            ? ['Payment failed']
            : !result
            ? ['Nothing to pay']
            : s.card === 'decline'
            ? ['Payment failed']
            : s.card === 'pay'
              ? ['Payment received']
              : [];
      } else {
        await phone.tap(button);
        await phone.dialogSays(dialog!);
        const asked = phone.device.dialogs[phone.device.dialogs.length - 1];
        expect([asked.title, dialog!.test(asked.title)]).toEqual([asked.title, true]);
        const choice = asked.buttons.map((b) => b.text!).find((text) => answer!.test(text))!;
        const dropsOut = asked.title === 'Drop out of this gig?';
        // What they are promised is what happens
        if (/opens again/.test(asked.message ?? '') && result && reaches(trouble)) expect(now.status).toBe('PENDING');
        arm();
        await phone.answer(asked.title, choice);
        const success =
          s.press === 'accept'
            ? ['Gig accepted']
            : s.press === 'confirm'
              ? ['Gig completed']
              : s.press === 'cancel'
                ? [now.status === 'ACCEPTED' ? 'Cancellation requested' : dropsOut ? 'You dropped out' : 'Gig cancelled']
                : [];
        expected = fails(trouble) || !result ? [failed] : success;
      }
      // While the answer is on its way they go elsewhere, or tap again, which does nothing
      const left = trouble === 'slow' && !!s.leave;
      await settle(expected, async () => {
        if (trouble !== 'slow') return;
        await sleep(200);
        if (left) return void (await this.home(d));
        const dialogs = phone.device.dialogs.length;
        await phone.tapNow(label);
        expect(phone.device.dialogs.length).toBe(dialogs);
      });
      // What was asked for is said all the same, and nothing else moves them
      if (left) {
        await this.quiet(d, 900);
        await this.hears(d, []);
        expect([who, phone.reads('Gigs near you')]).toEqual([who, true]);
      }
      if (!killed(trouble) && !left) {
        const g2 = gigNo(this.world, s.n)!;
        if (!canSee(this.world, g2, who)) {
          await this.until(
            () => !phone.reads('Requester'),
            () => `${who} is left on a gig that is gone:\n  ${phone.lines().join('\n  ')}`,
          );
          d.page = { kind: 'home' };
        } else {
          // The page has just been read again
          d.fresh = true;
          d.shown = clone(g2);
          await this.checkOpenPage(d);
        }
      }
    } else if (s.do === 'edit') {
      const g = gigNo(w, s.n)!;
      await this.onGigPage(d, g);
      if (!phone.hasButton('Edit gig')) return;
      const title = `${keyOf(g)}, reworded ${s.k}`;
      const details = `Now it is ${s.k}\nand a second line`;
      const banned = s.field === 'banned';
      const refused = banned || g.status !== 'PENDING';
      await phone.tap('Edit gig');
      await phone.type(
        s.field === 'details' ? 'Details (optional)' : 'What do you need done?',
        s.field === 'details' ? details : banned ? `${keyOf(g)}, cocaine` : title,
      );
      arm();
      await phone.tap('Save changes');
      if (s.twice && !refused && !fails(trouble) && !killed(trouble) && phone.hasButton('Save changes')) await phone.tapNow('Save changes');
      if (!refused && reaches(trouble)) {
        if (s.field === 'title') g.title = title;
        else g.details = details;
      }
      this.refused = refused;
      await settle(refused || fails(trouble) ? ['Could not save your changes'] : []);
      if (!killed(trouble)) {
        if (phone.hasButton('Save changes')) await phone.tap('Close');
        d.fresh = true;
        d.shown = clone(g);
        await this.checkOpenPage(d);
      }
    } else if (s.do === 'write') {
      const g = gigNo(w, s.n)!;
      if (!(await this.onChat(d, g))) return;
      const page = d.page as Extract<Page, { kind: 'chat' }>;
      const text = `Note ${s.k} from ${who}${ODD[s.odd]}`;
      const peer = who === g.by ? g.helper : g.by;
      const refused = !involved(g, who) || !peer || blockedPair(w, who, peer) || g.status === 'CANCELLED';
      const line = refused ? undefined : s.line;
      this.refused = refused;
      if (line) link.cut();
      await phone.type('Type a message', text);
      await phone.tap('send');
      // An impatient second tap: nothing is left in the field to send
      // A refusal puts the words back, and then a second tap would send them again
      if (s.twice && !refused) await phone.tapNow('send');
      if (line === 'blink') link.restore();
      if (line === 'down') {
        await phone.sees('Message not sent');
        this.read(d);
        link.restore();
        await this.connected(d);
        await phone.sees(text);
        await phone.tap('send');
      }
      if (refused) {
        await this.until(
          () => phone.device.dialogs.length > 0,
          () => `${who} is not told that the message stayed behind:\n  ${phone.lines().join('\n  ')}`,
        );
        await this.hears(d, ['Message not sent']);
        d.drafts.set(s.n, text);
      } else {
        const id = this.orderIds.get(s.n)!;
        const stored = async () =>
          ((await api(this.accounts[g.by].token, `/chat/${id}/messages`)).data.messages as any[]).filter((m) => m.message === text)
            .length;
        const deadline = Date.now() + 30_000;
        while ((await stored()) === 0) {
          // The chat may need longer to come back than the app waits for it, and then it says so
          if (phone.device.dialogs.length) {
            this.read(d);
            await phone.tap('send');
          }
          if (Date.now() > deadline) throw new Error(`"${text}" never arrives:\n  ${phone.lines().join('\n  ')}`);
          await phone.rest();
        }
        expect(await stored()).toBe(1);
        await phone.sees(text);
        d.drafts.delete(s.n);
        g.chat.push({ from: who, text, mine: true });
        sent.push({ n: s.n, text });
        // Nobody outside the gig can read it
        const other = PEOPLE.find((p) => !involved(g, p))!;
        expect((await api(this.accounts[other].token, `/chat/${id}/messages`)).status).toBe(403);
        if (!page.notes.includes(text)) page.notes.push(text);
        if (line) await this.connected(d);
        await this.quiet(d, line ? 900 : 250);
        // Every other phone with this chat open gets it
        for (const other of this.devices) {
          if (other !== d && !other.away && other.page.kind === 'chat' && other.page.n === s.n && involved(g, other.holder)) {
            await other.phone.sees(text);
          }
        }
      }
      await this.shows(d, () => this.field(d), d.drafts.get(s.n) ?? '', 'the chat field');
    } else if (s.do === 'draft') {
      const g = gigNo(w, s.n)!;
      if (!(await this.onChat(d, g))) return;
      const text = `half a thought ${s.k}`;
      await phone.type('Type a message', text);
      d.drafts.set(s.n, text);
      await phone.goBack();
      d.page = { kind: 'gig', n: s.n };
      await this.quiet(d, 100);
      await this.checkOpenPage(d);
    } else if (s.do === 'block' || s.do === 'report') {
      const g = gigNo(w, s.n)!;
      // From the chat if that is what is open, which closes behind a block
      const inChat = d.page.kind === 'chat' && d.page.n === s.n;
      if (!inChat) await this.onGigPage(d, g);
      if (!phone.hasButton('Report or block')) return;
      await phone.tap('Report or block');
      await phone.dialogSays('Options');
      if (s.do === 'report') {
        await phone.answer('Options', 'Report');
        // Android shows the reasons two at a time
        if (phone.device.os === 'android') {
          for (let p = 0; p < Math.floor(s.reason! / 2); p++) await phone.answer('Why are you reporting this?', 'More…');
        }
        arm();
        await phone.answer('Why are you reporting this?', REASONS[s.reason!]);
        await settle([fails(trouble) ? 'Could not send report' : 'Report sent']);
        if (!killed(trouble)) await this.checkOpenPage(d);
      } else {
        const options = phone.device.dialogs[phone.device.dialogs.length - 1];
        if (!options.buttons.some((b) => b.text === 'Block user')) return void (await phone.answer('Options', 'Cancel'));
        await phone.answer('Options', 'Block user');
        await phone.dialogSays(/^Block /);
        const asked = phone.device.dialogs[phone.device.dialogs.length - 1].title;
        // The model takes whoever is named: a chat left open while the helper changed still
        // names the one who left (neighbourhood-found: "the menu of a chat left open …")
        const other = PEOPLE.find((p) => asked === `Block ${p}?`)!;
        expect([asked, !!other && other !== who]).toEqual([asked, true]);
        arm();
        await phone.answer(asked, 'Block');
        if (reaches(trouble) && !w.blocks.includes(`${who}>${other}`)) w.blocks.push(`${who}>${other}`);
        sortWorld(w);
        await settle([fails(trouble) ? 'Could not block' : 'Blocked']);
        if (!fails(trouble)) d.page = inChat ? { kind: 'gig', n: s.n } : { kind: 'home' };
        if (!killed(trouble)) await this.checkOpenPage(d);
      }
    } else if (s.do === 'unblock') {
      await this.home(d);
      await phone.tap('Profile');
      await phone.tap(`Unblock ${s.other}`);
      arm();
      await phone.answer(`Unblock ${s.other}?`, 'Unblock');
      if (reaches(trouble)) w.blocks = w.blocks.filter((b) => b !== `${who}>${s.other}`);
      await settle(fails(trouble) ? ['Could not unblock'] : []);
      if (!killed(trouble)) {
        await this.shows(d, () => phone.hasButton(`Unblock ${s.other}`), !reaches(trouble), 'the blocked list');
      }
    } else if (s.do === 'look') {
      await this.look(d, s.tab, s.pull);
    } else if (s.do === 'back') {
      const page = d.page as Exclude<Page, { kind: 'home' }>;
      if (!phone.canGoBack()) return;
      await phone.goBack();
      d.page = page.kind === 'chat' ? { kind: 'gig', n: page.n } : { kind: 'home' };
      await this.quiet(d, 100);
      await this.checkOpenPage(d);
    } else if (s.do === 'relogin') {
      await this.swapLogin(d, who);
      await this.look(d, 'My gigs', false);
    } else if (s.do === 'hand') {
      await this.look(d, 'My gigs', false);
      await this.look(d, 'Wallet', false);
    } else if (s.do === 'stranded') {
      await this.stranded(d, s.tab);
    } else if (s.do === 'leave') {
      await phone.leaveAndReturn();
      await this.connected(d);
      await this.quiet(d, 500);
      if (d.page.kind !== 'home') {
        const g = gigNo(this.world, d.page.n)!;
        if (d.page.kind === 'gig' && !canSee(this.world, g, who)) {
          await this.hears(d, ['No longer available']);
          d.page = { kind: 'home' };
        } else {
          d.fresh = true;
          await this.checkOpenPage(d);
        }
      }
    }
  }

  // ── Looking at lists ──

  /** Every row of a long list, gathered while scrolling. */
  private async gather(d: Device, expected: string[], read: () => string[], what: string) {
    if (expected.length <= 5) return this.shows(d, () => read().sort(), [...expected].sort(), what);
    const all = async () => {
      const seen = new Set<string>();
      for (let y = 0; y <= expected.length * 160; y += 350) {
        await d.phone.scrollTo(y);
        const here = read();
        expect([what, here.length]).toEqual([what, new Set(here).size]);
        here.forEach((row) => seen.add(row));
      }
      await d.phone.scrollTo(0);
      return [...seen].sort();
    };
    let got = await all();
    for (let i = 0; i < 3 && JSON.stringify(got) !== JSON.stringify([...expected].sort()); i++) got = await all();
    expect([d.holder, what, got]).toEqual([d.holder, what, [...expected].sort()]);
  }

  private rows(d: Device) {
    return d.phone
      .elements()
      .filter((n) => n.props.accessibilityRole === 'button' && typeof n.props.onClick === 'function')
      .map(textsIn)
      .filter((texts) => texts[0]?.startsWith('$') && texts[1]?.includes(this.tag));
  }

  private async look(d: Device, tab: Tab, pull: boolean) {
    const { phone, holder } = d;
    const w = this.world;
    await this.home(d);
    // The first tab was never left, so it has to be asked again
    if (tab === 'Nearby') pull = true;
    await phone.tap(tab);
    await this.quiet(d, 100);
    if (pull && tab !== 'Map' && tab !== 'Profile') {
      await phone.pullToRefresh();
      await this.quiet(d, 100);
    }
    if (tab === 'Nearby') {
      const expected = openFor(w, holder).map((g) => `${g.title} | ${price(g.reward)}`);
      await this.gather(d, expected, () => this.rows(d).map((r) => `${r[1]} | ${r[0]}`), 'Nearby');
    } else if (tab === 'Map') {
      const open = openFor(w, holder);
      if (open.length) await phone.tap(PIN);
      await this.shows(
        d,
        () => this.rows(d).map((r) => `${r[1]} | ${r[0]}`).sort(),
        open.map((g) => `${g.title} | ${price(g.reward)}`).sort(),
        'the pin on the map',
      );
      if (open.length) await phone.tap('Close');
      else expect(phone.hasButton(PIN)).toBe(false);
    } else if (tab === 'My gigs') {
      const posted = w.gigs.filter((g) => g.by === holder);
      const helping = w.gigs.filter((g) => g.helper === holder);
      for (const [name, gigs] of [['Posted', posted], ['Helping', helping]] as const) {
        await phone.tap(`${name} (${gigs.length})`);
        const expected = gigs.map((g) => `${g.title} | ${price(g.reward)} | ${pill(asGig(g))}`);
        await this.gather(d, expected, () => this.rows(d).map((r) => `${r[1]} | ${r[0]} | ${r[3]}`), `My gigs, ${name}`);
      }
    } else if (tab === 'Wallet') {
      const history = () => {
        const lines = phone.lines();
        const titles = lines.filter((line) => /^(Paid|Earned|Refunded): /.test(line));
        const amounts = lines.filter((line) => /^[+−]\$/.test(line));
        return titles.map((title, i) => `${title} ${amounts[i]}`);
      };
      // Not a list that only draws what is near the screen
      await this.shows(d, () => history().sort(), walletOf(asWorld(w), asName(holder)), 'the wallet');
    } else {
      const blocked = w.blocks.filter((b) => b.startsWith(`${holder}>`)).map((b) => `Unblock ${b.split('>')[1]}`);
      await this.shows(
        d,
        () => ({
          email: phone.reads(this.accounts[holder].email),
          others: PEOPLE.filter((p) => p !== holder && phone.reads(this.accounts[p].email)),
          blocked: phone.buttons().filter((b) => b.startsWith('Unblock ')).sort(),
        }),
        { email: true, others: [], blocked: blocked.sort() },
        'the profile',
      );
    }
    await this.noSpinner(d);
    this.read(d).forEach((title) => expect(title).toBe('no pop-up'));
  }

  /** A list asked for with no signal: nothing hangs, and it comes right once the signal is back. */
  private async stranded(d: Device, tab: Tab) {
    const { phone, link } = d;
    await this.home(d);
    link.cut();
    await phone.tap(tab);
    await sleep(100);
    if (tab === 'Nearby' || tab === 'My gigs' || tab === 'Wallet') await phone.pullToRefresh();
    await sleep(300);
    await this.noSpinner(d);
    const couldNot = /^Couldn't load your (wallet|profile)$/;
    for (const title of this.read(d)) expect(title).toMatch(couldNot);
    link.restore();
    await this.connected(d);
    // The list may fetch itself again the moment the connection is back, taking the button with it
    if (phone.buttons().includes('Try again')) await phone.tapNow('Try again');
    await this.quiet(d, 500);
    this.read(d).forEach((title) => expect(title).toMatch(couldNot));
    // And then it is all there
    await this.look(d, tab, true);
  }

  /** Each person goes through everything they have; phones of their own at the same time. */
  async walk(number: number, everything: boolean) {
    this.log.push(`  check after step ${number}: everyone looks at everything`);
    this.shaky = 3;
    const through = async (who: Who) => {
      const d = await this.hold(who);
      for (const tab of ['My gigs', 'Wallet', 'Map', 'Profile', 'Nearby'] as const) await this.look(d, tab, false);
      const mine = this.world.gigs.filter((g) => canSee(this.world, g, who));
      const live = mine.filter((g) => g.status === 'PENDING' || g.status === 'ACCEPTED');
      const over = mine.filter((g) => !live.includes(g));
      // Finished gigs take turns, except at the very end
      const pages = everything ? mine : [...live, ...over.filter((_, i) => i === number % (over.length || 1))];
      for (const g of pages) {
        await this.openGig(d, g, involved(g, who) ? 'mine' : number % 2 ? 'map' : 'list');
        if (g.chat.length && (everything || numberOf(g) % 3 === number % 3)) await this.onChat(d, g);
      }
      await this.home(d);
      expect([who, this.read(d)]).toEqual([who, []]);
    };
    // Ann and Bo take turns with theirs
    const shared = async () => {
      await through('Ann');
      await through('Bo');
    };
    const done = await Promise.allSettled([shared(), through('Cy'), through('Di'), through('Eve')]);
    for (const one of done) if (one.status === 'rejected') throw one.reason;
    const orders = await this.serverAgrees();
    await checkBooks(orders, this.charges, new Set());
    printed.length = 0;
  }

  // ── What someone might do next ──

  propose(dice: (sides: number) => number, serial: { n: number; k: number }): Step {
    const pick = <T,>(options: readonly T[]) => options[dice(options.length)];
    const trouble = (): Trouble | undefined => (dice(5) ? undefined : pick(TROUBLES));
    // Phones that are away mostly come back before long
    const away = this.devices.findIndex((d) => d.away);
    if (away >= 0 && !dice(5)) return { do: 'return', phone: away };
    if (!dice(12)) return { do: pick(['offline', 'sleep', 'offline', 'sleep', 'kill'] as const), phone: dice(4) };

    const w = this.world;
    let who: Who = pick(PEOPLE);
    // Whoever has the shared phone tends to keep it
    if (PHONE_OF[who] === 0 && dice(3)) who = this.devices[0].holder;
    const d = this.devices[PHONE_OF[who]];
    if (d.away) return { do: 'return', phone: PHONE_OF[who] };

    const options: Array<[number, () => Step]> = [];
    const add = (weight: number, step: () => Step) => options.push([weight, step]);
    const open = w.gigs.filter((g) => g.status === 'PENDING' || g.status === 'ACCEPTED');
    if (w.gigs.length < 30 && open.length < 9 && w.gigs.filter((g) => g.by === who).length < 8) {
      add(open.length < 4 ? 30 : 7, () => ({
        do: 'post',
        who,
        n: ++serial.n,
        reward: pick(REWARDS),
        card: pick(['pay', 'pay', 'pay', 'cancel', 'decline'] as const),
        trouble: trouble(),
        again: !dice(2),
        twice: !dice(6),
      }));
    }
    const parked = d.holder === who && d.page.kind !== 'home' ? gigNo(w, d.page.n) : undefined;
    if (parked) {
      // Whatever the open page offers, whether or not it still holds
      if (d.page.kind === 'gig') {
        for (const label of d.phone.buttons()) {
          const press = pressFor(label);
          const n = numberOf(parked);
          if (press) add(14, () => ({ do: 'press', who, n, press, card: pick(['pay', 'pay', 'cancel', 'decline']), trouble: trouble(), leave: !dice(2) }));
        }
      } else {
        const n = numberOf(parked);
        add(1, () => ({ do: 'block', who, n, trouble: trouble() }));
        add(1, () => ({ do: 'report', who, n, reason: dice(REASONS.length), trouble: trouble() }));
        add(14, () => ({ do: 'write', who, n: numberOf(parked), k: ++serial.k, odd: dice(ODD.length), line: dice(6) ? undefined : pick(['blink', 'down']), twice: !dice(5) }));
      }
      add(3, () => ({ do: 'back', who }));
      add(2, () => ({ do: 'leave', who }));
    }
    for (const g of w.gigs) {
      const n = numberOf(g);
      const mine = involved(g, who);
      const reachable = canSee(w, g, who);
      if (!reachable) continue;
      const live = g.status === 'PENDING' || g.status === 'ACCEPTED';
      for (const label of buttonsOn(w, g, who)) {
        const press = pressFor(label);
        if (press) {
          const weight = { accept: 6, done: 7, confirm: 5, dispute: 2, cancel: 2, agree: 5, decline: 5, pay: 5 }[press];
          add(weight, () => ({ do: 'press', who, n, press, card: pick(['pay', 'pay', 'cancel', 'decline']), trouble: trouble(), leave: !dice(2) }));
        }
        if (label.startsWith('Chat with ')) {
          add(g.status === 'ACCEPTED' ? 7 : 1, () => ({
            do: 'write',
            who,
            n,
            k: ++serial.k,
            odd: dice(ODD.length),
            line: dice(6) ? undefined : pick(['blink', 'down']),
            twice: !dice(5),
          }));
          add(1, () => ({ do: 'draft', who, n, k: ++serial.k }));
        }
        if (label === 'Edit gig') {
          add(2, () => ({ do: 'edit', who, n, field: pick(['title', 'title', 'details', 'banned']), k: ++serial.k, trouble: trouble(), twice: !dice(4) }));
        }
        if (label === 'Report or block' && live) {
          add(0.4, () => ({ do: 'block', who, n, trouble: trouble() }));
          add(0.4, () => ({ do: 'report', who, n, reason: dice(REASONS.length), trouble: trouble() }));
        }
      }
      if (live) add(mine ? 2 : 3, () => ({ do: 'open', who, n, via: mine ? 'mine' : pick(['list', 'map'] as const) }));
    }
    for (const block of w.blocks.filter((b) => b.startsWith(`${who}>`))) {
      add(4, () => ({ do: 'unblock', who, other: block.split('>')[1] as Who, trouble: trouble() }));
    }
    add(5, () => ({ do: 'look', who, tab: pick(['Nearby', 'Map', 'My gigs', 'Wallet', 'Profile']), pull: !dice(3) }));
    add(1, () => ({ do: 'relogin', who }));
    add(1, () => ({ do: 'stranded', who, tab: pick(['Nearby', 'Map', 'My gigs', 'Wallet', 'Profile']) }));
    if (PHONE_OF[who] === 0) add(1, () => ({ do: 'hand', who }));

    let left = (dice(10_000) / 10_000) * options.reduce((sum, [weight]) => sum + weight, 0);
    return options.find(([weight]) => (left -= weight) < 0)![1]();
  }
}

// ── Running ────────────────────────────────────────────────────────────

function dice(seed: number) {
  let state = seed * 7919 + 1;
  return (sides: number) => {
    state = (state * 48271) % 2147483647;
    return state % sides;
  };
}

interface Failure {
  error: Error;
  /** How far it got. */
  steps: Step[];
  log: string[];
}

/** Live the given steps, or make them up from the seed. */
async function live(seed: number, count: number, given?: Step[]): Promise<Failure | null> {
  const town = new Neighbourhood();
  const roll = dice(seed);
  const serial = { n: 0, k: 0 };
  const steps: Step[] = [];
  const total = given?.length ?? count;
  try {
    await town.begin();
    for (let i = 0; i < total; i++) {
      const step = given?.[i] ?? town.propose(roll, serial);
      steps.push(step);
      await town.take(step, i + 1);
      if ((i + 1) % CHECK_EVERY === 0 || i + 1 === total) await town.walk(i + 1, i + 1 === total);
    }
    return null;
  } catch (error) {
    return { error: error as Error, steps, log: town.log };
  } finally {
    await town.end();
  }
}

/** Two failures are the same if they complain alike, whatever the names and numbers. */
const complaint = (error: Error) =>
  error.message
    .split('\n')
    .slice(0, 2)
    .join(' ')
    .replace(/[0-9]+|"[^"]*"/g, '')
    .slice(0, 80);

/** Leave out ever smaller runs of steps, as long as the same thing still goes wrong. */
async function shorten(seed: number, failure: Failure): Promise<Failure> {
  let best = failure;
  for (let size = Math.ceil(best.steps.length / 2); size >= 1; size = Math.floor(size / 2)) {
    for (let from = 0; from < best.steps.length; ) {
      const fewer = [...best.steps.slice(0, from), ...best.steps.slice(from + size)];
      const again = fewer.length ? await live(seed, fewer.length, fewer) : null;
      if (again && complaint(again.error) === complaint(best.error)) best = again;
      else from += size;
    }
  }
  return best;
}

beforeAll(() => {
  const note = (...parts: unknown[]) => void printed.push(parts.map((p) => (p instanceof Error ? p.message : String(p))).join(' '));
  console.error = note;
  console.warn = note;
});

test.each(SEEDS)(`a neighbourhood lives ${STEPS} steps (seed %i)`, async (seed: number) => {
  const replay: Step[] | undefined = process.env.REPLAY ? JSON.parse(fs.readFileSync(process.env.REPLAY, 'utf8')) : undefined;
  let failure = await live(seed, STEPS, replay);
  if (!failure) return;
  if (process.env.SHRINK === '1') failure = await shorten(seed, failure);
  const file = path.join(os.tmpdir(), `neighbourhood-${seed}-${process.env.FLOW_PORT || 3999}.json`);
  fs.writeFileSync(file, JSON.stringify(failure.steps));
  throw new Error(
    `Seed ${seed}, step ${failure.steps.length}: ${failure.error.message}\n\n` +
      `Replay: REPLAY=${file} (add SHRINK=1 to cut it down), or SEEDS=${seed} STEPS=${STEPS}\n${failure.log.join('\n')}`,
  );
}, 3_600_000);
