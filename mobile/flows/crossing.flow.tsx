/**
 * Both people do something with the same gig at the same moment. Ann taps, and while
 * she is still being asked whether she is sure, or while the answer to what she did is
 * on its way, the other person does something too. Whoever was first, in the end Ann's
 * page is what it is when she opens it anew, and nothing she is told is left unsaid.
 *
 * Some of the pairs by default; ALL=1 takes every one, ONLY=taken those of one page,
 * PAIRS=bank those with one thing that the others do.
 * SAID=file writes down what she was told each time, to be read by a person.
 */
import { appendFileSync } from 'fs';
import { database, phoneFor, ServerTrouble, stripeEvent, type Phone } from './support';
import { newcomer, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const ALL = process.env.ALL === '1';
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

interface People {
  ann: Phone;
  ben: Phone;
  cat: Phone;
  annId: string;
}
type Gig = { id: string; title: string };
type Theirs = (people: People, gig: Gig) => Promise<unknown>;
interface Page {
  prepare: (people: People, title: string) => Promise<string>;
  /** The button, the question it asks and the answer that does it. */
  mine: Array<[button: string | RegExp, question: string, answer: string]>;
  theirs: string[];
}

const by = (who: 'ben' | 'cat', path: string, body?: object): Theirs => (people, { id }) =>
  people[who].call('post', `/orders/${id}/${path}`, body);
const does: Record<string, Theirs> = {
  'Ben accepts': by('ben', 'accept'),
  'Cat accepts': by('cat', 'accept'),
  'Ben cancels': by('ben', 'cancel'),
  'Ben marks it done': by('ben', 'mark-done'),
  'Ben agrees to cancel': by('ben', 'cancel-request/approve'),
  'Ben declines to cancel': by('ben', 'cancel-request/decline'),
  'Ben confirms it': async ({ ben, annId }, { id }) => ben.call('post', `/orders/${id}/complete`, { helperId: annId }),
  'Ben reports a problem': async ({ ben, annId }, { id }) => ben.call('post', `/orders/${id}/dispute`, { helperId: annId }),
  'Ben rewords it': ({ ben }, { id, title }) => ben.call('put', `/orders/${id}`, { description: `Now ${title}` }),
  'Ben drops out and Cat accepts': async (people, gig) => {
    await does['Ben cancels'](people, gig);
    await does['Cat accepts'](people, gig);
  },
  'the bank reviews the payment': async (_, { id }) => {
    const [{ pi }] = database('SELECT "paymentIntentId" AS pi FROM orders WHERE id = $1', [id]);
    await stripeEvent('charge.dispute.created', { id: `dp_${id}`, payment_intent: pi, status: 'needs_response' });
  },
  'Ben blocks Ann': async ({ ben, annId }) => ben.call('post', `/users/${annId}/block`),
};

const taken = async ({ ann, ben }: People, title: string) => {
  const id = await paidGig(ann, title);
  await ben.call('post', `/orders/${id}/accept`);
  return id;
};
const helping = async ({ ann, ben }: People, title: string) => {
  const id = await paidGig(ben, title);
  await ann.call('post', `/orders/${id}/accept`);
  return id;
};
const then = (first: Page['prepare'], who: 'ann' | 'ben', path: string): Page['prepare'] => async (people, title) => {
  const id = await first(people, title);
  await people[who].call('post', `/orders/${id}/${path}`);
  return id;
};
const CANCEL: Page['mine'][number] = ['Cancel gig', 'Cancel this gig?', 'Cancel gig'];
const CONFIRM: Page['mine'][number] = ["Confirm it's done", 'Is the work done?', 'Complete'];
const PROBLEM: Page['mine'][number] = ['Report a problem', 'Report a problem?', 'Report problem'];
const DONE: Page['mine'][number] = ['Mark as done', 'Work finished?', 'Mark as done'];
const DROP: Page['mine'][number] = ['Cancel gig', 'Drop out of this gig?', 'Drop out'];
const AGREE: Page['mine'][number] = ['Agree to cancel', 'Agree to cancel?', 'Agree'];
const DECLINE: Page['mine'][number] = ['Decline', 'Decline cancellation?', 'Decline'];

const pages: Record<string, Page> = {
  'her open gig': {
    prepare: ({ ann }, title) => paidGig(ann, title),
    mine: [CANCEL],
    theirs: ['Ben accepts', 'Ben blocks Ann', 'the bank reviews the payment'],
  },
  'her taken gig': {
    prepare: taken,
    mine: [CANCEL, CONFIRM],
    theirs: ['Ben cancels', 'Ben marks it done', 'Ben drops out and Cat accepts', 'Ben blocks Ann', 'the bank reviews the payment'],
  },
  'her gig marked as done': {
    prepare: then(taken, 'ben', 'mark-done'),
    mine: [CONFIRM, PROBLEM],
    theirs: ['Ben cancels', 'Ben drops out and Cat accepts', 'Ben blocks Ann', 'the bank reviews the payment'],
  },
  'her gig she asked to cancel': {
    prepare: then(taken, 'ann', 'cancel'),
    mine: [CONFIRM],
    theirs: ['Ben agrees to cancel', 'Ben declines to cancel', 'Ben cancels', 'Ben marks it done'],
  },
  'a gig nearby': {
    prepare: ({ ben }, title) => paidGig(ben, title),
    mine: [[/^Accept for \$/, 'Accept this gig?', 'Accept']],
    theirs: ['Ben cancels', 'Ben rewords it', 'Cat accepts', 'Ben blocks Ann', 'the bank reviews the payment'],
  },
  'a gig she does': {
    prepare: helping,
    mine: [DONE, DROP],
    theirs: ['Ben cancels', 'Ben confirms it', 'Ben blocks Ann', 'the bank reviews the payment'],
  },
  'a gig she marked as done': {
    prepare: then(helping, 'ann', 'mark-done'),
    mine: [DROP],
    theirs: ['Ben confirms it', 'Ben reports a problem', 'Ben cancels', 'Ben blocks Ann', 'the bank reviews the payment'],
  },
  'a gig she is asked to cancel': {
    prepare: then(helping, 'ben', 'cancel'),
    mine: [AGREE, DECLINE],
    theirs: ['Ben confirms it', 'Ben blocks Ann', 'the bank reviews the payment'],
  },
};

/** Once nothing has changed for a while. Everything she is told meanwhile goes into `told`. */
async function settled(ann: Phone, told: string[] = []) {
  let before = '';
  for (let same = 0; same < 4; ) {
    await pause(150);
    await ann.rest();
    while (ann.device.dialogs.length) {
      const { title, message, buttons } = ann.device.dialogs[ann.device.dialogs.length - 1];
      told.push(`${title}: ${message}`);
      // "Cancel", "Not now" and "OK" come first
      await ann.answer(title, buttons[0]?.text ?? 'OK');
    }
    const now = ann.lines().join('\n');
    same = now === before ? same + 1 : 0;
    before = now;
  }
  return before;
}

let server: ServerTrouble;
beforeAll(async () => {
  server = await ServerTrouble.start();
});
afterAll(() => server.stop());

let tries = 0;
test.each(Object.keys(pages).filter((name) => !process.env.ONLY || name.includes(process.env.ONLY)))(
  'on the page of %s',
  async (name) => {
    const { prepare, mine, theirs } = pages[name];
    const home = somewhere();
    const ann = await newcomer(phoneFor('Ann', server), home);
    const [ben, cat] = [await newcomer(phoneFor('Ben'), home), await newcomer(phoneFor('Cat'), home)];
    for (const phone of [ann, ben, cat]) await setUpPayouts(phone);
    const people: People = { ann, ben, cat, annId: (await ann.call('get', '/users/me')).user.id };
    for (const phone of [ben, cat]) await phone.closeApp();

    const wrong: string[] = [];
    let pair = 0;
    for (const [button, question, answer] of mine) {
      for (const other of theirs.filter((one) => one.includes(process.env.PAIRS ?? ''))) {
        for (const when of ['asked', 'answered'] as const) {
          // One of three, and another one for each page
          if (!ALL && (pair++ + Object.keys(pages).indexOf(name) + 1) % 3) continue;
          const title = `Errand ${++tries}`;
          const told: string[] = [];
          const what = `${name}: Ann "${answer}", ${when === 'asked' ? 'asked if she is sure' : 'before she hears back'}, ${other}`;
          try {
            const gig = { id: await prepare(people, title), title };
            ann.device.tapNotification(gig.id);
            await ann.sees(title);
            await ann.sees('Requester');
            await settled(ann);
            await ann.tap(button);
            await ann.until(() => ann.device.dialogs.some((d) => d.title === question), `to be asked "${question}"`);
            const refused = async () => {
              try {
                await does[other](people, gig);
                return '';
              } catch (error: any) {
                if (!error.response) throw error;
                return error.response.data.message;
              }
            };
            let no = '';
            if (when === 'asked') {
              no = await refused();
              await pause(600);
              // The news comes over the question on an iPhone
              const top = () => ann.device.dialogs[ann.device.dialogs.length - 1];
              while (ann.device.dialogs.some((d) => d.title === question) && top().title !== question) {
                told.push(`(over the question) ${top().title}: ${top().message}`);
                await ann.answer(top().title, top().buttons[0]?.text ?? 'OK');
              }
              if (top()) await ann.answer(question, answer);
              else told.push('(the question is gone)');
            } else {
              const release = server.hold(new RegExp(`^POST /orders/${gig.id}/`));
              await ann.answer(question, answer);
              await ann.until(() => release.answered(), 'for the server to have done it');
              no = await refused();
              await pause(600);
              release();
            }
            const live = await settled(ann, told);
            await ann.goHome();
            ann.putAway();
            await ann.closeApp();
            await ann.openApp();
            await ann.sees('Gigs near you');
            ann.device.tapNotification(gig.id);
            await pause(300);
            const anew = await settled(ann);
            const [row] = database('SELECT status, "paymentStatus" AS paid FROM orders WHERE id = $1', [gig.id]);
            if (process.env.SAID) {
              appendFileSync(process.env.SAID, `## ${what}${no && ` (refused: ${no})`}\n${told.map((t) => `  - ${t}\n`).join('')}  = ${row.status} ${row.paid}\n`);
            }
            // To her it is "your bank" when the gig is hers
            if (name.startsWith('her') && told.some((text) => text.includes("requester's bank"))) wrong.push(`${what}\ntold: ${told.join(' | ')}`);
            // Her own answer may come after the news that it is over
            if (row.status === 'CANCELLED' && told[told.length - 1]?.includes('We asked your helper')) wrong.push(`${what}\nlast told: ${told.join(' | ')}`);
            if (live !== anew) wrong.push(`${what}\n--- live\n${live}\n--- anew\n${anew}`);
          } catch (error: any) {
            wrong.push(`${what}\n${error.message.slice(0, 800)}`);
          }
          server.calm();
          await ann.goHome().catch(() => undefined);
          // None of it counts towards what one person may do in a day
          database(`UPDATE orders SET status = 'CANCELLED', "paidCancelAt" = NULL WHERE title = $1`, [title]);
          database('DELETE FROM user_blocks WHERE "blockedId" = $1', [people.annId]);
        }
      }
    }
    expect(wrong).toEqual([]);
  },
  ALL ? 600_000 : 120_000,
);
