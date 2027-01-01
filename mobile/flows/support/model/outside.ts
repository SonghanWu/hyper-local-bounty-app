/** What happens without anyone tapping: days go by, and Stripe has news. */
import fs from 'fs';
import { database } from '..';
import { setUpPayouts } from '../seed';
import { bankPayouts, needsPersonMails } from './books';
import { sorted, type Days } from './days';
import {
  NAMES,
  chargebackLost,
  chargebackOpened,
  chargebackWon,
  dashboardRefund,
  keyOf,
  sweep,
  watchClocks,
  type Gig,
  type Hidden,
  type Name,
  type World,
} from './world';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const clone = (world: World): World => JSON.parse(JSON.stringify(world));

export interface News {
  say: string;
  /** Changes the world as it should, and says whom each gig's change is told to. */
  after: (world: World) => Array<{ gig: Gig; told: Name[] }>;
  happen: () => Promise<void>;
}

/** Deliver one of Stripe's events, and tell how the server took it. */
async function deliver(type: string, object: Record<string, unknown>) {
  const response = await fetch(`${process.env.FLOW_URL}/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type, data: { object } }),
  });
  return response.status;
}

/** As if everything about these people's gigs had happened this much earlier. */
function letPass(days: Days, hours: number) {
  const ids = [...NAMES.map((name) => days.ids[name]), ...days.gone.keys()];
  const columns = ['createdAt', 'acceptedAt', 'doneAt', 'completedAt', 'cancelRequestedAt', 'cancelDeclinedAt', 'disputedAt', 'chargebackAt'];
  const back = 'make_interval(hours => $1::int)';
  database(
    `WITH theirs AS (
       UPDATE orders SET ${columns.map((c) => `"${c}" = "${c}" - ${back}`).join(', ')}
       WHERE "requesterId" = ANY($2::uuid[]) RETURNING id
     )
     UPDATE chat_messages SET "createdAt" = "createdAt" - ${back} WHERE "orderId" IN (SELECT id FROM theirs)`,
    [hours, ids],
  );
}

// Each run of the sweeps needs a month it has not seen
let months = 0;

/** The first of a new month: everyone with enough is paid out to their bank. */
async function monthEnd(days: Days) {
  const date = new Date(Date.UTC(2031, months++, 1, 12)).toISOString();
  const everyone = [...NAMES.map((name) => [name, days.ids[name]]), ...[...days.gone].map(([id, ghost]) => [ghost, id])];
  // The fake Stripe forgets bank details once the wallet asked about them
  for (const name of NAMES.filter((name) => days.balance[name] > 0)) await setUpPayouts(days.phones[name]);
  // A deleted account can't earn the rest of the minimum, so it gets whatever is left
  const due = everyone.filter(([name]) => days.balance[name] >= (name.startsWith('Gone') ? 1 : 2500)).map(([name]) => name);
  const before = everyone.map(([, id]) => bankPayouts(id));
  const done = () => fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8').includes(`FLOW month end done: ${date}`);
  fs.writeFileSync(process.env.FLOW_MONTH_FILE!, date);
  await days.until(done, () => 'the month end never ran');
  fs.rmSync(process.env.FLOW_MONTH_FILE!);
  everyone.forEach(([name, id], i) => {
    const expected = due.includes(name) ? [days.balance[name]] : [];
    expect([name, 'sent to the bank', bankPayouts(id).slice(before[i].length)]).toEqual([name, 'sent to the bank', expected]);
    if (expected.length) days.balance[name] = 0;
  });
}

function chargebackEvent(days: Days, g: Gig, id: string, status?: string) {
  return { id, payment_intent: days.paymentOf.get(keyOf(g)), ...(status ? { status } : {}) };
}

/** Send, and expect it to be accepted. It may be sent again later. */
async function send(days: Days, type: string, object: Record<string, unknown>) {
  expect([type, await deliver(type, object)]).toEqual([type, 200]);
  days.sent.push({ type, object });
}

let disputes = 0;

export function outsideNews(days: Days): Array<[number, () => News]> {
  const moves: Array<[number, () => News]> = [];
  const add = (weight: number, say: string, after: News['after'], happen: News['happen'] = async () => {}) =>
    moves.push([weight, () => ({ say, after, happen })]);
  const nothing = () => [];
  const on = (world: World, g: Gig) => world.gigs.find((x) => keyOf(x) === keyOf(g))!;
  const hiddenOf = (g: Gig) => days.hidden.get(keyOf(g))!;
  const change = (g: Gig, happens: (x: Gig) => Name[]) => (world: World) => {
    const gig = on(world, g);
    return [{ gig, told: happens(gig) }];
  };

  const running = days.world.gigs.filter((g) => g.status === 'ACCEPTED');
  const waiting = running.some((g) => g.done || g.asked);
  for (const hours of [24, 48, 72]) {
    add(waiting ? 25 : 1, `${hours} hours pass`, () => {
      for (const h of days.hidden.values()) {
        for (const clock of ['done', 'asked', 'declined', 'disputed'] as const) {
          if (h[clock] !== undefined) h[clock]! += hours;
        }
      }
      return [];
    }, async () => letPass(days, hours));
  }
  if (days.world.gigs.some((g) => g.money === 'PAID_OUT')) add(4, 'a new month begins', nothing, () => monthEnd(days));

  for (const g of days.world.gigs) {
    const h: Hidden = hiddenOf(g);
    const payment = days.paymentOf.get(keyOf(g));
    if (!payment) continue;
    const orderId = days.orderIds.get(keyOf(g))!;
    const paid = { id: payment, latest_charge: `ch_${orderId}`, metadata: { orderId } };

    if (days.unheard.has(payment)) {
      add(6, `Stripe's news of the payment for "${g.title}" arrives late`, change(g, (x) => {
        // Paid after the gig was cancelled: straight back
        x.money = x.status === 'CANCELLED' ? 'REFUNDED' : 'PAID';
        return [];
      }), async () => {
        days.unheard.delete(payment);
        await send(days, 'payment_intent.succeeded', paid);
      });
      if (g.status === 'PENDING') {
        add(2, `"${g.title}" is refunded in Stripe's dashboard before the news of the payment arrives`, change(g, dashboardRefund), async () => {
          await send(days, 'charge.refunded', { id: `ch_${orderId}`, payment_intent: payment, refunded: true });
          days.unheard.delete(payment);
          await send(days, 'payment_intent.succeeded', paid);
        });
      }
      continue;
    }
    const held = g.money === 'PAID' || g.money === 'PAID_OUT';
    if (h.chargeback) {
      const id = h.chargeback;
      for (const outcome of ['won', 'lost'] as const) {
        add(5, `the chargeback on "${g.title}" is ${outcome}`, (world) => {
          const gig = on(world, g);
          delete h.chargeback;
          if (outcome === 'lost') h.lost = true;
          return [{ gig, told: outcome === 'won' ? chargebackWon(gig) : chargebackLost(gig) }];
        }, () => send(days, 'charge.dispute.closed', chargebackEvent(days, g, id, outcome)));
      }
    } else if (held && !h.lost) {
      const id = `dp_${process.pid}_${Date.now()}_${++disputes}`;
      add(2, `the bank opens a chargeback on "${g.title}"`, (world) => {
        const gig = on(world, g);
        h.chargeback = id;
        return [{ gig, told: chargebackOpened(gig) }];
      }, () => send(days, 'charge.dispute.created', chargebackEvent(days, g, id)));
      add(1, `Stripe tells of a lost chargeback on "${g.title}" before it tells of the opening`, (world) => {
        const gig = on(world, g);
        h.lost = true;
        const opened = chargebackOpened(gig);
        return [{ gig, told: opened }, { gig, told: chargebackLost(gig) }];
      }, async () => {
        const closed = chargebackEvent(days, g, id, 'lost');
        expect(await deliver('charge.dispute.closed', closed)).toBe(409);
        await send(days, 'charge.dispute.created', chargebackEvent(days, g, id));
        await send(days, 'charge.dispute.closed', closed);
      });
      add(1, `Stripe tells of a won chargeback on "${g.title}" before it tells of the opening`, nothing, async () => {
        await send(days, 'charge.dispute.closed', chargebackEvent(days, g, id, 'won'));
        await send(days, 'charge.dispute.created', chargebackEvent(days, g, id));
      });
      add(2, `"${g.title}" is refunded in Stripe's dashboard`, change(g, dashboardRefund), () =>
        send(days, 'charge.refunded', { id: `ch_${orderId}`, payment_intent: payment, refunded: true }),
      );
    }
    // Stripe also reports the refunds the app asked for itself
    if (g.money === 'REFUNDED') {
      add(1, `Stripe reports the refund of "${g.title}"`, nothing, () =>
        send(days, 'charge.refunded', { id: `ch_${orderId}`, payment_intent: payment, refunded: true }),
      );
    }
  }
  if (days.sent.length) {
    const old = days.sent[days.roll(days.sent.length)];
    add(4, `Stripe sends ${old.type} (${old.object.id}) again`, nothing, () => send(days, old.type, old.object));
  }
  return moves;
}

