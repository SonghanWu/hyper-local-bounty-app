/**
 * Days on the server, at random. Five to eight people, two servers on one
 * database, one Stripe: they post, pay, accept, fall out, block, delete their
 * accounts, the bank and Stripe send news late, twice and out of order, calls
 * fail and servers restart. A small model below knows what must be true.
 *
 *   SEEDS=1-200 STEPS=80   other days
 *   SHRINK=1               cut a failing run down to the steps that matter
 *   REPLAY=file.json       do exactly the steps in that file
 */
import { readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import * as ts from 'typescript';
import axios from 'axios';
import { io } from 'socket.io-client';
import { MailService } from '../src/mail/mail.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { publicSpot } from '../src/orders/public-spot';
import { LIMITS, UNTAKEN_DAYS } from '../src/orders/fair-use';
import { Harness, stripeError } from './harness';
import { secondServer } from './two-servers';

const SEEDS = (process.env.SEEDS ?? '1-6').split(',').flatMap((part) => {
  const [from, to = from] = part.split('-').map(Number);
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
});
const STEPS = Number(process.env.STEPS ?? 45);

jest.setTimeout(process.env.SHRINK ? 3_600_000 : 120_000);

/** The wallet's history in Stripe mode is worked out by the app, so run the app's own code. */
const paymentsFromOrders = (() => {
  const src = (file: string) => readFileSync(join(__dirname, '../../mobile/src', file), 'utf8');
  const screen = src('screens/WalletScreen.tsx');
  const code = [
    src('utils/reward.ts').replace(/^import .*$/gm, ''),
    screen.slice(screen.indexOf('function paymentsFromOrders'), screen.indexOf('export default function WalletScreen')),
  ].join('\n');
  const js = ts.transpile(code.replace(/^export /gm, ''), { target: ts.ScriptTarget.ES2021 });
  return new Function(`${js}; return paymentsFromOrders;`)() as (orders: any[], userId: string, fee: number) => any[];
})();

/** mulberry32: small, seeded, the same on every machine. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (n: number) => Math.floor(next() * n);
  return { next, int, of: <T>(list: T[]) => list[int(list.length)] };
}

// ── The model: what must be true ─────────────────────────────────────

interface Gig {
  g: number;
  id: string;
  req: string;
  cents: number;
  title: string;
  lat: number;
  lng: number;
  status: 'PENDING' | 'ACCEPTED' | 'COMPLETED' | 'CANCELLED';
  pay: 'REQUIRES_PAYMENT' | 'PAID' | 'PAID_OUT' | 'REFUNDED' | 'CANCELLED';
  helper: string | null;
  /** Who dropped out */
  past?: string[];
  /** Hours on the model's clock. */
  done: number | null;
  asked: number | null;
  declined: number | null;
  disputed: number | null;
  /** The bank is reviewing the payment. */
  held: boolean;
  open: string[];
  closed: string[];
  refundFailed: boolean;
  returned: boolean;
  reviewed: boolean;
  /** Counts the times it was taken: a new helper reads only from there on. */
  epoch: number;
  /** The card was charged at Stripe. */
  charged: boolean;
  intent: boolean;
  /** Stripe moved money although nobody here heard the answer. */
  ghostPaid: boolean;
  doneAfterAll?: boolean;
  paidSince?: number;
  openSince?: number;
  /** When the requester had it cancelled after paying. */
  paidCancel?: number;
  /** When the newest news of a refund, and of a failed one, happened at Stripe. */
  refundedNews?: number;
  failedNews?: number;
  bankTook?: boolean;
}
interface Person {
  id: string;
  alive: boolean;
  account: boolean;
  /** What the server has stored, and what Stripe says. */
  stored: boolean;
  enabled: boolean;
}
interface Model {
  hour: number;
  gigs: Gig[];
  people: Record<string, Person>;
  blocks: string[];
  chat: Array<{ g: number; from: string; text: string; epoch: number }>;
}
interface News {
  kind: 'paid' | 'intent canceled' | 'refunded' | 'partly' | 'refund failed' | 'opened' | 'won' | 'lost' | 'account' | 'payout back';
  g?: number;
  d?: string;
  who?: string;
  body: any;
}

const blocked = (m: Model, a: string, b: string) => m.blocks.includes(`${a}>${b}`) || m.blocks.includes(`${b}>${a}`);
const over = (m: Model, since: number | null, hours: number) => since !== null && m.hour - since >= hours;

function refund(x: Gig, byTeam = false) {
  if (x.pay === 'PAID') {
    if (x.held) return false;
    if (x.ghostPaid) {
      // Refused, and the gig is done after all
      if (!byTeam && x.status === 'ACCEPTED') x.doneAfterAll = payHelper(x);
      return false;
    }
    x.pay = 'REFUNDED';
  } else if (x.pay === 'REQUIRES_PAYMENT') {
    x.pay = x.intent && x.charged ? 'REFUNDED' : 'CANCELLED';
  }
  x.status = 'CANCELLED';
  return true;
}
function payHelper(x: Gig, refundedAtStripe = false) {
  if (x.pay !== 'PAID' || x.held || (refundedAtStripe && !x.ghostPaid)) return false;
  x.status = 'COMPLETED';
  x.pay = 'PAID_OUT';
  x.ghostPaid = false;
  return true;
}
const openRequest = (x: Gig) => x.status === 'ACCEPTED' && x.asked !== null && x.declined === null;

/** One that the requester wanted cancelled, which counts for who may post again. */
function refundAsked(m: Model, x: Gig) {
  const ok = refund(x);
  if (ok && x.pay === 'REFUNDED') x.paidCancel = m.hour;
  return ok;
}
const mayPost = (m: Model, p: string) =>
  m.gigs.filter((x) => x.req === p && x.paidCancel !== undefined && m.hour - x.paidCancel < 24).length < LIMITS.paidCancels;
const toDo = (m: Model, p: string) =>
  m.gigs.filter((x) => x.helper === p && x.status === 'ACCEPTED' && x.done === null && x.declined === null).length;

/** The rules for one person's tap: false = refused, and nothing changed. */
const TAPS: Record<string, (m: Model, x: Gig, p: string, arg: string) => boolean> = {
  accept(m, x, p) {
    if (x.status === 'ACCEPTED' && x.helper === p) return true;
    const who = m.people[p];
    if (x.status !== 'PENDING' || x.req === p || x.pay !== 'PAID' || blocked(m, x.req, p)) return false;
    if (!(who.stored || (who.account && who.enabled))) return false;
    if (toDo(m, p) >= LIMITS.gigsToDo) return false;
    Object.assign(x, { status: 'ACCEPTED', helper: p, done: null, asked: null, declined: null, disputed: null });
    // The same one again, with nobody in between, still reads what the two said
    if (!x.past?.length || x.past.some((id) => id !== p)) x.epoch += 1;
    return true;
  },
  complete(_m, x, p) {
    return x.req === p && x.status === 'ACCEPTED' && payHelper(x);
  },
  cancel(m, x, p) {
    const isReq = x.req === p;
    if (!isReq && x.helper !== p) return false;
    if (x.status === 'COMPLETED' || x.status === 'CANCELLED') return false;
    const expired = x.declined === null && over(m, x.asked, 48);
    if (isReq && x.status === 'ACCEPTED' && !expired) {
      if (x.done !== null || x.declined !== null || x.asked !== null) return false;
      x.asked = m.hour;
      return true;
    }
    if (isReq || x.asked !== null) return refundAsked(m, x);
    if (x.disputed !== null) return refund(x);
    if (x.held) {
      x.status = 'CANCELLED';
      return true;
    }
    if (x.status !== 'ACCEPTED' || x.ghostPaid) return refund(x);
    (x.past ??= []).push(x.helper!);
    Object.assign(x, { status: 'PENDING', openSince: m.hour, helper: null, asked: null, declined: null, done: null });
    return true;
  },
  approve(m, x, p) {
    return x.helper === p && openRequest(x) && refundAsked(m, x);
  },
  decline(m, x, p) {
    // The 48 hours stand still while the bank decides
    if (x.helper !== p || !openRequest(x) || (over(m, x.asked, 48) && !x.held)) return false;
    x.declined = m.hour;
    return true;
  },
  done(m, x, p) {
    if (x.helper !== p || x.status !== 'ACCEPTED' || x.declined !== null || x.asked !== null || x.done !== null) return false;
    x.done = m.hour;
    return true;
  },
  dispute(m, x, p) {
    if (x.req !== p || x.status !== 'ACCEPTED' || x.done === null || x.disputed !== null || over(m, x.done, 72)) return false;
    x.disputed = m.hour;
    return true;
  },
  edit(_m, x, p, title) {
    if (x.req !== p || x.status !== 'PENDING') return false;
    x.title = title;
    return true;
  },
  pay(m, x, p) {
    if (x.req !== p || x.pay !== 'REQUIRES_PAYMENT') return false;
    // Already charged, only the news is missing: the server catches up and says so
    if (x.intent && x.charged) {
      x.pay = 'PAID';
      return false;
    }
    if (!mayPost(m, p)) return false;
    x.intent = true;
    return true;
  },
};

