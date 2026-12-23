import type { Phone } from './support';
import { chat, finishPayoutSetup, neighbours } from './support/people';

/** Set SEEDS=7,8,9 to walk other paths; a failure prints the seed it used. */
const SEEDS: number[] = String(process.env.SEEDS || '1,2').split(',').map(Number);
const STEPS = Number(process.env.STEPS || 250);

/** A small seeded generator, so a failing walk can be repeated. */
function dice(seed: number) {
  let state = seed;
  return (sides: number) => {
    state = (state * 48271) % 2147483647;
    return state % sides;
  };
}

/** What no message to a person should ever contain. */
const NONSENSE = /undefined|\bnull\b|NaN|\[object|internal server error|network error|status code/i;

const LEAVES_THE_APP = /^(Log out|Delete account|Block user|Help and support|Terms|Privacy|Open in Maps)/;

/** What people open the app for; without this preference most steps go to switching tabs. */
const USEFUL =
  /^(Post a gig|Accept for|Mark as done|Confirm it's done|Report a problem|Agree to cancel|Decline|Cancel gig|Chat with|Pay \$|\$.*Errand)/;

test.each(SEEDS)(`two people tap around at random for ${STEPS} steps (seed %i)`, async (seed: number) => {
  const phones = await neighbours('Ann', 'Ben');
  const roll = dice(seed);
  const pick = <T,>(options: T[]) => options[roll(options.length)];
  const trail: string[] = [];
  let posted = 0;

  const step = async (phone: Phone) => {
    const { dialogs, openedLinks } = phone.device;
    const dialog = dialogs[dialogs.length - 1];
    if (dialog) {
      const answers = dialog.buttons.map((b) => b.text ?? 'OK').filter((b) => !LEAVES_THE_APP.test(b));
      // The last answer is the one that goes ahead
      const button = roll(4) ? answers[answers.length - 1] : pick(answers);
      trail.push(`${phone.owner}: ${dialog.title} > ${button}`);
      expect(`${dialog.title} ${dialog.message ?? ''}`).not.toMatch(NONSENSE);
      const links = openedLinks.length;
      await phone.answer(dialog.title, button);
      if (openedLinks.length > links) await finishPayoutSetup(phone);
      return;
    }
    phone.device.card = pick(['pay', 'pay', 'pay', 'cancel', 'decline']);
    if (phone.hasButton('Continue to payment') && roll(3)) {
      trail.push(`${phone.owner}: posts errand ${++posted}`);
      try {
        await phone.type('What do you need done?', `Errand ${posted} for ${phone.owner}`);
        await phone.type('Reward in dollars', String(pick([10, 20, 33.33, 200, 5, 500])));
        await phone.tap('Continue to payment');
      } catch (error) {
        // News about another gig can pop up in the middle of typing
        if (!phone.device.dialogs.length) throw error;
      }
      return;
    }
    if (phone.canGoBack() && !roll(4)) {
      trail.push(`${phone.owner}: back`);
      return phone.goBack();
    }
    const buttons = phone.buttons().filter((label) => !LEAVES_THE_APP.test(label));
    if (!buttons.length) return phone.rest();
    if (buttons.includes('send') && roll(2)) {
      trail.push(`${phone.owner}: sends a message`);
      return chat(phone, `Message ${trail.length}`).catch((error) => {
        if (!phone.device.dialogs.length) throw error;
      });
    }
    const useful = buttons.filter((label) => USEFUL.test(label));
    const button = pick(useful.length && roll(2) ? useful : buttons);
    trail.push(`${phone.owner}: ${button}`);
    await phone.tapNow(button);
  };

  try {
    for (let i = 0; i < STEPS; i++) {
      const phone = pick(phones);
      await step(phone);
      for (const line of phone.lines()) expect(line).not.toMatch(NONSENSE);
    }
    // Whatever happened, both can still find their way home, and the books are right
    for (const phone of phones) {
      await phone.goHome();
      for (const gig of await phone.myGigs()) {
        const allowed: Record<string, string[]> = {
          PENDING: ['REQUIRES_PAYMENT', 'PAID'],
          ACCEPTED: ['PAID'],
          COMPLETED: ['PAID_OUT'],
          CANCELLED: ['CANCELLED', 'REFUNDED'],
        };
        expect(allowed[gig.status]).toContain(gig.paymentStatus);
        if (gig.status !== 'CANCELLED') expect(!!gig.helper).toBe(gig.status !== 'PENDING');
      }
    }
  } catch (error) {
    throw new Error(`Seed ${seed}, step ${trail.length}: ${(error as Error).message}\n\nLast steps:\n${trail.slice(-25).join('\n')}`);
  }
}, 300_000);
