/**
 * Every page asks the server for several things. Each of them gets an error page
 * once, in turn: either the person is told, or the page ends up as it is on a good
 * day, by itself. What is missing without a word looks as if it did not exist.
 */
import { ServerTrouble } from './support';
import type { Tapped } from './support/device';
import { busyAnn, PAGES, settled } from './support/pages';

/** Longer than a page waits before it asks again. */
const SOON_MS = 20_000;
/** How often each is refused before it is answered. */
const TIMES = Number(process.env.TIMES ?? 1);

let server: ServerTrouble;
beforeEach(async () => {
  server = await ServerTrouble.start();
});
afterEach(() => server.stop());

/** Opened by a tapped notification, with the app closed. */
const TAPPED: Record<string, (orderId: string) => Tapped> = {
  'news of a gig': (orderId) => ({ type: 'ORDER_UPDATE', orderId }),
  'a message': (orderId) => ({ type: 'CHAT_MESSAGE', orderId }),
};

test.each([...Object.keys(PAGES), ...Object.keys(TAPPED)])('%s: whatever could not be loaded is told of, or there soon after', async (page) => {
  const { ann, id } = await busyAnn(server);
  const open = async () => {
    ann.device.startedFrom = TAPPED[page]?.(id) ?? null;
    await ann.openApp();
    if (TAPPED[page]) return;
    await ann.sees('Gigs near you');
    await PAGES[page](ann);
  };
  await ann.closeApp();
  server.asked.length = 0;
  await open();
  const good = await settled(ann);
  const routes = [...new Set(server.asked.filter((each) => each.startsWith('GET')))];
  expect(routes.length).toBeGreaterThan(1);
  expect(good).not.toMatch(/Try again|Couldn't/);
  if (TAPPED[page]) expect(good).toContain('Rake the leaves');

  const wrong: string[] = [];
  for (const route of routes) {
    await ann.closeApp();
    server.calm();
    const hits = server.hits;
    const exactly = { test: (each: string) => each === route } as RegExp;
    server.on(exactly, process.env.LATE ? { delayMs: 4000 } : { status: 502, times: TIMES });
    let told = false;
    try {
      await open();
    } catch (error) {
      if (!ann.device.dialogs.length && !ann.hasButton('Try again')) wrong.push(`${route}: ${error}`);
      continue;
    }
    for (const end = Date.now() + SOON_MS; !told && ann.lines().join('\n') !== good && Date.now() < end; await ann.rest()) {
      told = ann.device.dialogs.length > 0 || ann.hasButton('Try again');
    }
    const now = ann.lines();
    if (!told && now.join('\n') !== good) {
      const missing = good.split('\n').filter((line) => !now.includes(line));
      const extra = now.filter((line) => !good.split('\n').includes(line));
      wrong.push(`${route} (met ${server.hits - hits}): missing ${JSON.stringify(missing)}, instead ${JSON.stringify(extra)}`);
    }
  }
  expect(wrong).toEqual([]);
});