/** Stripe's news: false = not taken yet, Stripe sends it again. */
function hear(m: Model, n: News): boolean {
  if (n.kind === 'account') {
    const p = m.people[n.who!];
    if (p.account) p.stored = p.enabled;
    return true;
  }
  if (n.kind === 'payout back' || n.kind === 'intent canceled') return true;
  const x = m.gigs.find((y) => y.g === n.g)!;
  const open = x.status === 'PENDING' || x.status === 'ACCEPTED';
  const close = () => {
    x.pay = 'REFUNDED';
    if (open) x.status = 'CANCELLED';
  };
  const held = x.pay === 'PAID';
  if (n.d && x.closed.includes(n.d)) return true;
  switch (n.kind) {
    case 'paid':
      if (x.pay === 'REQUIRES_PAYMENT') x.pay = 'PAID';
      else if (x.pay === 'CANCELLED') x.pay = 'REFUNDED';
      return true;
    case 'opened':
      if (x.open.includes(n.d!)) return true;
      if (x.status === 'ACCEPTED' && !x.held && x.ghostPaid) payHelper(x);
      x.open.push(n.d!);
      if (x.held) return true;
      x.held = true;
      if (x.status === 'PENDING') x.status = 'CANCELLED';
      return true;
    case 'won':
    case 'lost': {
      const known = x.open.includes(n.d!) || (x.held && !x.open.length);
      if (n.kind === 'lost' && !known) return false;
      x.closed.push(n.d!);
      x.open = x.open.filter((d) => d !== n.d);
      if (n.kind === 'won') {
        if (!x.held || x.open.length) return true;
        x.held = false;
        if (x.status === 'ACCEPTED') {
          if (x.done !== null && x.disputed === null) x.done = m.hour;
          if (x.asked !== null && x.declined === null) x.asked = m.hour;
        }
        return true;
      }
      if (!x.held) return true;
      if (!x.open.length) x.held = false;
      x.refundFailed = false;
      x.bankTook = true;
      if (held || x.pay === 'REQUIRES_PAYMENT') close();
      if (x.pay === 'PAID_OUT') x.returned = true;
      return true;
    }
    case 'refunded':
      x.refundedNews = Math.max(x.refundedNews ?? 0, n.body.created);
      // Old news of the one that failed
      if (x.refundFailed && x.failedNews! > x.refundedNews) return true;
      x.refundFailed = false;
      if (held || x.pay === 'REQUIRES_PAYMENT') close();
      else if (x.pay === 'PAID_OUT') x.returned = true;
      return true;
    case 'refund failed':
      x.failedNews = n.body.created;
      // Old news: the money got back another way since
      if (x.refundFailed || x.bankTook || (x.refundedNews ?? 0) > n.body.created) return true;
      x.refundFailed = true;
      x.returned = false;
      return true;
    default:
      return true;
  }
}

/** What the timers do, to every gig that is due. */
const SWEEPS = {
  cancels(m: Model) {
    for (const x of m.gigs) if (openRequest(x) && !x.held && over(m, x.asked, 48)) refundAsked(m, x);
  },
  untaken(m: Model) {
    for (const x of m.gigs) {
      const since = x.openSince ?? x.paidSince;
      if (x.status === 'PENDING' && x.pay === 'PAID' && !x.held && since !== undefined && over(m, since, UNTAKEN_DAYS * 24)) refund(x);
    }
  },
  autopay(m: Model, refunded: Set<number>) {
    for (const x of m.gigs) {
      if (x.status === 'ACCEPTED' && x.disputed === null && !x.held && over(m, x.done, 72)) payHelper(x, refunded.has(x.g));
    }
  },
  judge(m: Model, refunded: Set<number>) {
    for (const x of m.gigs) {
      const due = over(m, x.disputed, 24) || (over(m, x.declined, 24) && x.done === null);
      if (x.status !== 'ACCEPTED' || x.held || x.reviewed || !due) continue;
      const said = m.chat
        .filter((c) => c.g === x.g && c.epoch === x.epoch && (c.from === x.req || c.from === x.helper))
        .map((c) => c.text)
        .join(' ');
      const decision = said.includes('[fake:payout]') ? 'payout' : said.includes('[fake:refund]') ? 'refund' : null;
      const [winner, loser] = decision === 'refund' ? [x.req, x.helper!] : [x.helper!, x.req];
      let settled = true;
      if (decision && !m.blocks.includes(`${winner}>${loser}`)) {
        settled = decision === 'refund' ? refund(x, true) : payHelper(x, refunded.has(x.g));
      }
      // One that failed is tried again
      if (settled) x.reviewed = true;
    }
  },
  mails() {},
};

// ── The world ────────────────────────────────────────────────────────

let a: Harness;
let b: Harness;
let stripe: any;
const pushes: Array<{ to: string; text: string; orderId?: string }> = [];
const mails: Array<{ to: string; subject: string; text: string }> = [];
let mailDown = false;
let month = 0;
const intentOf = new Map<string, string>();

function hookServer(h: Harness) {
  jest.spyOn(h.get(MailService), 'send').mockImplementation(async (to, subject, text) => {
    if (mailDown) throw new Error('mail is down');
    mails.push({ to, subject, text });
  });
  jest.spyOn(h.get(NotificationsService), 'sendToUser').mockImplementation(async (to, _title, text, data) => {
    pushes.push({ to, text, orderId: data?.orderId as string });
    return true as any;
  });
}

/** The stand-in says no where Stripe would. */
function likeStripe(s: any, world: () => World) {
  const no = () => {
    throw stripeError('StripeInvalidRequestError', 'Stripe says no');
  };
  const { cancelPaymentIntent, refundPaymentIntent, reverseTransfer, createPayout } = s;
  s.cancelPaymentIntent = async (pi: string) =>
    ['succeeded', 'processing'].includes(s.paymentIntents.get(pi)?.status) ? no() : cancelPaymentIntent.call(s, pi);
  s.refundPaymentIntent = async (pi: string, orderId: string) => {
    if (!s.usedKeys.has(`refund-${orderId}`)) {
      const w = world();
      if (s.paymentIntents.get(pi)?.status !== 'succeeded' || s.refunds.some((r: any) => r.paymentIntentId === pi && !r.failed)) no();
      if (w.disputesOf(orderId).some((d) => d.status !== 'won')) no();
      const made = await refundPaymentIntent.call(s, pi, orderId);
      w.send('refunded', orderId, { payment_intent: pi, refunded: true });
      return made;
    }
    return refundPaymentIntent.call(s, pi, orderId);
  };
  s.reverseTransfer = async (transferId: string, orderId: string) => {
    const t = s.transfers.find((x: any) => x.id === transferId);
    const before = s.reversals.length;
    if (!s.usedKeys.has(`reversal-${transferId}`)) {
      if (s.reversals.some((r: any) => r.transferId === transferId)) no();
      if ((s.balances.get(t.destination) ?? 0) < t.amount) no();
    }
    const id = await reverseTransfer.call(s, transferId, orderId);
    if (s.reversals.length > before) s.balances.set(t.destination, s.balances.get(t.destination) - t.amount);
    return id;
  };
  s.createPayout = async (account: string, amount: number, key: string) =>
    !s.usedKeys.has(key) && amount > (s.balances.get(account) ?? 0) ? no() : createPayout.call(s, account, amount, key);
}

type Step = { do: string; [k: string]: any };
/** A step made ready: what the model says, and the doing. */
interface Unit {
  /** Returns whether it is allowed. */
  model?: (m: Model) => boolean;
  run: () => Promise<any>;
  /** After it ran, with whether it happened. */
  after?: (happened: boolean) => void | Promise<void>;
  label: string;
  /** The gig it is about, and the news it delivers. */
  g?: number;
  news?: News;
}

const PASSWORD = 'Walking1days';
const FIELDS = ['status', 'pay', 'helper', 'done', 'asked', 'declined', 'disputed', 'held', 'title', 'refundFailed', 'returned'] as const;
const view = (x: Gig) =>
  JSON.stringify(
    FIELDS.map((f) => (['done', 'asked', 'declined', 'disputed'].includes(f) ? (x[f as 'done'] === null ? '-' : f) : x[f])),
  );
const clone = (m: Model): Model => structuredClone(m);

class World {
  model: Model = { hour: 0, gigs: [], people: {}, blocks: [], chat: [] };
  /** The person in each place; deleting and signing up again gives it a new one. */
  seats: string[] = [];
  info: Record<string, { email: string; phone: string; name: string; token: string; acct?: string; pw?: string; changed?: number }> = {};
  news: News[] = [];
  delivered: News[] = [];
  bank = new Map<string, Array<{ id: string; status: 'open' | 'won' | 'lost' }>>();
  forGood = new Map<string, () => void>();
  faulty = false;
  log: string[] = [];
  private serial = 0;
  private joined = 0;

  constructor(readonly tag: string) {}

  disputesOf(orderId: string) {
    return this.bank.get(orderId) ?? [];
  }
  gig(g: number) {
    return this.model.gigs.find((x) => x.g === g);
  }
  byId(id: string) {
    return this.model.gigs.find((x) => x.id === id);
  }
  server(s: number) {
    return s ? b : a;
  }
  send(kind: News['kind'], orderId: string | null, object: any, extra: Partial<News> & { account?: string } = {}) {
    const type = {
      paid: 'payment_intent.succeeded',
      'intent canceled': 'payment_intent.canceled',
      refunded: 'charge.refunded',
      partly: 'charge.refunded',
      'refund failed': 'refund.failed',
      opened: 'charge.dispute.created',
      won: 'charge.dispute.closed',
      lost: 'charge.dispute.closed',
      account: 'account.updated',
      'payout back': 'payout.failed',
    }[kind];
    const { account, ...rest } = extra;
    this.news.push({
      kind,
      g: orderId ? this.byId(orderId)?.g : undefined,
      body: { type, created: Date.now() / 1000 + ++this.serial / 1e5, data: { object }, ...(account && { account }) },
      ...rest,
    });
  }

