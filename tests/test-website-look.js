// The website in a browser: what the other two website tests do not look at.
//   node tests/test-website-look.js
// Needs Playwright, else skipped. CI has no Playwright, so run it by hand.
const assert = require('assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');

const SITE = path.resolve(__dirname, '..', 'website');
const PAGES = [...fs.readdirSync(SITE), ...fs.readdirSync(path.join(SITE, 'payouts')).map((f) => `payouts/${f}`)]
  .filter((f) => f.endsWith('.html'))
  .map((file) => '/' + file.replace(/(index)?\.html$/, ''));

const tests = [];
const look = (name, run) => tests.push({ name, run });

async function open(world, address, width, times = 1) {
  const context = await world.browser.newContext({ viewport: { width, height: 800 }, reducedMotion: 'reduce' });
  const problems = [];
  const tab = await context.newPage();
  tab.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  tab.on('pageerror', (e) => problems.push(e.message));
  tab.on('request', (r) => !r.url().startsWith(world.base) && !r.url().startsWith('data:') && problems.push(`asks ${r.url()}`));
  await tab.goto(world.base + address, { waitUntil: 'load' });
  if (times !== 1) {
    await tab.evaluate((by) => {
      const sizes = [...document.querySelectorAll('body *')].map((e) => [e, parseFloat(getComputedStyle(e).fontSize)]);
      for (const [element, size] of sizes) element.style.fontSize = `${size * by}px`;
    }, times);
  }
  return { tab, problems, close: () => context.close() };
}

/** Words below the bottom of a box that hides what does not fit. */
function cutAtTheBottom() {
  const bad = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node.parentElement;
    if (!node.textContent.trim() || element.closest('script,style,svg') || !element.checkVisibility()) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (let up = element; up && up !== document.body; up = up.parentElement) {
      if (!['hidden', 'clip'].includes(getComputedStyle(up).overflowY)) continue;
      const floor = up.getBoundingClientRect().bottom;
      if ([...range.getClientRects()].some((box) => box.bottom > floor + 1)) bad.add(node.textContent.trim().slice(0, 40));
    }
  }
  return [...bad];
}

look('no box cuts off the bottom of its words, also with large text', async (world) => {
  const bad = {};
  for (const times of [1, 2]) {
    for (const width of [320, 390, 768, 1280]) {
      for (const address of PAGES) {
        const { tab, close } = await open(world, address, width, times);
        const cut = await tab.evaluate(cutAtTheBottom);
        if (cut.length) bad[`${address} at ${width}px, text x${times}`] = cut;
        await close();
      }
    }
  }
  assert.deepEqual(bad, {});
});

// WCAG 2.5.8: a small target may stand only where a 24 px circle on it touches no other
look('small things to tap are not crowded', async (world) => {
  const bad = {};
  for (const width of [320, 390, 768, 1280]) {
    for (const address of PAGES) {
      const { tab, close } = await open(world, address, width);
      const crowded = await tab.evaluate(() => {
        const all = [...document.querySelectorAll('a[href],button,input,summary')]
          .filter((e) => e.checkVisibility({ visibilityProperty: true }))
          // A link that wraps has one box per line
          .flatMap((e) => [...e.getClientRects()].map((box) => [e, box]))
          .filter(([, box]) => box.width);
        return all
          .filter(([e, box]) => {
            if (Math.min(box.width, box.height) >= 24) return false;
            const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
            return all.some(([other, o]) => other !== e && Math.hypot(Math.max(o.left - x, 0, x - o.right), Math.max(o.top - y, 0, y - o.bottom)) < 12);
          })
          .map(([e]) => e.textContent.trim().slice(0, 30));
      });
      if (crowded.length) bad[`${address} at ${width}px`] = crowded;
      await close();
    }
  }
  assert.deepEqual(bad, {});
});

look('no page logs an error or asks another host for anything', async (world) => {
  const bad = {};
  for (const address of PAGES) {
    const { tab, problems, close } = await open(world, address, 1280);
    // Lazy pictures are asked for too
    await tab.evaluate(() => Promise.all([...document.images].map((i) => ((i.loading = 'eager'), i.decode()))));
    if (problems.length) bad[address] = problems;
    await close();
  }
  assert.deepEqual(bad, {});
});

function serve() {
  const types = { '.png': 'image/png', '.svg': 'image/svg+xml', '.css': 'text/css', '.woff2': 'font/woff2' };
  const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://site');
    const name = pathname.endsWith('/') ? `${pathname}index.html` : pathname;
    const file = [name, `${name}.html`].map((n) => path.join(SITE, n)).find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
    if (!file) return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': types[path.extname(file)] ?? 'text/html; charset=utf-8' }).end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function main() {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    return console.log(`Playwright is not installed: ${tests.length} skipped`);
  }
  const server = await serve();
  const world = { base: `http://127.0.0.1:${server.address().port}`, browser: await chromium.launch() };
  let failed = 0;
  for (const { name, run } of tests) {
    try {
      await run(world);
      console.log(`✅ ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`❌ ${name}\n   ${error.message.replace(/\n/g, '\n   ')}`);
    }
  }
  console.log(`\n${tests.length - failed} passed, ${failed} failed, 0 skipped`);
  await world.browser.close();
  server.close();
  process.exitCode = failed ? 1 : 0;
}

main();
