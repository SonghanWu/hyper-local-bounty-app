/**
 * What `model-days` believes: the gigs, their money and what each person should
 * be offered. Nothing here talks to a phone or a server.
 */
export const NAMES = ['Ann', 'Bo', 'Cy'] as const;
export type Name = (typeof NAMES)[number];
const FEE = 0.15;

export interface Gig {
  title: string;
  details: string;
  by: Name;
  reward: number;
  status: 'PENDING' | 'ACCEPTED' | 'COMPLETED' | 'CANCELLED';
  money: 'REQUIRES_PAYMENT' | 'PAID' | 'PAID_OUT' | 'REFUNDED' | 'CANCELLED';
  helper: Name | null;
  /** Who took it and dropped out, and still has an account. */
  past: Name[];
  done: boolean;
  disputed: boolean;
  asked: boolean;
  declined: boolean;
  /** A chargeback is open: the money can't move. */
  onHold: boolean;
  /** The helper's share is taken back for a chargeback. */
  takenBack: boolean;
  /** The requester got the money back although the helper had been paid */
  gotBack: boolean;
  /** Oldest first. `mine` is false for what an earlier helper's time left behind. */
  chat: Array<{ from: Name; text: string; mine: boolean }>;
}

export interface World {
  /** What people call themselves now, when not their first name. */
  names: Partial<Record<Name, string>>;
  gigs: Gig[];
  /** "Ann>Bo": Ann blocked Bo. */
  blocks: string[];
}

/** What the server does not show about a gig. Ages are in hours. */
export interface Hidden {
  done?: number;
  asked?: number;
  declined?: number;
  disputed?: number;
  /** The judge looked at it. It never looks twice. */
  reviewed?: boolean;
  /** The open chargeback. */
  chargeback?: string;
  /** The bank kept the money: Stripe has nothing more to say about it. */
  lost?: boolean;
}

const CLOCKS = ['done', 'asked', 'declined', 'disputed'] as const;

/**
 * The name others see. Someone who deleted their account stays on old gigs, as
 * "Gone1", "Gone2" and so on, next to whoever signs up on their phone.
 */
export const called = (w: World, who: string) =>
  who.startsWith('Gone') ? 'Deleted user' : (w.names[who as Name] ?? who);

/** Gigs that keep this person's account from being deleted. */
export const holdsAccount = (w: World, who: Name) =>
  w.gigs.some(
    (g) => (g.by === who && (g.status === 'PENDING' || g.status === 'ACCEPTED')) || (g.helper === who && g.status === 'ACCEPTED'),
  );

/** The account is deleted: the history stays, under no name. Their own blocks no longer show. */
export function leaveAs(w: World, who: Name, ghost: string) {
  const swap = <T,>(name: T) => (name === who ? (ghost as T) : name);
  delete w.names[who];
  for (const g of w.gigs) {
    g.by = swap(g.by);
    g.helper = swap(g.helper);
    g.past = g.past.filter((name) => name !== who);
    for (const m of g.chat) m.from = swap(m.from);
  }
  w.blocks = w.blocks.filter((b) => !b.startsWith(`${who}>`)).map((b) => b.replace(`>${who}`, `>${ghost}`));
}

/** A gig keeps its number when it is renamed. */
export const keyOf = (g: { title: string }) => g.title.split(',')[0];

/** Start a clock when something happens to a gig, and stop it when it is undone. */
export function watchClocks(world: World, hidden: Map<string, Hidden>) {
  for (const g of world.gigs) {
    const h = hidden.get(keyOf(g)) ?? {};
    for (const clock of CLOCKS) {
      if (!g[clock]) delete h[clock];
      else h[clock] ??= 0;
    }
    hidden.set(keyOf(g), h);
  }
}

export const blocked = (w: World, a: Name, b: Name) => w.blocks.includes(`${a}>${b}`) || w.blocks.includes(`${b}>${a}`);
export const openTo = (w: World, who: Name) =>
  w.gigs.filter((g) => g.status === 'PENDING' && g.money === 'PAID' && g.by !== who && !blocked(w, who, g.by));