  async call(s: number, method: string, path: string, who: string | null, body?: unknown, token?: string) {
    const r = await axios.request({
      method,
      url: this.server(s).url + path,
      data: body,
      headers: {
        ...(who && { Authorization: `Bearer ${token ?? this.info[who].token}` }),
        'X-Forwarded-For': `10.${(this.serial >> 8) & 255}.${this.serial++ & 255}.${Math.floor(Math.random() * 250)}`,
      },
      validateStatus: () => true,
    });
    const text = JSON.stringify(r.data ?? '');
    const leak = text.match(/"(password|\w+CodeHash|sessionsValidFrom|\w+Attempts)":|\$2[aby]\$|QueryFailedError|node_modules/);
    if (leak) throw new Error(`${method} ${path} gave away ${leak[0]}`);
    // Contact details are one's own, and nobody else's
    if (who && !path.startsWith('/users/me') && !path.startsWith('/auth/')) {
      for (const [id, i] of Object.entries(this.info)) {
        if (id !== who && (text.includes(i.email) || text.includes(i.phone))) {
          throw new Error(`${method} ${path} showed ${who} someone else's email or phone`);
        }
      }
    }
    if (r.status >= 400 && r.status < 500) {
      const said = r.data?.message;
      const readable = typeof said === 'string' && said.length > 8 && (said.includes(' ') || said === 'Unauthorized');
      if (!readable) throw new Error(`${method} ${path} refused without a readable sentence: ${text}`);
    }
    return { status: r.status, body: r.data };
  }

  async join(seat: number, s = 0, again?: string) {
    const n = ++this.joined;
    const email = again ?? `walk-${this.tag}-${n}@walk.test`;
    const phone = `+1${this.tag.replace(/\D/g, '').slice(-6).padStart(6, '7')}${String(n).padStart(5, '0')}`;
    const name = `Walker ${String.fromCharCode(65 + seat)}`;
    const r = await this.call(s, 'POST', '/auth/register', null, { email, phone, password: PASSWORD, name });
    if (r.status !== 201) throw new Error(`sign-up refused: ${r.status} ${JSON.stringify(r.body)}`);
    const { id } = r.body.user;
    this.info[id] = { email, phone, name, token: r.body.token };
    // On a busy machine the answer comes before the code: the sign-up is not what is tested
    if (!r.body.devVerificationCode) await a.db.query('UPDATE users SET "emailVerified" = true WHERE id = $1', [id]);
    else {
      const verified = await this.call(s, 'POST', '/auth/verify-email', id, { code: r.body.devVerificationCode });
      if (verified.status !== 200) throw new Error(`verifying refused: ${JSON.stringify(verified.body)}`);
    }
    this.seats[seat] = id;
    this.model.people[id] = { id, alive: true, account: false, stored: false, enabled: false };
  }

  // ── Reading what is ──────────────────────────────────────────────

  async truth(): Promise<Map<number, Gig>> {
    const rows = await a.db.query('SELECT * FROM orders');
    const byId = new Map<string, any>(rows.map((r: any) => [r.id, r]));
    const out = new Map<number, Gig>();
    for (const x of this.model.gigs) {
      const r = byId.get(x.id);
      if (!r) throw new Error(`gig ${x.g} is gone`);
      out.set(x.g, {
        ...x,
        status: r.status,
        pay: r.paymentStatus,
        helper: r.helperId,
        done: r.doneAt ? 1 : null,
        asked: r.cancelRequestedAt ? 1 : null,
        declined: r.cancelDeclinedAt ? 1 : null,
        disputed: r.disputedAt ? 1 : null,
        held: !!r.chargebackAt,
        title: r.title,
        refundFailed: !!r.refundFailedAt,
        returned: !!r.returnedAt,
      });
    }
    return out;
  }
  pi(x: Gig) {
    return intentOf.get(x.id);
  }
  refundsAtStripe(x: Gig) {
    const pi = this.pi(x);
    return pi ? stripe.refunds.filter((r: any) => r.paymentIntentId === pi && !r.failed).length : 0;
  }
  sent(x: Gig): number {
    return stripe.transfers.filter((t: any) => t.orderId === x.id).reduce((n: number, t: any) => n + t.amount, 0);
  }
  holds(x: Gig) {
    const back = stripe.reversals
      .filter((r: any) => r.orderId === x.id)
      .reduce((n: number, r: any) => n + stripe.transfers.find((t: any) => t.id === r.transferId).amount, 0);
    return this.sent(x) - back;
  }
  /** Stripe or the bank has told of something that has not reached the server yet. */
  behind(x: Gig) {
    return this.news.some((n) => n.g === x.g && n.kind !== 'intent canceled');
  }

  async intents() {
    for (const r of await a.db.query('SELECT id, "paymentIntentId" FROM orders WHERE "paymentIntentId" IS NOT NULL')) {
      intentOf.set(r.id, r.paymentIntentId);
    }
  }

  // ── Steps ────────────────────────────────────────────────────────

  /** Stripe's word on their payouts changes, and it sends the news. */
  private payoutSetup(who: string, on: boolean) {
    const acct = this.info[who].acct!;
    stripe.accounts.set(acct, { ...stripe.accounts.get(acct), payoutsEnabled: on, manualPayouts: true });
    this.send('account', null, { id: acct, payouts_enabled: on }, { who });
    // Older news arriving later must not turn it back at the stand-in
    stripe.heard.set(acct, { at: this.news[this.news.length - 1].body.created, yes: on });
  }

  private chargeCard(x: Gig) {
    const intent = stripe.paymentIntents.get(this.pi(x));
    if (!intent || intent.status !== 'requires_payment_method') return false;
    intent.status = 'succeeded';
    this.gig(x.g)!.charged = true;
    this.send('paid', x.id, { id: this.pi(x), latest_charge: `ch_${x.id}`, metadata: { orderId: x.id } });
    return true;
  }

  prepare(step: Step): Unit | null {
    const unit = this.ready(step);
    if (unit) unit.g ??= step.g;
    return unit;
  }