/** Make it happen, wait for the server, and look at whoever had a gig open. */
export async function liveNews(days: Days, news: News, number: number) {
  days.log.push(`${number}. ${news.say}`);
  const before = clone(days.world);
  const after = clone(days.world);
  const changes = news.after(after);
  watchClocks(after, days.hidden);
  const swept = sweep(after, days.hidden);
  changes.push(...swept.changed);
  for (const { gig } of swept.changed) days.log.push(`    by itself: "${gig.title}" is ${gig.status}, ${gig.money}`);
  for (const gig of swept.forAPerson) days.log.push(`    by itself: "${gig.title}" is left to a person`);
  sorted(after);
  const mails = swept.forAPerson.map((g) => needsPersonMails(days.orderIds.get(keyOf(g))!));

  // Someone may have one of the gigs open while it changes
  // Someone who deleted their account is told nothing
  const told = changes.flatMap(({ gig, told }) => told.filter((name) => NAMES.includes(name)).map((name) => ({ name, gig })));
  const watching = told.length && days.roll(3) ? days.pick(told) : undefined;
  for (const name of NAMES) await days.home(name);
  if (watching) {
    const was = before.gigs.find((g) => keyOf(g) === keyOf(watching.gig))!;
    days.log.push(`    ${watching.name} is looking at "${was.title}"`);
    await days.openGig(watching.name, was);
  }

  await news.happen();

  for (let i = 0; i < 100 && JSON.stringify(await days.server({ books: false })) !== JSON.stringify(after); i++) {
    await sleep(200);
  }
  days.world = await days.server();
  expect(days.world).toEqual(after);
  for (const [i, gig] of swept.forAPerson.entries()) {
    const id = days.orderIds.get(keyOf(gig))!;
    await days.until(
      () => needsPersonMails(id) > mails[i],
      () => `the team never hears that "${gig.title}" needs a person`,
    );
    expect([gig.title, 'mails', needsPersonMails(id)]).toEqual([gig.title, 'mails', mails[i] + 1]);
  }
  days.countEarnings(before, after);

  for (const name of NAMES) {
    if (name === watching?.name) {
      // One for each piece of news about it
      const news = told.filter((each) => each.name === name && each.gig === watching.gig);
      await days.phones[name].until(() => days.phones[name].news().length >= news.length, 'to be told of it');
      await days.quiet(name);
      expect(days.drain(name)).toEqual(news.map(() => 'Gig updated'));
      await days.checkGigPage(name, days.world.gigs.find((g) => keyOf(g) === keyOf(watching.gig))!);
    } else {
      expect([name, days.drain(name)]).toEqual([name, []]);
    }
  }
  expect(["Ann's other phone", days.drain('Ann', days.spare.phone)]).toEqual(["Ann's other phone", []]);
  for (const name of NAMES) await days.home(name);
}
