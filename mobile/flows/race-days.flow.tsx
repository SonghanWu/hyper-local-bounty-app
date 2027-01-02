/**
 * Random days on which everyone presses a button at the same moment: who posted a gig, who does
 * it and a third who wants it, each on its page, with answers that come late or get lost.
 * Afterwards only one of two contrary things has happened, the money is where the gig says, who was
 * told that something worked was told the truth, and every page says what it says opened anew.
 * SEEDS=7 STEPS=40 replays one.
 */
import fs from 'fs';
import { database, phoneFor, type Phone } from './support';
import { Faulty, type Fault } from './support/faults';
import { newcomer, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';
import { JARGON } from './support/model/days';

const SEEDS: number[] = String(process.env.SEEDS || '3').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 8);
const PATIENCE_MS = 25_000;

jest.setTimeout(240_000);

const PRESSABLE = /^(Accept for .*|Mark as done|Confirm it's done|Report a problem|Cancel gig|Agree to cancel|Decline)$/;
/** What someone is told, and what must have been true for that at some point. */
const MEANS: Record<string, (events: string[], name: string) => boolean> = {
  'Gig accepted': (events, name) => events.includes(`ACCEPTED by ${name}`),
  'Gig completed': (events) => events.includes('COMPLETED'),
  'Gig cancelled': (events) => events.includes('CANCELLED'),
  'You dropped out': (events, name) => events.includes(`left by ${name}`),
};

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

interface Person {
  name: string;
  id: string;
  phone: Phone;
  line: Faulty;
}

const connections: Faulty[] = [];
afterEach(() => connections.splice(0).forEach((each) => each.stop()));

async function days(seed: number, log: string[]) {
  const r = random(seed);
  const pick = <T,>(of: readonly T[]) => of[Math.floor(r() * of.length)];
  const home = somewhere();
  const people: Person[] = [];
  for (const name of ['Ann', 'Ben', 'Cy']) {
    const line = await Faulty.start();
    connections.push(line);
    const phone = await newcomer(phoneFor(name, line), home);
    people.push({ name, phone, line, id: (await phone.call('get', '/users/me')).user.id });
  }
  const [ann, ben, cy] = people;
  await setUpPayouts(ben.phone);
  await setUpPayouts(cy.phone);

  let gig = '';
  let count = 0;
  let events: string[] = [];
  const row = () => database('SELECT * FROM orders WHERE id = $1', [gig])[0];
  const nameOf = (id: string | null) => people.find((p) => p.id === id)?.name;
  /** All that a gig has been through. Two things at once can hide the first, so leaving is read from who was there. */
  const note = () => {
    const now = row();
    const add = (event: string) => events.includes(event) || events.push(event);
    if (now.helperId) add(`ACCEPTED by ${nameOf(now.helperId)}`);
    for (const id of now.pastHelperIds ?? []) {
      add(`ACCEPTED by ${nameOf(id)}`);
      add(`left by ${nameOf(id)}`);
    }
    add(now.status);
  };
  const visit = async ({ phone }: Person) => {
    phone.putAway();
    await phone.goHome();
    phone.device.tapNotification(gig);
    await phone.until(
      () => (phone.canGoBack() && phone.reads('Requester')) || phone.device.dialogs.length > 0,
      'for the page of the gig',
    );
    for (let i = 0; i < 4; i++) await phone.rest();
  };
  const read = ({ name, phone }: Person) => {
    for (const { title, message } of phone.news()) {
      log.push(`   ${name} reads "${title}": ${message}`);
      expect(`${title} ${message ?? ''}`).not.toMatch(JARGON);
      // Words about a gig that is not on screen any more name it
      const means = MEANS[title];
      if (means && !means(events, name)) throw new Error(`${name} was told "${title}", but there was only ${events.join(', ')}`);
    }
    phone.putAway();
  };
  const post = async () => {
    // They cancel more here than the server allows in a day
    if (gig) database('UPDATE orders SET "paidCancelAt" = NULL WHERE id = $1', [gig]);
    gig = await paidGig(ann.phone, `Errand ${++count}`);
    events = [];
    note();
    log.push(`   Errand ${count}`);
    for (const p of people) await visit(p);
  };

  /** As far as the question, so that the answers can be given at the same moment. */
  const press = async (p: Person, button: string) => {
    await p.phone.tapNow(button);
    await p.phone.until(() => p.phone.device.dialogs.length > 0, `to be asked about "${button}"`);
  };
  const answer = async (p: Person) => {
    const { buttons } = p.phone.device.dialogs[p.phone.device.dialogs.length - 1];
    const yes = buttons[buttons.length - 1];
    p.phone.device.dialogs.pop();
    yes.onPress?.();
  };

  const settle = async (busy: Person[]) => {
    const end = Date.now() + PATIENCE_MS;
    for (const p of busy) await p.phone.rest();
    for (let i = 0; i < 8; i++) await ann.phone.rest();
    for (const p of people) {
      await p.phone.until(() => p.line.quietFor(600), 'for the app to stop asking');
      for (let i = 0; i < 4; i++) await p.phone.rest();
    }
    note();
    const now = row();
    const problem = () => {
      const { status, paymentStatus: money } = row();
      if (status === 'COMPLETED' && money !== 'PAID_OUT') return `completed, but the money is ${money}`;
      if (status === 'CANCELLED' && money !== 'REFUNDED') return `cancelled, but the money is ${money}`;
      if (/PENDING|ACCEPTED/.test(status) && money !== 'PAID') return `${status}, but the money is ${money}`;
      const paid = fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8').split(`Stripe payout for order ${gig}:`).length - 1;
      if (paid !== (status === 'COMPLETED' ? 1 : 0)) return `${status}, and ${paid} payouts`;
    };
    while (problem() && Date.now() < end) await ann.phone.rest();
    if (problem()) throw new Error(problem()!);
    for (const p of people) {
      read(p);
      // Whose page closed by itself sees nothing of it now
      if (!p.phone.canGoBack()) continue;
      // Nobody tells a passer-by what becomes of a gig, but it must not look like theirs
      if (p !== ann && p.id !== now.helperId) {
        const theirs = p.phone.buttons().filter((button) => /^(Mark as done|Cancel gig|Agree to cancel|Decline)$/.test(button));
        if (theirs.length) throw new Error(`${p.name} is not the helper, but can press ${theirs.join(', ')}`);
        continue;
      }
      const before = () => p.phone.lines().join('\n').replace(/\nThis gig earned you (.|\n)*?(?=\nOpen in Maps)/, '');
      const seen = before();
      await visit(p);
      if (p.phone.device.dialogs.length) throw new Error(`${p.name}'s page stayed open, and can't be opened anew: ${seen}`);
      if (before() !== seen) throw new Error(`${p.name}'s page said\n${seen}\nbut opened anew\n${before()}`);
    }
    log.push(`   ${now.status}${now.helperId ? ` with ${nameOf(now.helperId)}` : ''}, ${now.paymentStatus}${now.doneAt ? ', done' : ''}${now.cancelRequestedAt ? ', asked to cancel' : ''}${now.disputedAt ? ', disputed' : ''}`);
  };

  await post();
  for (let i = 0; i < STEPS; i++) {
    log.push(`${i}.`);
    if (/COMPLETED|CANCELLED/.test(row().status) || row().disputedAt) await post();
    const busy: Person[] = [];
    for (const p of people) {
      if (!p.phone.canGoBack()) await visit(p);
      read(p);
      const buttons = p.phone.buttons().filter((button) => PRESSABLE.test(button));
      if (!buttons.length || r() < (p === ann && row().status === 'PENDING' ? 0.6 : 0.2)) continue;
      const button = pick(buttons);
      const fault = r() < 0.3 ? pick<Fault>(['lost', '502 late', 'slow', '502']) : null;
      log.push(`   ${p.name}: ${button}${fault ? ` (${fault})` : ''}`);
      await press(p, button);
      p.line.next = fault;
      busy.push(p);
    }
    // A tenth of a second decides who is first
    const waits = busy.map(() => r() * 100);
    await Promise.all(busy.map(async (p, n) => {
      await new Promise((resolve) => setTimeout(resolve, waits[n]));
      await answer(p);
    }));
    await settle(busy);
    for (const p of people) p.line.next = null;
  }
}

test.each(SEEDS)('all at once, days %d', async (seed) => {
  const log: string[] = [];
  try {
    await days(seed, log);
  } catch (error: any) {
    // Not the error itself: one of a request can't be passed on to Jest
    throw new Error(`seed ${seed}\n${log.join('\n')}\n${error.stack ?? error.message}`);
  }
});