  private ready(step: Step): Unit | null {
    const s: number = step.s ?? 0;
    const who = step.p === undefined ? undefined : this.seats[step.p];
    const me = who ? this.model.people[who] : undefined;
    const x = step.g === undefined ? undefined : this.gig(step.g);
    const label = `${step.do}${step.g !== undefined ? ` #${step.g}` : ''}${step.p !== undefined ? ` by ${String.fromCharCode(65 + step.p)}` : ''} (server ${'ab'[s]})`;
    const http = (method: string, path: string, body?: unknown) => this.call(s, method, path, who!, body);
    const gone = (m: Model) => !m.people[who!].alive;

    switch (step.do) {
      case 'post': {
        if (!who) return null;
        let id = '';
        let made: Gig;
        return {
          label: `${label} $${step.reward}`,
          run: async () => {
            const r = await http('POST', '/orders', {
              title: `Gig number ${step.g}`,
              rewardAmount: step.reward,
              latitude: step.lat,
              longitude: step.lng,
            });
            if (r.status < 300) {
              id = r.body.order.id;
              made = {
                g: step.g, id, req: who, cents: Math.round(step.reward * 100), title: `Gig number ${step.g}`,
                lat: step.lat, lng: step.lng, status: 'PENDING', pay: 'REQUIRES_PAYMENT', helper: null,
                done: null, asked: null, declined: null, disputed: null, held: false, open: [], closed: [],
                refundFailed: false, returned: false, reviewed: false, epoch: 0, charged: false, intent: false, ghostPaid: false,
              };
              this.model.gigs.push(made);
            }
            return r;
          },
          model: (m) => !gone(m) && mayPost(m, who),
          after: async (ok) => {
            if (!ok || !step.paid) return;
            const sheet = await this.call(s, 'POST', `/payments/orders/${id}/payment-sheet`, who, {});
            if (sheet.status === 200) {
              intentOf.set(id, sheet.body.paymentIntentClientSecret.split('_secret')[0]);
              this.gig(step.g)!.intent = true;
              this.chargeCard(this.gig(step.g)!);
              if (step.now) await this.deliver(this.news.length - 1, s);
            } else if (!this.forGood.size && !this.faulty) {
              throw new Error(`paying a new gig was refused: ${sheet.status} ${sheet.body.message}`);
            }
          },
        };
      }
      case 'pay': {
        if (!x || !who) return null;
        return {
          label,
          model: (m) => !gone(m) && TAPS.pay(m, m.gigs.find((y) => y.g === x.g)!, who, ''),
          run: () => http('POST', `/payments/orders/${x.id}/payment-sheet`, {}),
          after: async () => {
            await this.intents();
          },
        };
      }
      case 'card': {
        // The requester's card goes through in the payment sheet
        if (!x || !this.pi(x) || x.charged || stripe.paymentIntents.get(this.pi(x))?.status !== 'requires_payment_method') return null;
        return { label, run: async () => void this.chargeCard(x) };
      }
      case 'accept':
      case 'complete':
      case 'cancel':
      case 'approve':
      case 'decline':
      case 'done':
      case 'dispute':
      case 'edit': {
        if (!x || !who) return null;
        const path = {
          accept: 'accept', complete: 'complete', cancel: 'cancel', done: 'mark-done', dispute: 'dispute',
          approve: 'cancel-request/approve', decline: 'cancel-request/decline', edit: '',
        }[step.do]!;
        return {
          label,
          model: (m) => {
            if (gone(m)) return false;
            const y = m.gigs.find((g) => g.g === x.g)!;
            if (step.do === 'complete' && this.refundsAtStripe(x) && !y.ghostPaid) return false;
            const retry = y.status === 'ACCEPTED' && y.helper === who;
            if (step.seen !== undefined && step.seen !== y.title && !retry) return false;
            return TAPS[step.do](m, y, who, step.title);
          },
          run: async () => {
            // Their page is open, and shows who helps now
            if (step.do === 'complete') await http('GET', `/orders/${x.id}`);
            return step.do === 'edit'
              ? http('PUT', `/orders/${x.id}`, { title: step.title })
              : http('POST', `/orders/${x.id}/${path}`, step.seen === undefined ? {} : { title: step.seen });
          },
        };
      }
      case 'chat': {
        if (!x || !who) return null;
        return {
          label: `${label} "${step.text}"`,
          model: (m) => {
            const y = m.gigs.find((g) => g.g === x.g)!;
            const other = who === y.req ? y.helper : y.req;
            if (gone(m) || (who !== y.req && who !== y.helper) || !other) return false;
            if (blocked(m, who, other) || !m.people[other].alive || y.status === 'CANCELLED') return false;
            m.chat.push({ g: y.g, from: who, text: step.text, epoch: y.epoch });
            return true;
          },
          run: () => this.chat(s, who, x, step.text),
        };
      }
      case 'block':
      case 'unblock': {
        const other = this.seats[step.q];
        if (!who || !other || other === who) return null;
        const key = `${who}>${other}`;
        return {
          label: `${label} ${String.fromCharCode(65 + step.q)}`,
          model: (m) => {
            if (gone(m)) return false;
            m.blocks = m.blocks.filter((k) => k !== key);
            if (step.do === 'block') m.blocks.push(key);
            return true;
          },
          run: () => http(step.do === 'block' ? 'POST' : 'DELETE', `/users/${other}/block`),
        };
      }
      case 'report': {
        const other = this.seats[step.q];
        if (!who || !other) return null;
        const body = x ? { orderId: x.id, reason: 'SCAM' } : { reportedUserId: other, reason: 'HARASSMENT' };
        return {
          label,
          model: (m) => !gone(m) && (!!x || other !== who),
          run: () => http('POST', '/reports', body),
        };
      }
      case 'delete': {
        if (!who) return null;
        return {
          label,
          model: (m) => {
            const open = m.gigs.some(
              (g) => (g.req === who && ['PENDING', 'ACCEPTED'].includes(g.status)) || (g.helper === who && g.status === 'ACCEPTED'),
            );
            if (gone(m) || open) return false;
            Object.assign(m.people[who], { alive: false });
            return true;
          },
          run: () => http('DELETE', '/users/me'),
        };
      }
      case 'signup': {
        if (!who || me!.alive) return null;
        // Deleting frees the address: they can come back with it
        return {
          label,
          run: async () => {
            const was = mailDown;
            mailDown = false; // without the code they cannot go on
            await this.join(step.p, s, step.sameEmail ? this.info[who].email : undefined);
            mailDown = was;
          },
        };
      }
      case 'password': {
        if (!who) return null;
        const old = this.info[who].token;
        return {
          label,
          model: (m) => !gone(m),
          run: async () => {
            const r = await http('PATCH', '/users/me', { currentPassword: this.info[who].pw ?? PASSWORD, newPassword: `${PASSWORD}${step.n}` });
            if (r.status === 200) {
              // A login dated by another change in this same second survives it (logins only know seconds).
              // People are not that quick, so only a change that follows at a human pace is checked.
              const quick = Date.now() - (this.info[who].changed ?? 0) < 2000;
              Object.assign(this.info[who], { token: r.body.token, pw: `${PASSWORD}${step.n}`, changed: Date.now() });
              if (quick) return r;
              const stale = await this.call(s ? 0 : 1, 'GET', '/orders/my-orders', who, undefined, old);
              if (stale.status !== 401) throw new Error(`the login from before the password change still works: ${stale.status}`);
            }
            return r;
          },
        };
      }
      case 'onboard': {
        if (!who) return null;
        return {
          label: `${label}${step.finish ? ', finished' : ''}`,
          model: (m) => {
            if (gone(m)) return false;
            m.people[who].account = true;
            return true;
          },
          run: () => http('POST', '/payments/connect/onboard', {}),
          after: async (ok) => {
            const [{ stripeAccountId: acct }] = await a.db.query('SELECT "stripeAccountId" FROM users WHERE id = $1', [who]);
            if (!acct) return;
            this.info[who].acct = acct;
            this.model.people[who].account = true;
            if (!ok || !step.finish) return;
            this.model.people[who].enabled = true;
            this.payoutSetup(who, true);
          },
        };
      }
      case 'withdraw': {
        if (!me?.account || !me.enabled) return null;
        return {
          label,
          run: async () => {
            this.model.people[who!].enabled = false;
            this.payoutSetup(who!, false);
          },
        };
      }
      case 'time':
        return {
          label: `${step.hours}h pass`,
          run: async () => {
            const columns = ['acceptedAt', 'doneAt', 'disputedAt', 'cancelRequestedAt', 'cancelDeclinedAt', 'aiClaimedAt', 'aiReviewedAt', 'paidAt', 'reopenedAt', 'paidCancelAt'];
            await a.db.query(
              `UPDATE orders SET ${columns.map((c) => `"${c}" = "${c}" - make_interval(hours => $1)`).join(', ')}`,
              [step.hours],
            );
            await a.db.query(`UPDATE chat_messages SET "createdAt" = "createdAt" - make_interval(hours => $1)`, [step.hours]);
            await a.db.query(`UPDATE team_notices SET "createdAt" = "createdAt" - make_interval(hours => $1)`, [step.hours]);
            this.model.hour += step.hours;
            // Stripe forgets idempotency keys after a day
            if (step.hours > 24) stripe.usedKeys.clear();
          },
        };
      case 'sweep': {
        const kind = step.kind as keyof typeof SWEEPS;
        const o = () => this.server(s).orders;
        const refunded = () => new Set(this.model.gigs.filter((g) => this.refundsAtStripe(g)).map((g) => g.g));
        return {
          label: `sweep ${kind} (server ${'ab'[s]})`,
          model: (m) => (SWEEPS[kind](m, refunded()), true),
          run: async () => {
            if (kind === 'cancels') await o().expireCancelRequests();
            if (kind === 'autopay') await o().payUnansweredOrders();
            if (kind === 'judge') await o().settleDisputes();
            if (kind === 'untaken') await o().refundUntakenGigs();
            if (kind === 'mails') await o().retryTeamMails();
          },
        };
      }
      case 'script': {
        if (!x) return null;
        return {
          label: `team ${step.outcome} #${x.g} (server ${'ab'[s]})`,
          model: (m) => {
            const y = m.gigs.find((g) => g.g === x.g)!;
            if (y.status !== 'ACCEPTED' || (y.declined === null && y.disputed === null)) return false;
            return step.outcome === 'refund' ? refund(y, true) : payHelper(y, this.refundsAtStripe(x) > 0);
          },
          run: () =>
            this.server(s)
              .orders.resolveDispute(x.id, step.outcome)
              .then(
                () => ({ status: 200 }),
                (e) => ({ status: e.status ?? 500, body: { message: e.message } }),
              ),
        };
      }
      case 'payday': {
        const m = step.month;
        return {
          label: `payday (server ${'ab'[s]})`,
          run: async () => {
            const o = this.server(s).orders as any;
            o.payoutsDoneFor = null;
            await o.monthlyHelperPayouts(new Date(Date.UTC(2200 + Math.floor(m / 12), m % 12, step.day ?? 1, 10)));
          },
        };
      }
      case 'bank': {
        if (!x || !x.charged) return null;
        const pi = this.pi(x)!;
        const mine = this.disputesOf(x.id);
        const open = mine.filter((d) => d.status === 'open');
        const lost = mine.some((d) => d.status === 'lost');
        const clear = !this.refundsAtStripe(x) && !open.length && !lost;
        const dispute = (kind: 'opened' | 'won' | 'lost', id: string) =>
          this.send(kind, x.id, { id, payment_intent: pi, status: kind === 'opened' ? 'needs_response' : kind }, { d: id });
        let what: (() => void) | null = null;
        if (step.what === 'open' && !this.refundsAtStripe(x) && !lost && mine.length < 2) {
          what = () => {
            const id = `dp_${mine.length}_${x.id}`;
            this.bank.set(x.id, [...mine, { id, status: 'open' }]);
            dispute('opened', id);
          };
        }
        if ((step.what === 'won' || step.what === 'lost') && open.length) {
          what = () => {
            open[0].status = step.what;
            dispute(step.what, open[0].id);
          };
        }
        if (step.what === 'refund' && clear) {
          what = () => {
            stripe.refunds.push({ id: `re_dash_${x.id}`, paymentIntentId: pi, orderId: 'dashboard' });
            this.send('refunded', x.id, { payment_intent: pi, refunded: true });
          };
        }
        if (step.what === 'partly' && clear) {
          what = () => this.send('partly', x.id, { payment_intent: pi, refunded: false });
        }
        const theirs = stripe.refunds.filter((f: any) => f.paymentIntentId === pi);
        if (step.what === 'refund failed' && theirs.length === 1 && !theirs[0].failed && !mine.length) {
          what = () => {
            theirs[0].failed = true;
            this.send('refund failed', x.id, { id: `re_${x.id}`, payment_intent: pi, status: 'failed' });
          };
        }
        return what && { label: `bank: ${step.what} #${x.g}`, run: async () => what!() };
      }
      case 'bounce': {
        // Their bank sends a payout back
        const acct = who && this.info[who].acct;
        const payout = acct && stripe.payouts.find((p: any) => p.accountId === acct && !p.bounced);
        if (!payout) return null;
        return {
          label,
          run: async () => {
            payout.bounced = true;
            stripe.balances.set(acct, (stripe.balances.get(acct) ?? 0) + payout.amount);
            this.send('payout back', null, { id: `po_${payout.key}`, amount: payout.amount }, { account: acct } as any);
          },
        };
      }
      case 'news': {
        const from = step.again ? this.delivered : this.news;
        if (!from.length) return null;
        const i = step.i % from.length;
        const n = step.again ? from[i] : from.splice(i, 1)[0];
        return this.newsUnit(n, s);
      }
      default:
        return null;
    }
  }

