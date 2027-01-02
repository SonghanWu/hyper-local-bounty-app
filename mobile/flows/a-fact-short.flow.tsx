/**
 * The app on a phone is older or newer than the server, and old gigs know less than
 * new ones. So each fact in each answer a page uses is left out once (or null, with
 * AS=null): the app stays open, and shows nothing like "undefined" or "NaN".
 *
 * Every 15th fact by default, ALL=1 takes each, PAGE=Wallet those of one page.
 */
import { ServerTrouble } from './support';
import { busyAnn, PAGES, settled } from './support/pages';

const ALL = process.env.ALL === '1';
const NOTHING = process.env.AS === 'null' ? null : undefined;
const UGLY = /undefined|\bnull\b|\bNaN\b|Invalid [Dd]ate|\[object/;

/** No gig is without these. */
const ALWAYS = /(^|\.)(id|title|rewardAmount|createdAt|distance|requester|(requester|helper)\.name)$/;

/** "orders[].title": each place once, whichever item of a list it is in. */
function facts(body: unknown, at = ''): string[] {
  if (Array.isArray(body)) return body.flatMap((item) => facts(item, `${at}[]`));
  if (!body || typeof body !== 'object') return [];
  return Object.entries(body).flatMap(([name, value]) => {
    const here = at ? `${at}.${name}` : name;
    return [here, ...facts(value, here)];
  });
}

function without(body: any, path: string): any {
  const steps = path.replace(/\[\]/g, '.[]').split('.').filter(Boolean);
  const go = (value: any, [step, ...rest]: string[]): any => {
    if (value === null || value === undefined) return value;
    if (step === '[]') return Array.isArray(value) ? value.map((item) => go(item, rest)) : value;
    return { ...value, [step]: rest.length ? go(value[step], rest) : NOTHING };
  };
  return go(body, steps);
}

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

const pages = Object.keys(PAGES).filter((page) => !process.env.PAGE || page === process.env.PAGE);

test.each(pages)(
  '%s: a fact that is missing closes nothing',
  async (page) => {
    const { ann } = await busyAnn(server);
    const open = async () => {
      await ann.openApp();
      await ann.sees('Gigs near you');
      await PAGES[page](ann);
    };
    await ann.closeApp();
    const plain = (route: string) => route.replace(/\?.*/, '').replace(/[0-9a-f-]{36}/, ':id');
    const known = new Map<string, Set<string>>();
    server.rewrite = (route, body) => {
      if (route.startsWith('GET')) known.set(plain(route), new Set([...(known.get(plain(route)) ?? []), ...facts(body)]));
      return body;
    };
    await open();
    await settled(ann);
    const all = [...known].flatMap(([route, paths]) => [...paths].filter((path) => !ALWAYS.test(path)).map((path) => [route, path]));
    expect(all.length).toBeGreaterThan(15);

    const wrong: string[] = [];
    for (let i = pages.indexOf(page); i < all.length; i += ALL ? 1 : 15) {
      const [route, path] = all[i];
      await ann.closeApp();
      server.rewrite = (asked, body) => (plain(asked) === route ? without(body, path) : body);
      try {
        await ann.openApp();
        await ann.until(() => ann.reads('Gigs near you') || ann.reads('New to PinGig?'), 'for the first page');
        // Without the gig's name or its helper some pages can't be reached
        await PAGES[page](ann).catch((error) => {
          if (!/ waited /.test(error.message)) throw error;
        });
        const ugly = (await settled(ann, 4)).split('\n').filter((line) => UGLY.test(line));
        if (ugly.length) wrong.push(`${route} ${path}: ${ugly.join(' | ')}`);
      } catch (error: any) {
        wrong.push(`${route} ${path}: ${error.message.slice(0, 300)}`);
        // Or every later one would be blamed for it
        (ann as unknown as { crash?: Error }).crash = undefined;
      }
      if (ALL) process.stdout.write(`${i}/${all.length} ${wrong.length} ${wrong[wrong.length - 1] ?? ''}\n`);
    }
    expect(wrong).toEqual([]);
  },
  ALL ? 1_500_000 : 120_000,
);