/** Five to do at a time, and the server refuses the sixth. */
export const canTakeMore = (w: World, who: Name) =>
  w.gigs.filter((g) => g.helper === who && g.status === 'ACCEPTED' && !g.done && !g.declined).length < 5;
export const cancelPending = (g: Gig) => g.status === 'ACCEPTED' && g.asked && !g.declined;

export const price = (amount: number) => `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
export const net = (amount: number) => (Math.round(amount * 100) - Math.round(amount * 100 * FEE)) / 100;

/** Whom this person can report or block from the gig. */
export function otherOn(g: Gig, who: Name): Name | null {
  if (who !== g.by) return g.by;
  return g.helper ?? [...g.chat].reverse().find((m) => m.from !== g.by)?.from ?? g.past.find((name) => name !== g.by) ?? null;
}

/** Every button this person should find on this gig, besides the map. */
export function buttonsFor(w: World, g: Gig, who: Name): string[] {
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
    buttons.push("Confirm it's done", `Chat with ${called(w, g.helper!)}`);
    if (!cancelPending(g) && !g.declined && !g.done && !g.disputed) buttons.push('Cancel gig');
    if (g.done && !g.disputed) buttons.push('Report a problem');
  }
  // Also after a decision, which someone may want to object to
  const ended = g.status === 'COMPLETED' || (g.status === 'CANCELLED' && !!g.helper && (g.disputed || g.declined));
  if (ended && (mine || helping)) buttons.push(`Chat with ${called(w, mine ? g.helper! : g.by)}`);
  if (running && helping) {
    buttons.push(`Chat with ${called(w, g.by)}`);
    if (!g.done && !g.asked) buttons.push('Mark as done');
    if (cancelPending(g)) buttons.push('Agree to cancel', 'Decline');
    else buttons.push('Cancel gig');
  }
  return buttons.sort();
}

/** The boxes that say what a gig is waiting for. */
export const NOTICES = [
  'Payment on hold',
  'Problem reported',
  'Is the work done?',
  'Waiting for confirmation',
  'Cancellation declined',
  'Cancellation requested',
  'PinGig still owes you a refund',
  'Your payment was taken back',
  'Your bank is reviewing this payment',
  'You got money back',
];

export function noticesFor(g: Gig, who: Name): string[] {
  // Taken down because of the bank: the money is still undecided
  if (g.status === 'CANCELLED' && g.onHold) return ['Payment on hold'];
  if (g.status === 'CANCELLED' && g.money === 'PAID' && who === g.by) return ['PinGig still owes you a refund'];
  if (g.status === 'COMPLETED' && who === g.helper && g.takenBack) return [g.onHold ? 'Payment on hold' : 'Your payment was taken back'];
  if (g.status === 'COMPLETED' && who === g.by && g.onHold) return ['Your bank is reviewing this payment'];
  if (g.status === 'COMPLETED' && who === g.by && g.gotBack) return ['You got money back'];
  if (g.status !== 'ACCEPTED') return [];
  const shown = [
    g.onHold,
    g.disputed,
    g.done && !g.disputed && !g.onHold && who === g.by,
    g.done && !g.disputed && !g.onHold && who !== g.by,
    g.declined,
    cancelPending(g),
  ];
  return NOTICES.filter((_, i) => shown[i]);
}

export const pill = (g: Gig) =>
  g.status === 'PENDING' && g.money === 'REQUIRES_PAYMENT'
    ? 'Payment needed'
    : { PENDING: 'Open', ACCEPTED: 'In progress', COMPLETED: 'Completed', CANCELLED: 'Cancelled' }[g.status];

export function walletOf(w: World, who: Name): string[] {
  return w.gigs
    .flatMap((g) => {
      if (g.helper === who) {
        if (g.money !== 'PAID_OUT') return [];
        const share = net(g.reward).toFixed(2);
        const back = g.takenBack ? [`${g.onHold ? 'On hold while the bank reviews it' : "Taken back by the requester's bank"}: ${g.title} −$${share}`] : [];
        return [`Earned: ${g.title} +$${share}`, ...back];
      }
      if (g.by !== who || !['PAID', 'PAID_OUT', 'REFUNDED'].includes(g.money)) return [];
      const paid = `Paid: ${g.title} −$${g.reward.toFixed(2)}`;
      return g.money === 'REFUNDED' || g.gotBack ? [`Refunded: ${g.title} +$${g.reward.toFixed(2)}`, paid] : [paid];
    })
    .sort();
}

// ── What happens to a gig ──────────────────────────────────────────────

const open = (g: Gig) => g.status === 'PENDING' || g.status === 'ACCEPTED';

export function toRefund(g: Gig) {
  g.status = 'CANCELLED';
  g.money = g.money === 'PAID' ? 'REFUNDED' : 'CANCELLED';
}

/** The money went back without the app asking for it. */
function returned(g: Gig): Name[] {
  // Cancelled before, and their money was still here
  const told = open(g) ? ([g.by, g.helper].filter(Boolean) as Name[]) : g.money === 'PAID' ? [g.by] : [];
  if (open(g)) g.status = 'CANCELLED';
  g.money = 'REFUNDED';
  return told;
}

// Each changes the gig as Stripe's news should, and says who is told

export function chargebackOpened(g: Gig): Name[] {
  g.onHold = true;
  if (g.status === 'PENDING') {
    g.status = 'CANCELLED';
    return [g.by];
  }
  if (g.status === 'ACCEPTED') return [g.by, g.helper!];
  if (g.money !== 'PAID_OUT') return [];
  g.takenBack = true;
  return [g.helper!];
}

export function chargebackWon(g: Gig): Name[] {
  const told: Name[] = g.status === 'ACCEPTED' ? [g.by, g.helper!] : g.takenBack ? [g.helper!] : [];
  // Taken down by the bank's question, and the money is still here
  if (g.status === 'CANCELLED' && g.money === 'PAID') told.push(g.by);
  g.onHold = false;
  // Not paid again with money the requester has back
  if (!g.gotBack) g.takenBack = false;
  return told;
}

export function chargebackLost(g: Gig): Name[] {
  g.onHold = false;
  if (g.money === 'PAID_OUT') g.gotBack = true;
  if (g.money === 'PAID') return returned(g);
  // A helper whose share was taken back hears that it stays taken
  return g.takenBack ? [g.helper!] : [];
}

export function dashboardRefund(g: Gig): Name[] {
  if (g.money === 'PAID_OUT') g.gotBack = true;
  return g.money === 'PAID' || g.money === 'REQUIRES_PAYMENT' ? returned(g) : [];
}

/** What the sweeps and the judge should have done by now. */
export function sweep(world: World, hidden: Map<string, Hidden>) {
  const changed: Array<{ gig: Gig; told: Name[] }> = [];
  const forAPerson: Gig[] = [];
  for (const g of world.gigs) {
    if (g.status !== 'ACCEPTED' || g.onHold) continue;
    const h = hidden.get(keyOf(g))!;
    const both: Name[] = [g.by, g.helper!];
    if (cancelPending(g) && h.asked! >= 48) {
      toRefund(g);
    } else if (g.done && !g.disputed && h.done! >= 72) {
      g.status = 'COMPLETED';
      g.money = 'PAID_OUT';
    } else if (!h.reviewed && ((g.disputed && h.disputed! >= 24) || (g.declined && !g.done && h.declined! >= 24))) {
      h.reviewed = true;
      // The judge in these tests does what the chat asks for, the helper first
      const said = g.chat.filter((m) => m.mine).map((m) => m.text).join(' ');
      const verdict = said.includes('[fake:payout]') ? 'payout' : said.includes('[fake:refund]') ? 'refund' : null;
      const [winner, loser] = verdict === 'refund' ? [g.by, g.helper!] : [g.helper!, g.by];
      // Someone the winner blocked can't have their say, so a person decides
      if (!verdict || world.blocks.includes(`${winner}>${loser}`)) {
        forAPerson.push(g);
        continue;
      }
      if (verdict === 'refund') toRefund(g);
      else {
        g.status = 'COMPLETED';
        g.money = 'PAID_OUT';
      }
    } else continue;
    changed.push({ gig: g, told: both });
  }
  return { changed, forAPerson };
}