  newsUnit(n: News, s: number): Unit {
    return {
      g: n.g,
      label: `Stripe: ${n.kind}${n.g !== undefined ? ` #${n.g}` : ''} (server ${'ab'[s]})`,
      model: (m) => hear(m, n),
      run: async () => {
        const r = await axios.post(`${this.server(s).url}/payments/webhook`, n.body, { validateStatus: () => true });
        return { status: r.status, body: r.data };
      },
      after: async () => undefined,
      news: n,
    };
  }
  /** Not taken: Stripe keeps it. */
  settleNews(unit: any, status: number) {
    const n: News | undefined = unit.news;
    if (!n) return;
    if (status < 300) {
      if (!this.delivered.includes(n)) this.delivered.push(n);
    } else if (!this.news.includes(n) && !this.delivered.includes(n)) this.news.push(n);
  }
  async deliver(i: number, s: number) {
    const unit = this.prepare({ do: 'news', i, s })!;
    await this.one(unit, false);
  }

  async chat(s: number, who: string, x: Gig, text: string) {
    const open = (token: string) =>
      new Promise<ReturnType<typeof io>>((resolve, reject) => {
        const socket = io(`${this.server(s).url}/chat`, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
        socket.once('connect', () => resolve(socket));
        socket.once('connect_error', reject);
      });
    const alive = this.seats.filter((id) => this.model.people[id].alive);
    const sockets = await Promise.all(alive.map((id) => open(this.info[id].token)));
    const heard: string[] = [];
    try {
      await Promise.all(
        sockets.map((socket, i) => {
          socket.on('new_message', () => heard.push(alive[i]));
          return socket.timeout(20000).emitWithAck('join_chat', { orderId: x.id });
        }),
      );
      let answer: any;
      const mine = sockets[alive.indexOf(who)];
      if (!mine) return { status: 401, body: { message: 'Unauthorized' } };
      answer = await mine.timeout(20000).emitWithAck('send_message', { orderId: x.id, message: text });
      await new Promise((r) => setTimeout(r, 15));
      const [row] = await a.db.query('SELECT "requesterId" AS r, "helperId" AS h FROM orders WHERE id = $1', [x.id]);
      const wrong = heard.filter((id) => id !== row.r && id !== row.h);
      if (wrong.length) throw new Error(`a chat message was heard by someone outside the gig`);
      if (answer.error && /internal|query|relation/i.test(answer.error)) throw new Error(`chat answered ${answer.error}`);
      return { status: answer.success ? 200 : 400, body: { message: answer.error } };
    } finally {
      sockets.forEach((socket) => socket.disconnect());
    }
  }

  // ── Doing a step and checking it ─────────────────────────────────

  /** Brings the model's idea of Stripe's side up to date. */
  private ghosts() {
    for (const x of this.model.gigs) x.ghostPaid = x.pay === 'PAID' && this.sent(x) > 0;
  }
  private adopt(seen: Map<number, Gig>, models: Model[]) {
    // Take the model that matches, for the times and what the rows don't show
    const best = models.reduce((p, m) => (this.score(m, seen) > this.score(p, seen) ? m : p));
    this.model.chat = best.chat;
    this.model.blocks = best.blocks;
    this.model.people = best.people;
    this.model.gigs = this.model.gigs.map((old) => {
      const real = seen.get(old.g)!;
      const found = models.map((m) => m.gigs.find((y) => y.g === old.g)!).find((y) => y && view(y) === view(real));
      const { refundedNews, failedNews, bankTook } = best.gigs.find((y) => y.g === old.g) ?? old;
      return { ...(found ?? old), refundedNews, failedNews, bankTook, charged: old.charged, intent: old.intent || !!this.pi(old) };
    });
  }
  private score(m: Model, seen: Map<number, Gig>) {
    return m.gigs.filter((g) => view(g) === view(seen.get(g.g)!)).length;
  }
  private differences(seen: Map<number, Gig>, allowed: (g: number) => Model[]) {
    const out: string[] = [];
    for (const [g, real] of seen) {
      const views = allowed(g).map((m) => view(m.gigs.find((y) => y.g === g)!));
      if (!views.includes(view(real))) out.push(`gig #${g}: server ${view(real)}, model ${[...new Set(views)].join(' or ')} [${FIELDS}]`);
    }
    return out;
  }

  /** `faulty`: something is broken on purpose, so it may or may not happen. */
  async one(unit: Unit, faulty: boolean) {
    this.ghosts();
    const before = clone(this.model);
    const lenient = faulty || this.forGood.size > 0;
    // Stripe or the bank is ahead of the server about these: either answer will do
    const behind = new Set(this.model.gigs.filter((x) => this.behind(x)).map((x) => x.g));
    this.faulty = faulty;
    let r: any;
    try {
      r = await unit.run();
    } catch (error) {
      if (!faulty && !this.forGood.size) throw error;
      r = { status: 500, body: { message: error.message } };
    }
    await this.intents();
    const after = clone(this.model);
    // `run` may have added to the model (a new gig, a new person)
    for (const x of this.model.gigs) if (!before.gigs.some((y) => y.g === x.g)) before.gigs.push(structuredClone(x));
    for (const [id, p] of Object.entries(this.model.people)) before.people[id] ??= structuredClone(p);
    for (const x of after.gigs) x.doneAfterAll = false;
    const ok = unit.model ? unit.model(after) : true;
    const changed = ok || after.gigs.some((x) => x.doneAfterAll);
    const status = r?.status ?? (ok ? 200 : 400);
    const real = await this.truth();
    const said = r?.body?.message ?? '';
    this.log.push(`${this.log.length + 1}. [${this.model.hour}h] ${unit.label}${r ? ` -> ${status}${status >= 300 ? ` ${said}` : ''}` : ''}`);
    this.settleNews(unit, status);

    const aboutBehind = unit.g !== undefined && behind.has(unit.g);
    const fail = (why: string) => {
      throw new Error(`${why}${behind.size ? ` (news pending for #${[...behind]})` : ''}`);
    };
    if (r?.status && !lenient) {
      // Stripe refusing what the bank or a dashboard refund rules out is an error page until its news is in
      if (status >= 500 && !aboutBehind) fail(`${unit.label}: the server broke (${status} ${said})`);
      if (!aboutBehind && ok !== status < 300) fail(`${unit.label}: should be ${ok ? 'allowed' : 'refused'}, was ${status} ${said}`);
    }
    const either = (g: number) => lenient || behind.has(g);
    const wrong = !unit.model
      ? this.differences(real, () => [this.model])
      : this.differences(real, (g) => (either(g) ? [after, before] : [changed ? after : before]));
    if (wrong.length) fail(`${unit.label} -> ${status}:\n  ${wrong.join('\n  ')}`);
    // What the rows don't show (who can be paid, chat, blocks) follows the answer
    if (unit.model) this.adopt(real, changed && (!ok || status < 300) ? [after, before] : [before, after]);
    await unit.after?.(status < 300);
    return status;
  }

  /** Time only passes between steps, so this is as exact as the hours are. */
  private noteHours() {
    for (const x of this.model.gigs) if (x.pay === 'PAID') x.paidSince ??= this.model.hour;
  }

  /** Two at the same instant: it must look like one after the other. */
  async both(x: Unit, y: Unit) {
    this.ghosts();
    const before = clone(this.model);
    const behind = new Set(this.model.gigs.filter((g) => this.behind(g)).map((g) => g.g));
    const unsure = this.forGood.size > 0 || [x, y].some((u) => u.g !== undefined && behind.has(u.g));
    const orders = [
      [x, y],
      [y, x],
    ].map(([p, q]) => {
      const m = clone(before);
      const first = p.model ? p.model(m) : true;
      const second = q.model ? q.model(m) : true;
      return { m, ok: p === x ? [first, second] : [second, first] };
    });
    const results = await Promise.allSettled([x.run(), y.run()]);
    await this.intents();
    const status = results.map((r, i) => {
      if (r.status === 'rejected') {
        if (!unsure) throw r.reason;
        return 500;
      }
      return r.value?.status ?? (orders[0].ok[i] ? 200 : 400);
    });
    const real = await this.truth();
    this.log.push(`${this.log.length + 1}. [${this.model.hour}h] AT ONCE: ${x.label} -> ${status[0]} | ${y.label} -> ${status[1]}`);
    this.settleNews(x, status[0]);
    this.settleNews(y, status[1]);
    const singles = [x, y].map((u) => {
      const m = clone(before);
      u.model?.(m);
      return m;
    });
    const every = [...orders.map((o) => o.m), ...singles, before];
    // Gigs the server is behind on may have gone any of these ways
    const allowedFor = (m: Model[]) => (g: number) => (this.forGood.size || behind.has(g) ? every : m);
    if (!unsure) {
      if (status.some((s) => s >= 500)) throw new Error(`at once: the server broke (${status})`);
      const fits = orders.filter(
        (o) => !this.differences(real, allowedFor([o.m])).length && [x, y].every((u, i) => !u.model || o.ok[i] === status[i] < 300),
      );
      if (!fits.length) {
        const why = orders.map((o) => `[${o.ok}] ${this.differences(real, allowedFor([o.m])).join('; ')}`).join('\n  or ');
        throw new Error(`at once: ${x.label} / ${y.label} -> ${status}, no order of the two gives that:\n  ${why}`);
      }
      this.adopt(real, [fits[0].m]);
    } else {
      const wrong = this.differences(real, () => every);
      if (wrong.length) throw new Error(`at once (something pending):\n  ${wrong.join('\n  ')}`);
      const happened = clone(before);
      [x, y].forEach((u, i) => status[i] < 300 && u.model?.(happened));
      this.adopt(real, [happened, ...every]);
    }
    await x.after?.(status[0] < 300);
    await y.after?.(status[1] < 300);
  }

  async apply(step: Step) {
    this.noteHours();
    if (step.do === 'both') {
      const x = this.prepare(step.x);
      const y = this.prepare(step.y);
      if (x && y) await this.both(x, y);
      else if (x || y) await this.one((x || y)!, false);
      return;
    }
    if (step.do === 'fault') {
      const unit = this.prepare(step.inner);
      if (!unit) return;
      const real = stripe[step.method];
      let hit = false;
      stripe[step.method] = async (...args: any[]) => {
        if (step.kind === 'good') throw stripeError('StripeInvalidRequestError', 'Stripe refuses');
        if (hit) return real.apply(stripe, args);
        hit = true;
        if (step.kind === 'after') await real.apply(stripe, args);
        throw stripeError(step.kind === 'after' ? 'StripeConnectionError' : 'StripeAPIError', 'Stripe did not answer');
      };
      const restore = () => (stripe[step.method] = real);
      this.log.push(`${this.log.length + 1}. FAULT ${step.method} fails ${step.kind === 'good' ? 'for good' : step.kind + ' doing it'}`);
      // For good: broken until a 'mend' step
      if (step.kind === 'good' && !this.forGood.has(step.method)) {
        this.forGood.set(step.method, () => {
          restore();
          this.forGood.delete(step.method);
        });
        await this.one(unit, true);
        return;
      }
      try {
        await this.one(unit, true);
      } finally {
        restore();
      }
      return;
    }
    if (step.do === 'mend') {
      [...this.forGood.values()].reverse().forEach((mend) => mend());
      this.log.push(`${this.log.length + 1}. Stripe is mended`);
      return;
    }
    if (step.do === 'mail') {
      mailDown = step.down;
      this.log.push(`${this.log.length + 1}. mail ${step.down ? 'goes down' : 'is back'}`);
      return;
    }
    if (step.do === 'restart') {
      const other = step.s ? a : b;
      await (step.s ? b : a).stop();
      const fresh = await secondServer(other);
      hookServer(fresh);
      if (step.s) b = fresh;
      else a = fresh;
      this.log.push(`${this.log.length + 1}. server ${'ab'[step.s]} restarts`);
      return;
    }
    const unit = this.prepare(step);
    if (unit) await this.one(unit, false);
  }

  // ── Who sees what ────────────────────────────────────────────────

  async look(seat: number, s: number) {
    const who = this.seats[seat];
    const m = this.model;
    const me = String.fromCharCode(65 + seat);
    if (!m.people[who].alive) {
      const r = await this.call(s, 'GET', '/orders/my-orders', who);
      if (r.status !== 401) throw new Error(`${me} deleted the account and still gets ${r.status}`);
      return;
    }
    const get = async (path: string) => this.call(s, 'GET', path, who);
    const open = m.gigs.filter((x) => x.status === 'PENDING' && x.pay === 'PAID');
    const visible = open.filter((x) => x.req !== who && !blocked(m, x.req, who));
    const nearby = await get('/orders/nearby?latitude=40.8&longitude=-73.9&radius=50000');
    const listed = nearby.body.orders.map((o: any) => this.byId(o.id)?.g).sort();
    const should = visible.map((x) => x.g).sort();
    if (JSON.stringify(listed) !== JSON.stringify(should)) throw new Error(`${me}'s nearby list is ${listed}, should be ${should}`);
    const spotOnly = (o: any, x: Gig, where: string) => {
      const spot = publicSpot({ latitude: x.lat, longitude: x.lng });
      if (Number(o.latitude) !== spot.latitude || Number(o.longitude) !== spot.longitude) {
        throw new Error(`${me} sees where gig #${x.g} exactly is in ${where}: ${o.latitude}, ${o.longitude}`);
      }
    };
    for (const o of nearby.body.orders) spotOnly(o, this.byId(o.id)!, 'the list');

    for (const x of m.gigs) {
      const mine = x.req === who || x.helper === who;
      const r = await get(`/orders/${x.id}`);
      const expected = mine || visible.includes(x) ? 200 : 404;
      if (r.status !== expected) throw new Error(`${me} opening gig #${x.g} got ${r.status}, should be ${expected}`);
      if (r.status === 200) {
        const o = r.body.order;
        if (o.status !== x.status || o.paymentStatus !== x.pay || o.title !== x.title) {
          throw new Error(`${me} opening gig #${x.g} sees ${o.status}/${o.paymentStatus}, should be ${x.status}/${x.pay}`);
        }
        if (!mine) spotOnly(o, x, 'its page');
        if (x.req === who) {
          const wrote = m.chat.filter((c) => c.g === x.g).map((c) => c.from);
          const earlier = [...new Set([...wrote, ...(x.past ?? []).filter((p) => m.people[p].alive)])].filter((p) => p !== x.req && p !== x.helper);
          const listed = (o.earlierHelpers ?? []).map((u: any) => u.id);
          if (JSON.stringify(listed.sort()) !== JSON.stringify(earlier.sort())) {
            throw new Error(`${me}'s page of gig #${x.g} lists the wrong earlier helpers`);
          }
        }
      }
      const chat = await get(`/chat/${x.id}/messages`);
      if (!mine) {
        if (chat.status !== 403) throw new Error(`${me} reads the chat of gig #${x.g}: ${chat.status}`);
        continue;
      }
      const texts = chat.body.messages.map((c: any) => c.message);
      const theirs = m.chat.filter((c) => c.g === x.g && (who === x.req || c.epoch === x.epoch)).map((c) => c.text);
      if (JSON.stringify(texts) !== JSON.stringify(theirs)) {
        throw new Error(`${me} reads ${JSON.stringify(texts)} in gig #${x.g}, should read ${JSON.stringify(theirs)}`);
      }
    }

    const { body } = await get('/orders/my-orders');
    const got = body.orders.map((o: any) => this.byId(o.id)?.g).sort();
    const mineAll = m.gigs.filter((x) => x.req === who || x.helper === who).map((x) => x.g).sort();
    if (JSON.stringify(got) !== JSON.stringify(mineAll)) throw new Error(`${me}'s own gigs are ${got}, should be ${mineAll}`);
    // The wallet agrees with what Stripe did
    for (const x of m.gigs) {
      // (Money moved with its answer lost shows once somebody acts again)
      const unheard = x.pay === 'PAID' && (this.holds(x) > 0 || this.refundsAtStripe(x) > 0);
      if ((x.req !== who && x.helper !== who) || this.behind(x) || unheard || x.refundFailed) continue;
      const net = paymentsFromOrders(body.orders, who, 15)
        .filter((l) => l.orderId === x.id)
        .reduce((n, l) => n + Math.round(l.amount * 100) * (l.toUserId === who ? 1 : -1), 0);
      const lost = this.disputesOf(x.id).some((d) => d.status === 'lost');
      const back = this.refundsAtStripe(x) > 0 || lost;
      const expected = x.req === who ? (x.charged && !back ? -x.cents : 0) : this.holds(x);
      if (net !== expected) {
        throw new Error(`${me}'s wallet shows ${net} for gig #${x.g} (${x.status}/${x.pay}), Stripe says ${expected}`);
      }
    }
    const blocks = await get('/users/me/blocks');
    const mineBlocked = m.blocks.filter((k) => k.startsWith(`${who}>`)).map((k) => k.split('>')[1]);
    if (JSON.stringify(blocks.body.blocks.map((u: any) => u.id).sort()) !== JSON.stringify(mineBlocked.sort())) {
      throw new Error(`${me}'s list of blocked people is wrong`);
    }
  }
}

// ── Choosing what happens next ───────────────────────────────────────

const METHODS = [
  'createPaymentIntent', 'getPaymentIntent', 'cancelPaymentIntent', 'refundPaymentIntent', 'findRefund', 'isRefunded',
  'createTransfer', 'findTransfer', 'reverseTransfer', 'findReversal', 'setManualPayouts', 'getAccountStatus',
  'hasPayout', 'createPayout', 'getAvailableBalanceCents',
];

function choose(w: World, r: ReturnType<typeof random>, gigs: { n: number }, depth = 0): Step {
  const s = r.int(2);
  const seats = w.seats.map((_, i) => i);
  const seatOf = (id: string | null) => w.seats.indexOf(id!);
  const list: Array<[number, () => Step]> = [];
  const add = (weight: number, make: () => Step) => list.push([weight, make]);
  const somebody = () => r.int(w.seats.length);
  const lat = () => Number((40.8 + (r.next() - 0.5) * 0.008).toFixed(7));
  const lng = () => Number((-73.9 + (r.next() - 0.5) * 0.008).toFixed(7));
  const open = w.model.gigs.filter((x) => x.status === 'PENDING' || x.status === 'ACCEPTED');
  const some = w.model.gigs.length;

  add(open.length < 4 ? 5 : 1, () => ({
    do: 'post', g: gigs.n++, p: somebody(), s, reward: r.next() < 0.3 ? (1000 + r.int(19000)) / 100 : 10 + r.int(90),
    lat: lat(), lng: lng(), paid: r.next() < 0.9, now: r.next() < 0.75,
  }));
  // Paid, cancelled, and right away another one
  for (const x of w.model.gigs) {
    if (x.paidCancel === undefined || w.model.hour - x.paidCancel > 24 || seatOf(x.req) < 0) continue;
    add(2, () => ({ do: 'post', g: gigs.n++, p: seatOf(x.req), s, reward: 10 + r.int(90), lat: lat(), lng: lng(), paid: true, now: true }));
  }

  for (const x of w.model.gigs) {
    const live = x.status === 'PENDING' || x.status === 'ACCEPTED';
    const req = seatOf(x.req);
    const helper = seatOf(x.helper);
    const tap = (weight: number, what: string, p: number, extra: object = {}) => {
      if (p >= 0) add(weight, () => ({ do: what, g: x.g, p, s, ...extra }));
    };
    if (x.pay === 'REQUIRES_PAYMENT' && live) {
      tap(2, 'pay', req);
      add(2, () => ({ do: 'card', g: x.g }));
    }
    if (x.status === 'PENDING') {
      if (x.pay === 'PAID') tap(5, 'accept', somebody());
      tap(0.5, 'cancel', req);
      tap(0.4, 'edit', req, { title: `Changed ${r.int(1000)}` });
    }
    if (x.status === 'ACCEPTED') {
      tap(1.5, 'done', helper);
      tap(1, 'complete', req);
      tap(0.7, 'cancel', req);
      tap(0.6, 'cancel', helper);
      tap(x.asked !== null ? 1.5 : 0.1, 'approve', helper);
      tap(x.asked !== null ? 1.5 : 0.1, 'decline', helper);
      tap(x.done !== null ? 2.5 : 0.1, 'dispute', req);
      tap(x.disputed !== null || x.declined !== null ? 3 : 1, 'chat', r.next() < 0.5 ? req : helper, {
        text: `${x.disputed !== null || x.declined !== null ? r.of(['[fake:payout] ', '[fake:refund] ', '']) : ''}note ${r.int(10000)}`,
      });
      if (x.disputed !== null || x.declined !== null) {
        add(1, () => ({ do: 'script', g: x.g, outcome: r.of(['refund', 'payout']), s }));
      }
    }
    // Anybody may try anything, on any gig
    const anyone = () => ({
      do: r.of(['accept', 'complete', 'cancel', 'approve', 'decline', 'done', 'dispute', 'edit', 'pay', 'chat']),
      g: x.g, p: somebody(), s, title: `Hijacked ${r.int(1000)}`, text: `hello ${r.int(10000)}`,
    });
    add(1.5 / some, anyone);
    if (x.status === 'PENDING' && x.pay === 'PAID') {
      add(0.6, () => ({ do: 'accept', g: x.g, p: somebody(), s, seen: r.next() < 0.5 ? x.title : 'What it said before' }));
    }
    if (x.charged) {
      add((live ? 1.6 : 2) / Math.sqrt(some), () => ({
        do: 'bank', g: x.g, what: r.of(['open', 'open', 'won', 'lost', 'won', 'refund', 'partly', 'refund failed']),
      }));
    }
    if (w.disputesOf(x.id).some((d) => d.status === 'open')) add(2, () => ({ do: 'bank', g: x.g, what: r.of(['won', 'lost']) }));
  }

  if (w.news.length) add(12, () => ({ do: 'news', i: r.int(1000), s }));
  if (w.delivered.length) add(1.5, () => ({ do: 'news', i: r.int(1000), s, again: true }));
  add(4, () => ({ do: 'time', hours: r.of([1, 23, 25, 47, 49, 71, 73, 192, 360]) }));
  add(4, () => ({ do: 'sweep', kind: r.of(['cancels', 'autopay', 'judge', 'untaken', 'mails']), s }));
  add(0.8, () => ({ do: 'payday', month: month++, s, day: r.of([1, 1, 2]) }));
  add(0.8, () => ({ do: 'block', p: somebody(), q: somebody(), s }));
  add(0.6, () => ({ do: 'unblock', p: somebody(), q: somebody(), s }));
  add(0.4, () => ({ do: 'report', p: somebody(), q: somebody(), s, ...(some && r.next() < 0.5 && { g: r.of(w.model.gigs).g }) }));
  add(0.7, () => ({ do: 'password', p: somebody(), n: r.int(1000), s }));
  for (const p of seats) {
    const me = w.model.people[w.seats[p]];
    if (!me.alive) {
      add(1.5, () => ({ do: 'signup', p, s, sameEmail: r.next() < 0.5 }));
      continue;
    }
    add(me.enabled ? 0.04 : 0.6, () => ({ do: 'onboard', p, s, finish: r.next() < 0.8 }));
    if (me.enabled) add(0.08, () => ({ do: 'withdraw', p }));
    const busy = w.model.gigs.some((x) => (x.req === me.id || x.helper === me.id) && (x.status === 'PENDING' || x.status === 'ACCEPTED'));
    add(busy ? 0.02 : 0.15, () => ({ do: 'delete', p, s }));
    if (me.account) add(0.15, () => ({ do: 'bounce', p }));
  }
  if (depth === 0) {
    const inner = () => choose(w, r, gigs, 1);
    const PAIRABLE = ['accept', 'complete', 'cancel', 'approve', 'decline', 'done', 'dispute', 'edit', 'news', 'sweep', 'script', 'delete'];
    const pairable = () => {
      for (;;) {
        const step = inner();
        if (PAIRABLE.includes(step.do)) return step;
      }
    };
    if (some) {
      add(6, () => {
        const x = pairable();
        const sameGig = () => {
          for (let i = 0; i < 12; i++) {
            const y = pairable();
            if (y.g === x.g || x.g === undefined) return y;
          }
          return pairable();
        };
        const y = x.do !== 'news' && r.next() < 0.2 ? { ...x } : sameGig();
        return { do: 'both', x: { ...x, s: 0 }, y: { ...y, s: 1, ...(y.do === 'news' && { i: r.int(1000) }) } };
      });
      add(8, () => ({ do: 'fault', method: r.of(METHODS), kind: r.of(['before', 'after', 'after', 'before', 'good']), inner: inner() }));
    }
    if (w.forGood.size) add(8, () => ({ do: 'mend' }));
    add(0.8, () => ({ do: 'mail', down: !mailDown }));
    add(0.6, () => ({ do: 'restart', s }));
  }
  let pick = r.next() * list.reduce((sum, [n]) => sum + n, 0);
  return list.find(([n]) => (pick -= n) < 0)![1]();
}

// ── The end of the days ──────────────────────────────────────────────

/** Everything is repaired and runs its course, then the books are counted. */
async function settle(w: World) {
  await w.apply({ do: 'mend' });
  await w.apply({ do: 'mail', down: false });
  const all = async () => {
    for (let i = 0; w.news.length; i++) {
      if (i > 200) throw new Error(`never accepted: ${w.news.map((n) => `${n.kind} #${n.g}`)}`);
      // The latest first: the most out of order there is
      await w.apply({ do: 'news', i: i % 2 ? 0 : w.news.length - 1, s: i % 2 });
    }
  };
  const sweeps = async () => {
    for (const kind of ['cancels', 'autopay', 'judge', 'untaken', 'mails']) await w.apply({ do: 'sweep', kind, s: month % 2 });
  };
  for (let round = 0; round < 3; round++) {
    for (const x of w.model.gigs) {
      while (w.disputesOf(x.id).some((d) => d.status === 'open')) await w.apply({ do: 'bank', g: x.g, what: (x.g + round) % 2 ? 'won' : 'lost' });
    }
    await all();
    await w.apply({ do: 'time', hours: 192 });
    await sweeps();
    await all();
  }
  // Whoever still waits has a way out
  for (const { g } of [...w.model.gigs]) {
    const x = () => w.gig(g)!;
    const seat = (id: string | null) => w.seats.indexOf(id!);
    if (x().status === 'ACCEPTED' && (x().disputed !== null || x().declined !== null)) {
      await w.apply({ do: 'script', g, outcome: 'payout' });
      if (x().status === 'ACCEPTED') await w.apply({ do: 'script', g, outcome: 'refund' });
    }
    if (x().status === 'ACCEPTED') await w.apply({ do: 'cancel', g, p: seat(x().helper) });
    if (x().status === 'PENDING') await w.apply({ do: 'cancel', g, p: seat(x().req) });
    await all();
  }
  await sweeps();
  for (const day of [1, 2]) await w.apply({ do: 'payday', month: month++, day });
  await all();
  await w.apply({ do: 'sweep', kind: 'mails' });
  await new Promise((r) => setTimeout(r, 30));
}

async function books(w: World) {
  const team = (x: Gig) => mails.filter((m) => m.to === 'team@example.com' && m.text.includes(x.id));
  const rows = await a.db.query('SELECT id, "unsentTeamMail" FROM orders WHERE "unsentTeamMail" IS NOT NULL');
  if (rows.length) throw new Error(`team mail never sent: ${rows[0].unsentTeamMail}`);
  const [odd] = await a.db.query(`SELECT id, status FROM orders WHERE (status = 'CANCELLED') <> ("cancelledAt" IS NOT NULL) AND id = ANY($1)`, [
    w.model.gigs.map((x) => x.id),
  ]);
  if (odd) throw new Error(`when it was cancelled does not fit ${odd.status}: ${odd.id}`);
  for (const x of w.model.gigs) {
    const lost = w.disputesOf(x.id).some((d) => d.status === 'lost');
    const failed = stripe.refunds.some((f: any) => f.paymentIntentId === w.pi(x) && f.failed);
    const refunds = w.refundsAtStripe(x);
    const paid = x.charged ? x.cents : 0;
    const returned = (refunds ? x.cents : 0) + (lost ? x.cents : 0);
    const holds = w.holds(x);
    const share = x.cents - Math.round(x.cents * 0.15);
    const knows = team(x).length > 0;
    const facts = `#${x.g} ${x.status}/${x.pay} ${JSON.stringify({ paid, returned, holds, refunds, team: team(x).map((m) => m.subject) })}`;
    const must = (ok: boolean, rule: string) => {
      if (!ok) throw new Error(`books: ${rule}: ${facts}`);
    };
    const heard = (what: string) => team(x).some((m) => m.text.includes(`Payment problem: ${what}`));
    if (lost) must(heard('chargeback lost'), 'the team never heard of a lost chargeback');
    // (One won before the news of its opening arrives needs nobody any more)
    // (Not if the team had refunded again before the news of the failure got through)
    if (failed && !lost && !refunds) must(heard('refund failed'), 'the team never heard of a failed refund');
    if (w.delivered.some((n) => n.kind === 'partly' && n.g === x.g)) must(heard('partly refunded'), 'nobody heard of a part refund');
    must(refunds <= 1, 'refunded twice');
    must(holds === 0 || holds === share, 'the helper was not paid exactly once or not at all');
    const destinations = new Set(stripe.transfers.filter((t: any) => t.orderId === x.id).map((t: any) => t.destination));
    must(destinations.size <= 1, 'two helpers were paid');
    must(x.status === 'COMPLETED' || x.status === 'CANCELLED' || knows, 'stuck and the team does not know');
    must(!paid || x.pay !== 'REQUIRES_PAYMENT', 'charged, and the gig shows unpaid');
    must(returned <= paid || knows, 'the requester got it twice and the team does not know');
    must(paid - returned - holds >= 0 || knows, 'PinGig lost money and the team does not know');
    if (x.status === 'COMPLETED' && !returned) must(holds === share, 'a finished gig with an unpaid helper');
    if (x.status !== 'COMPLETED') must(!holds, 'the helper was paid for a gig that is not finished');
    if (x.status === 'CANCELLED' && paid && returned < paid) must(knows, 'money kept on a cancelled gig and the team does not know');
    // What was said about the money is true
    const claims: Array<[RegExp, boolean]> = [
      // (True when it was said, also if the refund failed afterwards)
      [/reward refunded|refunded the requester|bank returned the payment/, returned > 0 || failed],
      [/you were paid|helper was paid|paid the helper|back in your balance/, w.sent(x) > 0],
      [/was cancelled|has been cancelled/, x.status === 'CANCELLED'],
      [/not returned to your balance/, holds === 0],
    ];
    for (const p of pushes.filter((q) => q.orderId === x.id)) {
      const lie = claims.find(([says, true_]) => says.test(p.text) && !true_);
      must(!lie, `somebody was told "${p.text}"`);
    }
  }
  // Nobody's money waits in Stripe for ever
  for (const [id, info] of Object.entries(w.info)) {
    const p = w.model.people[id];
    const left = info.acct ? (stripe.balances.get(info.acct) ?? 0) : 0;
    if (p.stored && left >= (p.alive ? 2500 : 1)) throw new Error(`books: ${left} cents never left a helper's balance after payday`);
  }
  for (let seat = 0; seat < w.seats.length; seat++) await w.look(seat, seat % 2);
}

async function days(seed: number, count: number, given?: Step[]) {
  // Whatever an earlier seed broke and left is whole again
  Object.assign(stripe, whole);
  await a.db.query('TRUNCATE users, orders, monthly_payouts, team_notices, reports, user_blocks CASCADE');
  pushes.length = 0;
  mails.length = 0;
  mailDown = false;
  const r = random(seed);
  // So few that these short days run into them
  Object.assign(LIMITS, { gigsToDo: 1 + (seed % 3), paidCancels: 1 + (seed % 2) });
  const w = new World(`${seed}x${Math.floor(Math.random() * 1e9)}`);
  current = w;
  const steps: Step[] = [];
  const gigs = { n: 1 };
  try {
    const people = 5 + r.int(4);
    for (let seat = 0; seat < people; seat++) {
      await w.join(seat, seat % 2);
      // Most can be paid from the start
      if (seat % 3 !== 2) {
        await w.apply({ do: 'onboard', p: seat, finish: true, s: seat % 2 });
        await w.apply({ do: 'news', i: 0, s: seat % 2 });
      }
    }
    w.log.length = 0;
    for (let i = 0; i < (given?.length ?? count); i++) {
      const step = given ? given[i] : choose(w, r, gigs);
      steps.push(step);
      await w.apply(step);
      // Two people look around
      if (!w.forGood.size) {
        await w.look(i % w.seats.length, i % 2);
        await w.look((i * 3 + 1) % w.seats.length, (i + 1) % 2);
      }
    }
    await settle(w);
    await books(w);
    return null;
  } catch (error) {
    return { error: error as Error, steps, log: w.log };
  } finally {
    [...w.forGood.values()].forEach((mend) => mend());
    mailDown = false;
  }
}

/** The same kind of failure, whatever the ids and numbers. */
const kind = (e: Error) => e.message.split('\n')[0].replace(/[0-9a-f-]{8,}|\d+/g, '').replace(/ by [A-H]?|server [ab]?/g, '').slice(0, 60);

async function shrink(seed: number, failure: NonNullable<Awaited<ReturnType<typeof days>>>) {
  let best = failure;
  for (let size = Math.ceil(best.steps.length / 2); size >= 1; size = Math.floor(size / 2)) {
    for (let at = 0; at < best.steps.length; ) {
      const fewer = [...best.steps.slice(0, at), ...best.steps.slice(at + size)];
      const again = await days(seed, fewer.length, fewer);
      if (again && kind(again.error) === kind(best.error)) best = again;
      else at += size;
    }
  }
  return best;
}

let current: World;
let whole: Record<string, unknown>;
beforeAll(async () => {
  a = await Harness.start();
  b = await secondServer(a);
  stripe = a.stripe;
  likeStripe(stripe, () => current);
  whole = Object.fromEntries(METHODS.map((m) => [m, stripe[m]]));
  hookServer(a);
  hookServer(b);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(async () => {
  await b.stop();
  await a.stop();
});

it.each(SEEDS)(`days on the server, ${STEPS} steps, seed %d`, async (seed) => {
  const given: Step[] | undefined = process.env.REPLAY ? JSON.parse(readFileSync(process.env.REPLAY, 'utf8')) : undefined;
  let failure = await days(seed, STEPS, given);
  if (!failure) return;
  if (process.env.SHRINK) failure = await shrink(seed, failure);
  const file = join(tmpdir(), `server-days-${seed}.json`);
  writeFileSync(file, JSON.stringify(failure.steps));
  throw new Error(
    `Seed ${seed} (SEEDS=${seed} STEPS=${STEPS}, or REPLAY=${file}): ${failure.error.message}\n` +
      `${failure.log.join('\n')}\n${failure.error.stack?.split('\n').filter((l) => l.includes('server-days')).slice(0, 4).join('\n')}`,
  );
});
