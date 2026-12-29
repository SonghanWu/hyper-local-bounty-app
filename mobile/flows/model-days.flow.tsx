/**
 * Three people, each posting and helping, live through random but sensible days.
 * A small model says what must be true; the server, the money and every screen
 * are held against it. Set SEEDS=7,8,9 STEPS=60 for other days; a failure
 * prints the seed and everything that was done, so it can be lived again.
 */
import fs from 'fs';
import type { ReactTestInstance } from 'react-test-renderer';
import { phoneFor, type Phone } from './support';
import { Faulty, type Fault } from './support/faults';
import { accept, emailFor, fillInGig, logIn, logOut, newcomer, openMyGig, somewhere } from './support/people';
import { setUpPayouts } from './support/seed';

const SEEDS: number[] = String(process.env.SEEDS || '3,11').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 10);
/** Look at every screen after this many steps. */
const CHECK_EVERY = Number(process.env.CHECK_EVERY || 5);
/** Set FAULTS=0 to leave the connections alone. */
const FAULTS = process.env.FAULTS !== '0';

const NAMES = ['Ann', 'Bo', 'Cy'] as const;
type Name = (typeof NAMES)[number];
const FEE = 0.15;
const JARGON =
  /status code|timeout of \d|Network Error|<html|Internal server error|\b(ACCEPTED|COMPLETED|PENDING|CANCELLED|REQUIRES_PAYMENT)\b|undefined|\bnull\b|NaN|\[object/;

interface Gig {
  title: string;
  by: Name;
  reward: number;
  status: 'PENDING' | 'ACCEPTED' | 'COMPLETED' | 'CANCELLED';
  money: 'REQUIRES_PAYMENT' | 'PAID' | 'PAID_OUT' | 'REFUNDED' | 'CANCELLED';
  helper: Name | null;
  done: boolean;
  disputed: boolean;
  asked: boolean;
  declined: boolean;
  /** Oldest first. `mine` is false for what an earlier helper's time left behind. */
  chat: Array<{ from: Name; text: string; mine: boolean }>;
}
interface World {
  gigs: Gig[];
  /** "Ann>Bo": Ann blocked Bo. */
  blocks: string[];
}

interface Move {
  who: Name;
  say: string;
  /** Someone who has the gig open meanwhile and is told about it. */
  watcher?: Name;
  gig?: Gig;
  /** What becomes of the world if it works. */
  after: (world: World) => void;
  /** Get as far as the last tap. */
  prepare: () => Promise<void>;
  /** The tap that sends it. */
  commit: () => Promise<void>;
  /** Wait for the screen to show that it worked. */
  shows: () => Promise<void>;
  /** The dialogs a person expects on the way, when all goes well. */
  dialogs: string[];
  /** A lost or garbled answer can be arranged for it. */
  breakable?: boolean;
}

function dice(seed: number) {
  let state = seed * 7919 + 1;
  return (sides: number) => {
    state = (state * 48271) % 2147483647;
    return state % sides;
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const price = (amount: number) => `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
const net = (amount: number) => (Math.round(amount * 100) - Math.round(amount * 100 * FEE)) / 100;
const textsIn = (node: ReactTestInstance) => {
  const read = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(read).join(''));
  return node.findAll((n) => (n.type as string) === 'Text').map(read);
};
const clone = (world: World): World => JSON.parse(JSON.stringify(world));
const byTitle = (a: { title: string }, b: { title: string }) => a.title.localeCompare(b.title);

const blocked = (w: World, a: Name, b: Name) => w.blocks.includes(`${a}>${b}`) || w.blocks.includes(`${b}>${a}`);
const openTo = (w: World, who: Name) =>
  w.gigs.filter((g) => g.status === 'PENDING' && g.money === 'PAID' && g.by !== who && !blocked(w, who, g.by));
const cancelPending = (g: Gig) => g.status === 'ACCEPTED' && g.asked && !g.declined;

/** Whom this person can report or block from the gig. */
function otherOn(g: Gig, who: Name): Name | null {
  if (who !== g.by) return g.by;
  return g.helper ?? [...g.chat].reverse().find((m) => m.from !== g.by)?.from ?? null;
}

/** Every button this person should find on this gig, besides the map. */
function buttonsFor(g: Gig, who: Name): string[] {
  const buttons: string[] = [];
  const mine = who === g.by;
  const helping = who === g.helper;
  const running = g.status === 'ACCEPTED';
  if (otherOn(g, who)) buttons.push('Report or block');
  if (mine && g.status === 'PENDING') {
    buttons.push('Edit gig', 'Cancel gig');
    if (g.money === 'REQUIRES_PAYMENT') buttons.push(`Pay $${g.reward.toFixed(2)} to publish`);
  }
  if (!mine && !helping && g.status === 'PENDING') buttons.push(`Accept for ${price(g.reward)}`);
  if (running && mine) {
    buttons.push("Confirm it's done", `Chat with ${g.helper}`);
    if (!cancelPending(g) && !g.declined && !g.done && !g.disputed) buttons.push('Cancel gig');
    if (g.done && !g.disputed) buttons.push('Report a problem');
  }
  if (running && helping) {
    buttons.push(`Chat with ${g.by}`);
    if (!g.done && !g.asked) buttons.push('Mark as done');
    if (cancelPending(g)) buttons.push('Agree to cancel', 'Decline');
    else buttons.push('Cancel gig');
  }
  return buttons.sort();
}

const pill = (g: Gig) =>
  g.status === 'PENDING' && g.money === 'REQUIRES_PAYMENT'
    ? 'Payment needed'
    : { PENDING: 'Open', ACCEPTED: 'In progress', COMPLETED: 'Completed', CANCELLED: 'Cancelled' }[g.status];

function walletOf(w: World, who: Name): string[] {
  return w.gigs
    .flatMap((g) => {
      if (g.helper === who) return g.money === 'PAID_OUT' ? [`Earned: ${g.title} +$${net(g.reward).toFixed(2)}`] : [];
      if (g.by !== who || !['PAID', 'PAID_OUT', 'REFUNDED'].includes(g.money)) return [];
      const paid = `Paid: ${g.title} −$${g.reward.toFixed(2)}`;
      return g.money === 'REFUNDED' ? [`Refunded: ${g.title} +$${g.reward.toFixed(2)}`, paid] : [paid];
    })
    .sort();
}

class Days {
  world: World = { gigs: [], blocks: [] };
  readonly log: string[] = [];
  private readonly phones = {} as Record<Name, Phone>;
  private readonly links = {} as Record<Name, Faulty>;
  private readonly emails = {} as Record<Name, string>;
  private readonly ids = {} as Record<Name, string>;
  /** Payments the sheet took, by Stripe's id of the payment. */
  private readonly charges = new Map<string, number>();
  private serial = 0;
  private readonly roll: (sides: number) => number;

  constructor(seed: number) {
    this.roll = dice(seed);
  }

  private pick<T>(options: T[]) {
    return options[this.roll(options.length)];
  }

  async begin() {
    const location = somewhere();
    for (const name of NAMES) {
      this.links[name] = await Faulty.start();
      const phone = phoneFor(name, this.links[name], name === 'Cy' ? 'android' : 'ios');
      this.phones[name] = phone;
      const pay = phone.device.onPaid;
      phone.device.onPaid = (secret) => {
        const payment = secret.replace('_secret_fake', '');
        this.charges.set(payment, (this.charges.get(payment) ?? 0) + 1);
        pay(secret);
      };
      this.emails[name] = emailFor(name);
      await newcomer(phone, location, this.emails[name]);
      this.ids[name] = (await phone.call('get', '/users/me')).user.id;
    }
    // Cy adds bank details on the way to a first gig, the others already have them
    await setUpPayouts(this.phones.Ann);
    await setUpPayouts(this.phones.Bo);
  }

  end() {
    for (const link of Object.values(this.links)) link.stop();
  }

  // ── Getting about ────────────────────────────────────────────────────

  private async until(done: () => boolean, what: () => string) {
    const deadline = Date.now() + 15_000;
    while (!done()) {
      if (Date.now() > deadline) throw new Error(what());
      await sleep(30);
    }
  }

  /** Wait until the screen says what it should, and tell what it said instead. */
  private async shows<T>(phone: Phone, read: () => T, expected: T, what: string) {
    for (let i = 0; i < 80 && JSON.stringify(read()) !== JSON.stringify(expected); i++) await phone.rest();
    const problem = `${phone.owner}, ${what}\nOn screen:\n  ${phone.lines().join('\n  ')}`;
    try {
      expect(read()).toEqual(expected);
    } catch (error) {
      throw new Error(`${problem}\n${(error as Error).message}`);
    }
  }

  /** The app has finished asking the server. */
  private async quiet(who: Name, ms = 250) {
    await this.until(
      () => this.links[who].quietFor(ms),
      () => `${who}'s app never stops asking the server`,
    );
    await this.phones[who].rest();
  }

  /** Read and close every dialog on the phone. */
  private drain(who: Name): string[] {
    const { dialogs } = this.phones[who].device;
    const read = dialogs.map((d) => `${d.title}${d.message ? `: ${d.message}` : ''}`);
    const titles = dialogs.map((d) => d.title);
    dialogs.length = 0;
    for (const words of read) expect(words).not.toMatch(JARGON);
    if (read.length) this.log.push(`    ${who} reads ${JSON.stringify(read)}`);
    return titles;
  }

  private async home(who: Name) {
    await this.phones[who].goHome();
  }

  private async openGig(who: Name, g: Gig) {
    const phone = this.phones[who];
    await this.home(who);
    if (g.by === who) await openMyGig(phone, g.title);
    else if (g.helper === who) await openMyGig(phone, g.title, 'Helping');
    else {
      await phone.tap('Nearby');
      for (let i = 0; i < 20 && !phone.reads(g.title); i++) await phone.pullToRefresh();
      await phone.tap(g.title);
      await phone.sees('Requester');
    }
    await this.quiet(who, 100);
  }

  private async checkGigPage(who: Name, g: Gig) {
    const phone = this.phones[who];
    const state = () => ({
      title: phone.reads(g.title),
      price: phone.reads(price(g.reward)),
      status: phone.reads(pill(g)),
      buttons: phone.buttons().filter((b) => b !== 'Open in Maps').sort(),
    });
    await this.shows(
      phone,
      state,
      { title: true, price: true, status: true, buttons: buttonsFor(g, who) },
      `the page of "${g.title}"`,
    );
  }

  // ── What the server and the books say ────────────────────────────────

  private async server(): Promise<World> {
    const name = (id: string | null) => NAMES.find((n) => this.ids[n] === id) ?? null;
    const found = new Map<string, Record<string, any>>();
    for (const who of NAMES) {
      for (const o of await this.phones[who].myGigs()) found.set(o.id, o);
    }
    const gigs: Gig[] = [];
    for (const o of found.values()) {
      const by = name(o.requesterId)!;
      const { messages } = await this.phones[by].call('get', `/chat/${o.id}/messages`);
      gigs.push({
        title: o.title,
        by,
        reward: Number(o.rewardAmount),
        status: o.status,
        money: o.paymentStatus,
        helper: name(o.helperId),
        done: !!o.doneAt,
        disputed: !!o.disputedAt,
        asked: !!o.cancelRequestedAt,
        declined: !!o.cancelDeclinedAt,
        chat: messages.map((m: any) => ({
          from: name(m.senderId)!,
          text: m.message,
          mine: !!o.helperId && new Date(m.createdAt) >= new Date(o.acceptedAt),
        })),
      });
    }
    const blocks: string[] = [];
    for (const who of NAMES) {
      for (const b of (await this.phones[who].call('get', '/users/me/blocks')).blocks) {
        blocks.push(`${who}>${name(b.id)}`);
      }
    }
    await this.checkBooks([...found.values()]);
    return { gigs: gigs.sort(byTitle), blocks: blocks.sort() };
  }

  /** Every cent taken is held, paid to a helper, kept as the fee or given back. */
  private async checkBooks(orders: Array<Record<string, any>>) {
    const cents = (n: unknown) => Math.round(Number(n) * 100);
    const payouts = () => [...fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8').matchAll(/Stripe payout for order (\S+): \$([\d.]+) to helper/g)];
    let paidOrders = orders.filter((o) => o.paymentStatus === 'PAID_OUT');
    // The log can be a moment behind the answer
    for (let i = 0; i < 40 && paidOrders.some((o) => !payouts().some((p) => p[1] === o.id)); i++) await sleep(50);
    const sent = payouts();
    const total = { taken: 0, held: 0, out: 0, fee: 0, back: 0 };
    for (const [payment, times] of this.charges) {
      expect([payment, times]).toEqual([payment, 1]);
    }
    for (const o of orders) {
      const charged = this.charges.has(o.paymentIntentId);
      const taken = ['PAID', 'PAID_OUT', 'REFUNDED'].includes(o.paymentStatus);
      expect([o.title, o.paymentStatus, charged]).toEqual([o.title, o.paymentStatus, taken]);
      const mine = sent.filter((p) => p[1] === o.id);
      expect([o.title, 'payouts', mine.length]).toEqual([o.title, 'payouts', o.paymentStatus === 'PAID_OUT' ? 1 : 0]);
      if (!taken) continue;
      total.taken += cents(o.rewardAmount);
      if (o.paymentStatus === 'PAID') total.held += cents(o.rewardAmount);
      if (o.paymentStatus === 'REFUNDED') total.back += cents(o.rewardAmount);
      if (o.paymentStatus === 'PAID_OUT') {
        total.out += cents(mine[0][2]);
        total.fee += cents(o.rewardAmount) - cents(mine[0][2]);
        expect(cents(mine[0][2])).toBe(cents(net(Number(o.rewardAmount))));
      }
    }
    expect(total.taken).toBe(total.held + total.out + total.fee + total.back);
    // No money was taken that no gig accounts for
    for (const payment of this.charges.keys()) {
      expect(orders.map((o) => o.paymentIntentId)).toContain(payment);
    }
  }

  // ── Every screen ─────────────────────────────────────────────────────

  private rows(phone: Phone) {
    return phone
      .elements()
      .filter((n) => n.props.accessibilityRole === 'button' && typeof n.props.onClick === 'function')
      .map(textsIn)
      .filter((texts) => texts[0]?.startsWith('$'));
  }

  private noSpinner(phone: Phone) {
    expect(phone.elements().filter((n) => (n.type as string) === 'ActivityIndicator')).toHaveLength(0);
  }

  async checkScreens(who: Name) {
    const phone = this.phones[who];
    const w = this.world;
    await this.home(who);
    this.drain(who);

    await phone.tap('My gigs');
    await phone.pullToRefresh();
    const posted = w.gigs.filter((g) => g.by === who);
    const helping = w.gigs.filter((g) => g.helper === who);
    for (const [tab, gigs] of [['Posted', posted], ['Helping', helping]] as const) {
      await phone.tap(`${tab} (${gigs.length})`);
      const read = () => this.rows(phone).map((r) => `${r[1]} | ${r[0]} | ${r[3]}`).sort();
      await this.shows(phone, read, gigs.map((g) => `${g.title} | ${price(g.reward)} | ${pill(g)}`).sort(), `My gigs, ${tab}`);
    }
    this.noSpinner(phone);

    await phone.tap('Wallet');
    await this.quiet(who, 100);
    await phone.pullToRefresh();
    const history = () => {
      const lines = phone.lines();
      const titles = lines.filter((line) => /^(Paid|Earned|Refunded): /.test(line));
      const amounts = lines.filter((line) => /^[+−]\$/.test(line));
      return titles.map((title, i) => `${title} ${amounts[i]}`).sort();
    };
    await this.shows(phone, history, walletOf(w, who), 'Wallet');
    this.noSpinner(phone);

    await phone.tap('Nearby');
    await this.quiet(who, 100);
    await phone.pullToRefresh();
    const nearby = () => this.rows(phone).map((r) => `${r[1]} | ${r[0]}`).sort();
    await this.shows(phone, nearby, openTo(w, who).map((g) => `${g.title} | ${price(g.reward)}`).sort(), 'Nearby');
    this.noSpinner(phone);

    // One of their gigs, or one they could take
    const known = [...new Set([...posted, ...helping, ...openTo(w, who)])];
    if (known.length) {
      const g = this.pick(known);
      this.log.push(`  check: ${who} opens "${g.title}"`);
      await this.openGig(who, g);
      await this.checkGigPage(who, g);
      this.noSpinner(phone);
    }
    this.drain(who);
    await this.home(who);
  }

  // ── What people do ───────────────────────────────────────────────────

  private moves(who: Name): Array<[number, () => Move]> {
    const w = this.world;
    const phone = this.phones[who];
    const moves: Array<[number, () => Move]> = [];
    const add = (weight: number, move: () => Move) => moves.push([weight, move]);
    const change = (title: string, edit: (g: Gig) => void) => (world: World) =>
      edit(world.gigs.find((g) => g.title === title)!);
    const toRefund = (g: Gig) => {
      g.status = 'CANCELLED';
      g.money = g.money === 'PAID' ? 'REFUNDED' : 'CANCELLED';
    };
    /** A button on the gig page, then an answer in the dialog it opens. */
    const onPage = (
      say: string,
      g: Gig,
      button: string,
      [title, answer]: [string, string],
      edit: (g: Gig) => void,
      rest: Pick<Move, 'shows' | 'dialogs'> & { watcher?: Name | null },
    ): Move => ({
      who,
      say: `${say} "${g.title}"`,
      gig: g,
      after: change(g.title, edit),
      prepare: async () => {
        await this.openGig(who, g);
        await phone.tap(button);
      },
      commit: () => phone.answer(title, answer).then(() => undefined),
      breakable: true,
      ...rest,
      watcher: rest.watcher ?? undefined,
    });
    const told = (name: Name | null) => (name && this.roll(2) ? name : undefined);

    if (w.gigs.length < 8) {
      add(w.gigs.length < 3 ? 14 : 5, () => {
        const title = `Errand ${++this.serial}`;
        const reward = this.pick([10, 20, 33.33, 200, 15.5]);
        const card = this.pick(['pay', 'pay', 'pay', 'cancel', 'decline'] as const);
        return {
          who,
          say: `posts "${title}" for ${reward} (card: ${card})`,
          after: (world) =>
            void world.gigs.push({
              title,
              by: who,
              reward,
              status: 'PENDING',
              money: card === 'pay' ? 'PAID' : 'REQUIRES_PAYMENT',
              helper: null,
              done: false,
              disputed: false,
              asked: false,
              declined: false,
              chat: [],
            }),
          prepare: async () => {
            phone.device.card = card;
            await this.home(who);
            await fillInGig(phone, title, String(reward));
          },
          // fillInGig ends with the tap that sends it
          commit: async () => {},
          shows: async () => {
            await phone.sees(card === 'pay' ? 'Gig posted' : 'Payment needed');
          },
          dialogs: card === 'pay' ? ['Gig posted'] : card === 'decline' ? ['Payment failed', 'Payment needed'] : ['Payment needed'],
          breakable: true,
        };
      });
      add(1, () => ({
        who,
        say: 'fills in a gig and closes the sheet',
        after: () => {},
        prepare: async () => {
          await this.home(who);
          await phone.tap('Post a gig');
          await phone.type('What do you need done?', 'Never mind');
          await phone.type('Reward in dollars', '12');
        },
        commit: () => phone.tap('Close'),
        shows: () => phone.sees('Gigs near you'),
        dialogs: [],
      }));
    }

    for (const g of w.gigs) {
      const mine = g.by === who;
      const helping = g.helper === who;
      const running = g.status === 'ACCEPTED';
      if (mine && g.status === 'PENDING' && g.money === 'REQUIRES_PAYMENT') {
        add(6, () => {
          const card = this.pick(['pay', 'pay', 'cancel', 'decline'] as const);
          return {
            who,
            say: `pays for "${g.title}" (card: ${card})`,
            gig: g,
            after: change(g.title, (x) => void (card === 'pay' && (x.money = 'PAID'))),
            prepare: async () => {
              phone.device.card = card;
              await this.openGig(who, g);
            },
            commit: () => phone.tap(/^Pay \$/),
            shows: async () => {
              if (card === 'pay') await phone.sees('Payment received');
              else if (card === 'decline') await phone.sees('Payment failed');
              else await this.quiet(who);
            },
            dialogs: card === 'pay' ? ['Payment received'] : card === 'decline' ? ['Payment failed'] : [],
            breakable: true,
          };
        });
      }
      if (mine && g.status === 'PENDING') {
        add(2, () => {
          const title = `${g.title.split(',')[0]}, reworded ${++this.serial}`;
          return {
            who,
            say: `renames "${g.title}" to "${title}"`,
            gig: g,
            after: change(g.title, (x) => (x.title = title)),
            prepare: async () => {
              await this.openGig(who, g);
              await phone.tap('Edit gig');
              await phone.type('What do you need done?', title);
            },
            commit: () => phone.tap('Save changes'),
            shows: async () => {
              await phone.sees(title);
              await this.until(
                () => !phone.hasButton('Save changes'),
                () => `the edit sheet of ${who} stays open`,
              );
            },
            dialogs: [],
            breakable: true,
          };
        });
        add(2, () =>
          onPage('cancels', g, 'Cancel gig', ['Cancel this gig?', 'Cancel gig'], toRefund, {
            shows: () => phone.sees('Gig cancelled'),
            dialogs: ['Gig cancelled'],
          }),
        );
      }
      if (openTo(w, who).includes(g)) {
        add(8, () => ({
          who,
          say: `accepts "${g.title}"`,
          gig: g,
          watcher: told(g.by),
          after: change(g.title, (x) => {
            x.status = 'ACCEPTED';
            x.helper = who;
            x.chat.forEach((m) => (m.mine = false));
          }),
          prepare: () => this.openGig(who, g),
          commit: () => accept(phone),
          shows: () => phone.sees('In progress'),
          dialogs: [],
          breakable: false,
        }));
        const rival = NAMES.find((n) => n !== who && n !== g.by)!;
        add(2, () => {
          const gone = this.roll(2) === 0 || !openTo(w, rival).includes(g);
          return {
            who,
            say: `accepts "${g.title}" after ${gone ? `${g.by} cancelled it` : `${rival} took it`} unseen`,
            gig: g,
            after: change(g.title, (x) => {
              if (gone) return toRefund(x);
              x.status = 'ACCEPTED';
              x.helper = rival;
              x.chat.forEach((m) => (m.mine = false));
            }),
            prepare: async () => {
              await this.openGig(who, g);
              const id = await this.idOf(g);
              // The fake Stripe forgets bank details once the wallet asked about them
              if (!gone) await setUpPayouts(this.phones[rival]);
              await this.phones[gone ? g.by : rival].call('post', `/orders/${id}/${gone ? 'cancel' : 'accept'}`);
              await phone.tap(/^Accept for /);
            },
            commit: () => phone.answer('Accept this gig?', 'Accept').then(() => undefined),
            shows: async () => {
              await phone.sees('Could not accept this gig');
              await this.quiet(who);
              await this.until(
                () => !phone.reads('Requester'),
                () => `${who} is left on a gig that is gone: ${phone.lines().join(' | ')}`,
              );
            },
            dialogs: ['Could not accept this gig'],
          };
        });
      }
      if (running && (mine || helping)) {
        const peer = (mine ? g.helper : g.by)!;
        add(4, () => {
          const text = `Note ${++this.serial} from ${who}`;
          const refused = blocked(w, who, peer);
          return {
            who,
            say: `writes "${text}" about "${g.title}"${refused ? ' (blocked)' : ''}`,
            gig: g,
            after: change(g.title, (x) => void (!refused && x.chat.push({ from: who, text, mine: true }))),
            prepare: async () => {
              await this.openGig(who, g);
              await phone.tap(`Chat with ${peer}`);
              await phone.type('Type a message', text);
            },
            commit: () => phone.tap('send'),
            shows: async () => {
              if (refused) return phone.sees('Message not sent');
              await phone.sees(text);
              await this.quiet(who);
              // The other one reads it, with everything meant for them
              await this.openGig(peer, g);
              await this.phones[peer].tap(`Chat with ${who}`);
              const seen = [...g.chat.filter((m) => m.mine || peer === g.by).map((m) => m.text), text];
              for (const line of seen) await this.phones[peer].sees(line);
              const read = () => this.phones[peer].lines().filter((line) => /^Note \d+ from /.test(line)).sort();
              await this.shows(this.phones[peer], read, seen.sort(), `the chat of "${g.title}"`);
              await this.home(peer);
            },
            dialogs: refused ? ['Message not sent'] : [],
          };
        });
      }
      if (running && helping && !g.done && !g.asked) {
        add(6, () =>
          onPage('marks as done', g, 'Mark as done', ['Work finished?', 'Mark as done'], (x) => (x.done = true), {
            watcher: told(g.by),
            shows: () => phone.sees('Waiting for confirmation'),
            dialogs: [],
          }),
        );
      }
      if (running && mine) {
        add(g.done ? 6 : 2, () =>
          onPage(
            'confirms',
            g,
            "Confirm it's done",
            ['Is the work done?', 'Complete'],
            (x) => {
              x.status = 'COMPLETED';
              x.money = 'PAID_OUT';
            },
            { watcher: told(g.helper), shows: () => phone.sees('Completed'), dialogs: ['Gig completed'] },
          ),
        );
      }
      if (running && mine && g.done && !g.disputed) {
        add(3, () =>
          onPage('reports a problem with', g, 'Report a problem', ['Report a problem?', 'Report problem'], (x) => (x.disputed = true), {
            watcher: told(g.helper),
            shows: () => phone.sees('Problem reported'),
            dialogs: [],
          }),
        );
      }
      if (running && mine && !g.done && !g.asked && !g.declined && !g.disputed) {
        add(3, () =>
          onPage('asks to cancel', g, 'Cancel gig', ['Cancel this gig?', 'Cancel gig'], (x) => (x.asked = true), {
            watcher: told(g.helper),
            shows: () => phone.sees('Cancellation requested'),
            dialogs: ['Cancellation requested'],
          }),
        );
      }
      if (helping && cancelPending(g)) {
        add(5, () =>
          onPage('agrees to cancel', g, 'Agree to cancel', ['Agree to cancel?', 'Agree'], toRefund, {
            watcher: told(g.by),
            shows: () => phone.sees('Cancelled'),
            dialogs: [],
          }),
        );
        add(4, () =>
          onPage('declines to cancel', g, 'Decline', ['Decline cancellation?', 'Decline'], (x) => (x.declined = true), {
            watcher: told(g.by),
            shows: () => phone.sees('Cancellation declined'),
            dialogs: [],
          }),
        );
      }
      if (running && helping && !cancelPending(g)) {
        const dropsOut = !g.disputed && !g.asked;
        add(2, () =>
          onPage(
            dropsOut ? 'drops out of' : 'gives up',
            g,
            'Cancel gig',
            [dropsOut ? 'Drop out of this gig?' : 'Cancel this gig?', dropsOut ? 'Drop out' : 'Cancel gig'],
            dropsOut
              ? (x) => {
                  x.status = 'PENDING';
                  x.helper = null;
                  x.done = false;
                  x.chat.forEach((m) => (m.mine = false));
                }
              : toRefund,
            {
              watcher: told(g.by),
              shows: async () => {
                await phone.sees(dropsOut ? 'You dropped out' : 'Gig cancelled');
                await this.quiet(who);
              },
              dialogs: [dropsOut ? 'You dropped out' : 'Gig cancelled'],
            },
          ),
        );
      }
      const other = otherOn(g, who);
      if ((mine || helping) && other && !w.blocks.includes(`${who}>${other}`)) {
        add(1, () => ({
          who,
          say: `blocks ${other} from "${g.title}"`,
          gig: g,
          after: (world) => void world.blocks.push(`${who}>${other}`),
          prepare: async () => {
            await this.openGig(who, g);
            await phone.tap('Report or block');
            await phone.answer('Options', 'Block user');
          },
          commit: () => phone.answer(`Block ${other}?`, 'Block').then(() => undefined),
          shows: () => phone.sees('Blocked'),
          dialogs: ['Blocked'],
          breakable: true,
        }));
      }
    }

    for (const block of w.blocks.filter((b) => b.startsWith(`${who}>`))) {
      const other = block.split('>')[1];
      add(5, () => ({
        who,
        say: `unblocks ${other}`,
        after: (world) => void (world.blocks = world.blocks.filter((b) => b !== block)),
        prepare: async () => {
          await this.home(who);
          await phone.tap('Profile');
          await phone.tap(`Unblock ${other}`);
        },
        commit: () => phone.answer(`Unblock ${other}?`, 'Unblock').then(() => undefined),
        shows: async () => {
          await this.until(
            () => !phone.hasButton(`Unblock ${other}`),
            () => `${other} stays in ${who}'s blocked list`,
          );
        },
        dialogs: [],
        breakable: true,
      }));
    }

    const lifecycle = (say: string, act: () => Promise<void>): (() => Move) => () => ({
      who,
      say,
      after: () => {},
      prepare: async () => {},
      commit: act,
      shows: async () => {},
      dialogs: [],
    });
    const open = w.gigs.filter((g) => g.by === who || g.helper === who);
    add(1, () => {
      const g = open.length ? this.pick(open) : undefined;
      return lifecycle(g ? `leaves the app on "${g.title}" and comes back` : 'leaves the app and comes back', async () => {
        if (g) await this.openGig(who, g);
        else await this.home(who);
        await phone.leaveAndReturn();
        await this.quiet(who);
        if (g) await this.checkGigPage(who, g);
      })();
    });
    add(1, () =>
      lifecycle('kills the app and opens it again', async () => {
        await phone.closeApp();
        await phone.openApp();
        await phone.sees('Gigs near you');
      })(),
    );
    add(1, () =>
      lifecycle('logs out and in again', async () => {
        await this.home(who);
        await logOut(phone);
        await logIn(phone, this.emails[who]);
        await phone.sees('Gigs near you');
      })(),
    );
    return moves;
  }

  private async idOf(g: Gig): Promise<string> {
    const mine = await this.phones[g.by].myGigs();
    return mine.find((o) => o.title === g.title)!.id;
  }

  private choose(): Move {
    const who = this.pick([...NAMES]);
    const moves = this.moves(who);
    let left = this.roll(moves.reduce((sum, [weight]) => sum + weight, 0));
    return moves.find(([weight]) => (left -= weight) < 0)![1]();
  }

  async step(number: number) {
    const move = this.choose();
    const { who, watcher, gig } = move;
    const phone = this.phones[who];
    const link = this.links[who];
    const before = clone(this.world);
    const after = clone(this.world);
    move.after(after);
    after.gigs.sort(byTitle);
    after.blocks.sort();
    const fault: Fault | 'cut' | null =
      FAULTS && move.breakable && !this.roll(5) ? this.pick<Fault | 'cut'>(['lost', '502', '502 late', 'cut']) : null;
    const watching = fault ? undefined : watcher;
    this.log.push(`${number}. ${who} ${move.say}${fault ? ` [fault: ${fault}]` : ''}${watching ? ` [${watching} is looking]` : ''}`);

    for (const name of NAMES) await this.home(name);
    if (watching) await this.openGig(watching, gig!);
    // Posting sends from inside prepare, so its trouble is arranged first
    const sendsEarly = move.say.startsWith('posts');
    const breakNow = () => {
      if (fault === 'cut') link.cut();
      else if (fault) link.next = fault;
    };
    if (sendsEarly) breakNow();
    await move.prepare();
    if (!sendsEarly) breakNow();
    await move.commit();

    if (fault) {
      // Long enough for the app to give up asking
      await this.quiet(who, 900);
      await this.until(
        () => phone.device.dialogs.length > 0,
        () => `${who} is told nothing after "${move.say}" met ${fault}:\n${phone.lines().join('\n')}`,
      );
      link.next = null;
      if (fault === 'cut') {
        link.restore();
        await this.until(
          () => link.listening,
          () => `${who}'s live connection never came back`,
        );
      }
      const told = this.drain(who);
      // They try the same button again if the sheet is still there
      const retry = sendsEarly && phone.hasButton('Continue to payment') && this.roll(2) === 0;
      if (retry) {
        this.log.push(`    ${who} presses the button again`);
        await phone.tap('Continue to payment');
        await move.shows();
      }
      await this.quiet(who, 900);
      told.push(...this.drain(who));
      const now = await this.server();
      if (retry) expect(now).toEqual(after);
      else if (JSON.stringify(now) !== JSON.stringify(before)) {
        // A lost payment can leave the gig saved and unpaid
        const unpaid = clone(after);
        const posted = unpaid.gigs.find((g) => !before.gigs.some((b) => b.title === g.title));
        if (posted && move.say.startsWith('posts')) posted.money = 'REQUIRES_PAYMENT';
        expect(now).toEqual(JSON.stringify(now) === JSON.stringify(unpaid) ? unpaid : after);
      }
      this.world = now;
    } else {
      await move.shows();
      await this.quiet(who);
      for (const title of this.drain(who)) expect(move.dialogs).toContain(title);
      // A gig taken or dropped behind their back is taken as it is
      this.world = await this.server();
      expect(this.world).toEqual(after);
    }

    const g = gig && this.world.gigs.find((x) => x.title === gig.title);
    for (const name of NAMES) {
      if (name === who) continue;
      if (name === watching) {
        const other = this.phones[name];
        await other.sees('Gig updated');
        await this.quiet(name);
        expect(this.drain(name)).toEqual(['Gig updated']);
        await this.checkGigPage(name, g!);
      } else {
        // News only reaches someone who has that gig open
        expect(this.drain(name)).toEqual([]);
      }
    }
    for (const name of NAMES) await this.home(name);
  }
}

test.each(SEEDS)(`three people live ${STEPS} random steps (seed %i)`, async (seed: number) => {
  const days = new Days(seed);
  let step = 0;
  try {
    await days.begin();
    for (step = 1; step <= STEPS; step++) {
      await days.step(step);
      if (step % CHECK_EVERY === 0 || step === STEPS) {
        for (const name of NAMES) await days.checkScreens(name);
      }
    }
  } catch (error: any) {
    const asked = error.config ? ` (${error.config.method} ${error.config.url} ${JSON.stringify(error.response?.data)})` : '';
    throw new Error(
      `Seed ${seed}, step ${step}: ${error.message}${asked}\n\nReplay: SEEDS=${seed} STEPS=${STEPS}\n${days.log.join('\n')}`,
    );
  } finally {
    days.end();
  }
}, 600_000);

