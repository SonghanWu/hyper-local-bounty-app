/** The three people, their phones, and what every screen should say. */
import type { ReactTestInstance } from 'react-test-renderer';
import { database, phoneFor, type Phone } from '..';
import { Faulty, type Fault } from '../faults';
import { PASSWORD, emailFor, logIn, newcomer, openMyGig, somewhere } from '../people';
import { setUpPayouts } from '../seed';
import { checkBooks } from './books';
import {
  NAMES,
  NOTICES,
  buttonsFor,
  called,
  keyOf,
  net,
  noticesFor,
  openTo,
  pill,
  price,
  walletOf,
  type Gig,
  type Hidden,
  type Name,
  type World,
} from './world';

export const JARGON =
  /status code|timeout of \d|Network Error|<html|Internal server error|\b(ACCEPTED|COMPLETED|PENDING|CANCELLED|REQUIRES_PAYMENT)\b|undefined|\bnull\b|NaN|\[object/;

export interface Move {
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
  /** `commit` says itself when the trouble starts. */
  armsItself?: boolean;
  /** Posting a gig: `prepare` already sends it. */
  posts?: boolean;
  /** The same tap on another phone that still shows the gig as it was. */
  again?: (stale: Phone) => Promise<void>;
}

export type Weighted = [number, () => Move];
export type Card = 'pay' | 'late' | 'cancel' | 'decline';

function dice(seed: number) {
  let state = seed * 7919 + 1;
  return (sides: number) => {
    state = (state * 48271) % 2147483647;
    return state % sides;
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const textsIn = (node: ReactTestInstance) => {
  const read = (n: ReactTestInstance | string): string => (typeof n === 'string' ? n : n.children.map(read).join(''));
  return node.findAll((n) => (n.type as string) === 'Text').map(read);
};
const byTitle = (a: { title: string }, b: { title: string }) => a.title.localeCompare(b.title);
export const sorted = (world: World): World => {
  world.gigs.sort(byTitle);
  world.blocks.sort();
  return world;
};

export class Days {
  world: World = { names: {}, gigs: [], blocks: [] };
  readonly hidden = new Map<string, Hidden>();
  readonly log: string[] = [];
  /** The phone each person holds right now. */
  readonly phones = {} as Record<Name, Phone>;
  readonly links = {} as Record<Name, Faulty>;
  /** Ann's other phone, signed in to the same account. */
  spare!: { phone: Phone; link: Faulty };
  readonly emails = {} as Record<Name, string>;
  readonly ids = {} as Record<Name, string>;
  readonly passwords = {} as Record<Name, string>;
  /** Deleted accounts: their id, and what the model calls them. */
  readonly gone = new Map<string, string>();
  /** The chat of each gig as last seen; nobody can ask once both accounts are deleted. */
  private readonly chats = new Map<string, Gig['chat']>();
  /** Payments the sheet took, by Stripe's id of the payment. */
  private readonly charges = new Map<string, number>();
  /** Payments taken that Stripe has not told the server about yet. */
  readonly unheard = new Set<string>();
  /** Stripe's news that has been sent, to be sent again. */
  readonly sent: Array<{ type: string; object: Record<string, unknown> }> = [];
  /** What each helper's Stripe balance should hold, in cents. */
  readonly balance: Record<string, number> = { Ann: 0, Bo: 0, Cy: 0 };
  private readonly late = new Set<Phone>();
  /** The trouble arranged for the move being made. */
  faulty: Fault | 'cut' | 'killed' | 'killed early' | null = null;
  private acting: Name = 'Ann';
  serial = 0;
  readonly roll: (sides: number) => number;

  constructor(
    seed: number,
    readonly faultsOn: boolean,
  ) {
    this.roll = dice(seed);
  }

  pick<T>(options: readonly T[]) {
    return options[this.roll(options.length)];
  }

  /** A phone whose payments are counted. Its news from Stripe can be held back. */
  private async newPhone(name: Name, os: 'ios' | 'android') {
    const link = await Faulty.start();
    const phone = phoneFor(name, link, os);
    const pay = phone.device.onPaid;
    phone.device.onPaid = (secret) => {
      const payment = secret.replace('_secret_fake', '');
      this.charges.set(payment, (this.charges.get(payment) ?? 0) + 1);
      if (this.late.delete(phone)) this.unheard.add(payment);
      else pay(secret);
    };
    return { phone, link };
  }

  async begin() {
    // A dispute starts a day later than it did, so the judge waits for the day to pass
    database(`CREATE OR REPLACE FUNCTION model_days_judge_waits() RETURNS trigger AS $$
      BEGIN
        IF OLD."disputedAt" IS NULL THEN NEW."disputedAt" := NEW."disputedAt" + interval '24 hours'; END IF;
        IF OLD."cancelDeclinedAt" IS NULL THEN NEW."cancelDeclinedAt" := NEW."cancelDeclinedAt" + interval '24 hours'; END IF;
        -- They cancel more in these few minutes than the server allows in a day
        NEW."paidCancelAt" := NULL;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    database(`CREATE OR REPLACE TRIGGER model_days_judge_waits BEFORE UPDATE ON orders
      FOR EACH ROW WHEN (NEW.title LIKE 'Errand %') EXECUTE FUNCTION model_days_judge_waits()`);

    const location = somewhere();
    for (const name of NAMES) {
      const { phone, link } = await this.newPhone(name, name === 'Cy' ? 'android' : 'ios');
      this.phones[name] = phone;
      this.links[name] = link;
      this.emails[name] = emailFor(name);
      this.passwords[name] = PASSWORD;
      await newcomer(phone, location, this.emails[name]);
      this.ids[name] = (await phone.call('get', '/users/me')).user.id;
    }
    this.spare = await this.newPhone('Ann', 'ios');
    this.spare.phone.device.location = { ...location };
    await this.spare.phone.openApp();
    await logIn(this.spare.phone, this.emails.Ann);
    await this.spare.phone.sees('Gigs near you');
    // Cy adds bank details on the way to a first gig, the others already have them
    await setUpPayouts(this.phones.Ann);
    await setUpPayouts(this.phones.Bo);
  }

  end() {
    for (const link of [...Object.values(this.links), this.spare?.link]) link?.stop();
  }

  /** Ann puts one phone down and picks up the other. */
  swapPhones() {
    const held = { phone: this.phones.Ann, link: this.links.Ann };
    this.phones.Ann = this.spare.phone;
    this.links.Ann = this.spare.link;
    this.spare = held;
  }

  // ── Money and time ───────────────────────────────────────────────────

  /** What the card will do next. A late payment goes through, but the news of it waits. */
  useCard(who: Name, card: Card) {
    const phone = this.phones[who];
    phone.device.card = card === 'late' ? 'pay' : card;
    if (card === 'late') this.late.add(phone);
    else this.late.delete(phone);
  }

  /** Paid at the sheet, but the server hasn't heard yet. */
  awaitsNews(g: Gig) {
    return this.paymentOf.has(keyOf(g)) && this.unheard.has(this.paymentOf.get(keyOf(g))!);
  }

  /** Stripe's id of each gig's payment, and the gig's own id. */
  readonly paymentOf = new Map<string, string>();
  readonly orderIds = new Map<string, string>();

  age(g: Gig, clock: 'done' | 'asked') {
    return this.hidden.get(keyOf(g))?.[clock] ?? 0;
  }

  /** Money that reaches a helper's Stripe balance with this change. */
  countEarnings(before: World, after: World) {
    for (const g of after.gigs) {
      const was = before.gigs.find((x) => keyOf(x) === keyOf(g));
      if (!g.helper) continue;
      const paid = g.money === 'PAID_OUT' && was?.money !== 'PAID_OUT';
      // The fake Stripe leaves the balance alone when a transfer is taken back
      const repaid = was?.takenBack && !g.takenBack && g.money === 'PAID_OUT' && !this.hidden.get(keyOf(g))?.lost;
      if (paid || repaid) this.balance[g.helper] += Math.round(net(g.reward) * 100);
    }
  }

  // ── Getting about ────────────────────────────────────────────────────

  arm() {
    const link = this.links[this.acting];
    if (this.faulty === 'cut') link.cut();
    // The app dies after the server did it, or before it heard of it
    else if (this.faulty === 'killed') link.next = 'lost';
    else if (this.faulty === 'killed early') link.next = '502';
    else if (this.faulty) link.next = this.faulty;
  }

  /** The app is swiped away while it waits for the answer, and opened again. */
  async kill(who: Name, hits: number) {
    const link = this.links[who];
    const phone = this.phones[who];
    await this.until(
      () => link.hits > hits,
      () => `${who}'s app never sent anything to be killed over`,
    );
    await phone.closeApp();
    // What the dead app would still have said, nobody hears
    await this.quiet(who, 900);
    phone.putAway();
    await phone.openApp();
    await phone.sees('Gigs near you');
  }

  /** After trouble: wait for the app to give up, then give the connection back. */
  async recover(who: Name) {
    const link = this.links[who];
    const phone = this.phones[who];
    // Long enough for the app to give up asking
    await this.quiet(who, 900);
    await this.until(
      () => phone.device.dialogs.length > 0,
      () => `${who} is told nothing after trouble (${this.faulty}):\n${phone.lines().join('\n')}`,
    );
    link.next = null;
    if (this.faulty === 'cut') {
      link.restore();
      await this.until(
        () => link.listening,
        () => `${who}'s live connection never came back`,
      );
    }
  }

  setActing(who: Name) {
    this.acting = who;
  }

  async until(done: () => boolean, what: () => string) {
    const deadline = Date.now() + 30_000;
    while (!done()) {
      if (Date.now() > deadline) throw new Error(what());
      await sleep(30);
    }
  }

  /** Wait until the screen says what it should, and tell what it said instead. */
  async shows<T>(phone: Phone, read: () => T, expected: T, what: string) {
    for (let i = 0; i < 80 && JSON.stringify(read()) !== JSON.stringify(expected); i++) await phone.rest();
    const problem = `${phone.owner}, ${what}\nOn screen:\n  ${phone.lines().join('\n  ')}`;
    try {
      expect(read()).toEqual(expected);
    } catch (error) {
      throw new Error(`${problem}\n${(error as Error).message}`);
    }
  }

  /** The app has finished asking the server. */
  async quiet(who: Name, ms = 250) {
    await this.until(
      () => this.links[who].quietFor(ms),
      () => `${who}'s app never stops asking the server`,
    );
    await this.phones[who].rest();
  }

  /** Read and close every dialog on the phone. */
  drain(who: Name, phone = this.phones[who]): string[] {
    const dialogs = phone.news();
    const read = dialogs.map((d) => `${d.title}${d.message ? `: ${d.message}` : ''}`);
    const titles = dialogs.map((d) => d.title);
    phone.putAway();
    if (read.length) this.log.push(`    ${who} reads ${JSON.stringify(read)}`);
    for (const words of read) expect(words).not.toMatch(JARGON);
    return titles;
  }

  async home(who: Name) {
    await this.phones[who].goHome();
  }

  async openGig(who: Name, g: Gig, phone = this.phones[who]) {
    await phone.goHome();
    if (g.by === who) await openMyGig(phone, g.title);
    else if (g.helper === who) await openMyGig(phone, g.title, 'Helping');
    else {
      await phone.tap('Nearby');
      for (let i = 0; i < 20 && !phone.reads(g.title); i++) await phone.pullToRefresh();
      await phone.tap(g.title);
      await phone.sees('Requester');
    }
    if (phone === this.phones[who]) {
      await this.quiet(who, 100);
      // After a broken connection, news is only told once that is back
      await phone.isLive();
    }
  }

  async checkGigPage(who: Name, g: Gig, phone = this.phones[who]) {
    const people = [g.by, ...(g.helper ? [g.helper] : [])].map((name) => called(this.world, name));
    // Only the phone that paid knows of a payment the server hasn't heard of
    const awaited = this.awaitsNews(g);
    const withoutPay = (buttons: string[]) => buttons.filter((b) => !awaited || !b.startsWith('Pay '));
    const state = () => ({
      title: phone.reads(g.title),
      details: phone.reads(g.details),
      people: people.filter((name) => !phone.reads(name)),
      price: phone.reads(price(g.reward)),
      status: awaited && phone.reads('Confirming payment') ? !phone.hasButton(/^Pay /) : phone.reads(pill(g)),
      notices: NOTICES.filter((notice) => phone.reads(notice)),
      buttons: withoutPay(phone.buttons()).filter((b) => b !== 'Open in Maps').sort(),
    });
    await this.shows(
      phone,
      state,
      {
        title: true,
        details: true,
        people: [],
        price: true,
        status: true,
        notices: noticesFor(g, who),
        buttons: withoutPay(buttonsFor(this.world, g, who)),
      },
      `the page of "${g.title}"`,
    );
  }

  /** This person's account is gone, and they are someone new from now on. */
  forget(who: Name) {
    const ghost = `Gone${this.gone.size + 1}`;
    this.gone.set(this.ids[who], ghost);
    for (const chat of this.chats.values()) for (const m of chat) if (m.from === who) m.from = ghost as Name;
    this.balance[ghost] = this.balance[who];
    this.balance[who] = 0;
    return ghost;
  }

  // ── Chat ─────────────────────────────────────────────────────────────

  /** The chat shows this person every note meant for them, once each, newest first. */
  async reads(phone: Phone, g: Gig, who: Name, texts: string[]) {
    const seen = [...g.chat.filter((m) => m.mine || who === g.by).map((m) => m.text), ...texts].reverse();
    await phone.sees(texts[texts.length - 1]);
    const notes = /^Note \d+ from /;
    // A link splits its text in two: leave out the piece that repeats the start of the line before
    const whole = (lines: string[]) => lines.filter((line, i) => !(i && lines[i - 1] !== line && lines[i - 1].startsWith(line)));
    // A long chat only keeps what is near the screen, so it is scrolled through
    if (seen.length > 8) expect(whole(await phone.readThrough(notes))).toEqual(seen);
    else await this.shows(phone, () => whole(phone.lines().filter((line) => notes.test(line))), seen, `the chat of "${g.title}"`);
  }

  async openChat(who: Name, g: Gig, peer: Name, phone = this.phones[who]) {
    await this.openGig(who, g, phone);
    await phone.tap(`Chat with ${called(this.world, peer)}`);
    // Waits for the field, which only appears once the chat has its size
    await phone.type('Type a message', '');
  }

  async connected(who: Name) {
    await this.until(
      () => this.links[who].listening,
      () => `${who}'s live connection is not up`,
    );
  }

  /** Type each text and tap send, with the connection in the state named. */
  async send(who: Name, g: Gig, texts: string[], trouble: 'deaf' | 'blink' | 'down' | null) {
    const phone = this.phones[who];
    const link = this.links[who];
    await this.connected(who);
    // The chat has a connection of its own, which needs a moment
    await this.quiet(who, 300);
    if (trouble === 'deaf') link.deafen();
    if (trouble === 'blink' || trouble === 'down') link.cut();
    for (const text of texts) {
      await phone.type('Type a message', text);
      await phone.tap('send');
    }
    const sent = texts.map((text) => text.trim());
    if (trouble === 'deaf') {
      // They get there, but the phone never hears so
      for (const text of sent) await this.stored(g, text);
      link.cut();
      link.restore();
    }
    if (trouble === 'blink') link.restore();
    if (trouble === 'down') {
      await phone.sees('Message not sent');
      this.drain(who);
      link.restore();
      await this.connected(who);
      // The words are back in the field, ready to go again
      await phone.sees(sent[0]);
      await phone.tap('send');
    }
    if (trouble === 'blink' || trouble === 'down') {
      // The chat may need longer than the app waits for it, and then it says so
      for (let i = 0; i < 300 && (await this.count(g, sent[0])) === 0; i++) {
        if (phone.device.dialogs.length) {
          this.drain(who);
          await phone.tap('send');
        }
        await phone.rest();
      }
    }
    if (trouble) {
      for (const text of sent) await this.stored(g, text);
      await this.quiet(who, 900);
    }
  }

  private async count(g: Gig, text: string) {
    const { messages } = await this.phones[g.by].call('get', `/chat/${this.orderIds.get(keyOf(g))}/messages`);
    return messages.filter((m: any) => m.message === text).length;
  }

  /** Wait until the server has the message, once. */
  private async stored(g: Gig, text: string) {
    for (let i = 0; i < 200 && (await this.count(g, text)) === 0; i++) await sleep(100);
    expect([text, await this.count(g, text)]).toEqual([text, 1]);
  }

  // ── What the server and the books say ────────────────────────────────

  private async orders() {
    const found = new Map<string, Record<string, any>>();
    for (const who of NAMES) {
      for (const o of await this.phones[who].myGigs()) found.set(o.id, o);
    }
    // Gigs that only deleted accounts were on are looked up in the database
    const lost = [...this.orderIds.values()].filter((id) => !found.has(id));
    if (lost.length) {
      for (const o of database('SELECT * FROM orders WHERE id = ANY($1::uuid[])', [lost])) found.set(o.id, o);
    }
    return [...found.values()];
  }

  async server({ books = true } = {}): Promise<World> {
    const name = (id: string | null) => NAMES.find((n) => this.ids[n] === id) ?? (this.gone.get(id!) as Name) ?? null;
    const orders = await this.orders();
    const gigs: Gig[] = [];
    const ids = orders.map((o) => o.id);
    const past = new Map<string, string[]>(
      database('SELECT id, "pastHelperIds" AS past FROM orders WHERE id = ANY($1::uuid[])', [ids]).map((row: any) => [row.id, row.past]),
    );
    for (const o of orders) {
      const by = name(o.requesterId)!;
      const key = keyOf(o as { title: string });
      this.orderIds.set(key, o.id);
      if (o.paymentIntentId) this.paymentOf.set(key, o.paymentIntentId);
      const asker = NAMES.find((n) => n === by) ?? NAMES.find((n) => n === name(o.helperId));
      if (asker && by === asker) {
        const { messages } = await this.phones[by].call('get', `/chat/${o.id}/messages`);
        this.chats.set(
          key,
          messages.map((m: any) => ({
            from: name(m.senderId)!,
            text: m.message,
            mine: !!o.helperId && new Date(m.createdAt) >= new Date(o.acceptedAt),
          })),
        );
      }
      gigs.push({
        title: o.title,
        details: o.description,
        by,
        reward: Number(o.rewardAmount),
        status: o.status,
        money: o.paymentStatus,
        helper: name(o.helperId),
        past: NAMES.filter((n) => past.get(o.id)?.includes(this.ids[n])),
        done: !!o.doneAt,
        disputed: !!o.disputedAt,
        asked: !!o.cancelRequestedAt,
        declined: !!o.cancelDeclinedAt,
        onHold: !!o.chargebackAt,
        takenBack: !!o.stripeTransferReversalId,
        gotBack: !!o.returnedAt,
        chat: (this.chats.get(key) ?? []).map((m) => ({ ...m })),
      });
    }
    const names: World['names'] = {};
    const blocks: string[] = [];
    for (const who of NAMES) {
      const { user } = await this.phones[who].call('get', '/users/me');
      if (user.name !== who) names[who] = user.name;
      for (const b of (await this.phones[who].call('get', '/users/me/blocks')).blocks) {
        blocks.push(`${who}>${name(b.id)}`);
      }
    }
    if (books) await checkBooks(orders, this.charges, this.unheard);
    return sorted({ names, gigs, blocks });
  }

  // ── Every screen ─────────────────────────────────────────────────────

  private rows(phone: Phone) {
    return phone
      .elements()
      .filter((n) => n.props.accessibilityRole === 'button' && typeof n.props.onClick === 'function')
      .map(textsIn)
      .filter((texts) => texts[0]?.startsWith('$'));
  }

  /** Whatever was loading has to come to an end. */
  private noSpinner(phone: Phone) {
    const isLoading = (n: ReactTestInstance) => (n.type as string) === 'ActivityIndicator' || n.props.testID === 'loading';
    return phone.until(() => !phone.elements().some(isLoading), 'for the page to stop loading');
  }

  /** Every list, the wallet, and the page of every gig this person can get to. */
  async checkScreens(who: Name) {
    const phone = this.phones[who];
    const w = this.world;
    await this.home(who);
    this.drain(who);

    const check = async (g: Gig) => {
      this.log.push(`  check: ${who} opens "${g.title}"`);
      await phone.tap(g.title);
      await phone.sees('Requester');
      await this.checkGigPage(who, g);
      await this.noSpinner(phone);
      this.drain(who);
      await phone.goBack();
    };

    await phone.tap('My gigs');
    await phone.pullToRefresh();
    const posted = w.gigs.filter((g) => g.by === who);
    const helping = w.gigs.filter((g) => g.helper === who);
    for (const [tab, gigs] of [['Posted', posted], ['Helping', helping]] as const) {
      await phone.tap(`${tab} (${gigs.length})`);
      const paidHere = new Set(gigs.filter((g) => this.awaitsNews(g)).map((g) => g.title));
      const status = (title: string, shown: string) =>
        paidHere.has(title) && shown === 'Confirming payment' ? 'Payment needed' : shown;
      const read = () => this.rows(phone).map((r) => `${r[1]} | ${r[0]} | ${status(r[1], r[3])}`).sort();
      await this.shows(phone, read, gigs.map((g) => `${g.title} | ${price(g.reward)} | ${pill(g)}`).sort(), `My gigs, ${tab}`);
      await this.noSpinner(phone);
      for (const g of gigs) await check(g);
    }

    await phone.tap('Wallet');
    await this.quiet(who, 100);
    await phone.pullToRefresh();
    const history = () => {
      const lines = phone.lines();
      const titles = lines.filter((line) => /^(Paid|Earned|Refunded|Taken back by the requester's bank|On hold while the bank reviews it): /.test(line));
      const amounts = lines.filter((line) => /^[+−]\$/.test(line));
      return titles.map((title, i) => `${title} ${amounts[i]}`).sort();
    };
    await this.shows(phone, history, walletOf(w, who), 'Wallet');
    await this.noSpinner(phone);

    await phone.tap('Nearby');
    await this.quiet(who, 100);
    await phone.pullToRefresh();
    const open = openTo(w, who);
    const nearby = () => this.rows(phone).map((r) => `${r[1]} | ${r[0]}`).sort();
    await this.shows(phone, nearby, open.map((g) => `${g.title} | ${price(g.reward)}`).sort(), 'Nearby');
    await this.noSpinner(phone);
    for (const g of open) await check(g);

    this.drain(who);
    await this.home(who);
  }
}
