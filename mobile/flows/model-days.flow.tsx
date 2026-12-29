/**
 * Three people, each posting and helping, live through random but sensible days.
 * One of them uses two phones. Days and months go by, and Stripe sends news. A
 * small model says what must be true; the server, the money and every screen are
 * held against it. Set SEEDS=7,8,9 STEPS=60 for other days; a failure prints the
 * seed and everything that was done, so it can be lived again.
 *
 * support/model: world (the rules), days (phones and screens), moves (what
 * people do), outside (time and Stripe), books (the money).
 */
import { Days, sorted, type Move } from './support/model/days';
import { peopleMoves } from './support/model/moves';
import { liveNews, outsideNews } from './support/model/outside';
import { NAMES, keyOf, watchClocks, type World } from './support/model/world';

const SEEDS: number[] = String(process.env.SEEDS || '3,11').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 14);
/** Look at every screen after this many steps. */
const CHECK_EVERY = Number(process.env.CHECK_EVERY || 7);
/** Set FAULTS=0 to leave the connections alone. */
const FAULTS = process.env.FAULTS !== '0';

const clone = (world: World): World => JSON.parse(JSON.stringify(world));

function choose<T>(days: Days, moves: Array<[number, () => T]>): T {
  let left = days.roll(moves.reduce((sum, [weight]) => sum + weight, 0));
  return moves.find(([weight]) => (left -= weight) < 0)![1]();
}

/** One person does one thing. */
async function liveMove(days: Days, move: Move, number: number) {
  const { who, watcher, gig } = move;
  const phone = days.phones[who];
  const before = clone(days.world);
  const after = clone(days.world);
  move.after(after);
  sorted(after);
  days.setActing(who);
  days.faulty =
    FAULTS && move.breakable && !days.roll(5) ? days.pick(['lost', '502', '502 late', 'cut', 'killed', 'killed early'] as const) : null;
  const watching = days.faulty ? undefined : watcher;
  // Ann's other phone shows the gig all along, and the same button gets tapped there too
  const stale = who === 'Ann' && !days.faulty && move.again && gig && !days.roll(3) ? days.spare.phone : null;
  days.log.push(
    `${number}. ${who} ${move.say}${days.faulty ? ` [fault: ${days.faulty}]` : ''}` +
      `${watching ? ` [${watching} is looking]` : ''}${stale ? ' [and again on the other phone]' : ''}`,
  );

  for (const name of NAMES) await days.home(name);
  const hits = days.links[who].hits;
  if (stale) await days.openGig(who, gig!, stale);
  if (watching) await days.openGig(watching, gig!);
  // Posting sends from inside prepare, so its trouble is arranged first
  if (move.posts) days.arm();
  await move.prepare();
  if (!move.posts && !move.armsItself) days.arm();
  await move.commit();

  if (days.faulty) {
    const killed = days.faulty.startsWith('killed');
    if (killed) await days.kill(who, hits);
    else await days.recover(who);
    const told = days.drain(who);
    // They try the same button again if the sheet is still there
    const retry = !killed && move.posts && phone.hasButton('Continue to payment') && days.roll(2) === 0;
    if (retry) {
      days.log.push(`    ${who} presses the button again`);
      await phone.tap('Continue to payment');
      await move.shows();
    }
    await days.quiet(who, 900);
    told.push(...days.drain(who));
    const now = await days.server();
    if (retry) expect(now).toEqual(after);
    else if (JSON.stringify(now) !== JSON.stringify(before)) {
      // A lost payment can leave the gig saved and unpaid
      const unpaid = clone(after);
      const posted = unpaid.gigs.find((g) => !before.gigs.some((b) => b.title === g.title));
      if (posted && move.posts) posted.money = 'REQUIRES_PAYMENT';
      expect(now).toEqual(JSON.stringify(now) === JSON.stringify(unpaid) ? unpaid : after);
    }
    days.world = now;
    days.faulty = null;
  } else {
    await move.shows();
    await days.quiet(who);
    for (const title of days.drain(who)) expect(move.dialogs).toContain(title);
    // A gig taken or dropped behind their back is taken as it is
    days.world = await days.server();
    expect(days.world).toEqual(after);
  }
  days.countEarnings(before, days.world);
  watchClocks(days.world, days.hidden);

  const g = gig && days.world.gigs.find((x) => keyOf(x) === keyOf(gig));
  for (const name of NAMES) {
    if (name === who) continue;
    if (name === watching) {
      const other = days.phones[name];
      await other.sees('Gig updated');
      await days.quiet(name);
      expect(days.drain(name)).toEqual(['Gig updated']);
      await days.checkGigPage(name, g!);
    } else {
      // News only reaches someone who has that gig open
      expect(days.drain(name)).toEqual([]);
    }
  }

  if (stale) {
    await move.again!(stale);
    await days.quiet(who);
    for (let i = 0; i < 10; i++) await stale.rest();
    days.drain(who, stale);
    // A second tap on an old page changes nothing
    expect(await days.server()).toEqual(days.world);
    // A helper who dropped out may be shown the gig as anyone would, or nothing
    if (stale.reads('Requester')) await days.checkGigPage(who, g!, stale);
  }
  for (const name of NAMES) await days.home(name);
  await days.spare.phone.goHome();
}

test.each(SEEDS)(`three people live ${STEPS} random steps (seed %i)`, async (seed: number) => {
  const days = new Days(seed, FAULTS);
  let step = 0;
  try {
    await days.begin();
    for (step = 1; step <= STEPS; step++) {
      // Ann uses whichever phone is at hand
      if (!days.roll(3)) {
        days.swapPhones();
        days.log.push('  Ann picks up the other phone');
      }
      const news = outsideNews(days);
      if (days.world.gigs.length > 1 && !days.roll(4)) await liveNews(days, choose(days, news), step);
      else await liveMove(days, choose(days, peopleMoves(days, days.pick(NAMES))), step);
      if (step % CHECK_EVERY === 0 || step === STEPS) {
        for (const name of NAMES) await days.checkScreens(name);
        // The other phone catches up just as well
        days.swapPhones();
        days.log.push('  check: Ann looks at the other phone');
        await days.checkScreens('Ann');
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
