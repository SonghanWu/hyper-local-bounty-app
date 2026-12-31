// The website: links, what it promises against the source, and how it looks on a phone.
//   node tests/test-website.js
// The first part is plain node. The second needs Playwright and is skipped without it.
const assert = require('assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'website');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const tests = [];
const test = (name, run, browser = false) => tests.push({ name, run, browser });
const look = (name, run) => test(name, run, true);

// ── The pages ──────────────────────────────────────────────────────────

const FILES = [...fs.readdirSync(SITE), ...fs.readdirSync(path.join(SITE, 'payouts')).map((f) => `payouts/${f}`)].filter(
  (f) => f.endsWith('.html'),
);
const PAGES = FILES.map((file) => '/' + file.replace(/(index)?\.html$/, ''));
const source = (file) => read(`website/${file}`);
/** What a person reads: no styles, scripts, drawings or tags. */
const words = (html) =>
  html
    .replace(/<(style|script|svg)[\s\S]*?<\/\1>|<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
const ALL = FILES.map((f) => words(source(f))).join(' ');

const configs = ['vercel.json', 'website/vercel.json'].map((f) => JSON.parse(read(f)));

/** The file the host would serve for this address, or null. */
function fileFor(pathname) {
  const rewrite = configs[0].rewrites.find((r) => r.source === pathname);
  const wanted = rewrite ? rewrite.destination : pathname;
  const name = wanted.endsWith('/') ? `${wanted}index.html` : wanted;
  return [name, `${name}.html`].map((n) => path.join(SITE, n)).find((f) => fs.existsSync(f) && fs.statSync(f).isFile()) ?? null;
}

const scheme = JSON.parse(read('mobile/app.json')).expo.scheme;

test('every link, picture and anchor on the site leads somewhere', () => {
  const broken = [];
  for (const [i, file] of FILES.entries()) {
    for (const [, link] of source(file).matchAll(/\s(?:href|src)="([^"]*)"/g)) {
      if (/^(mailto:|https:\/\/)/.test(link)) continue;
      if (link.startsWith(`${scheme}://`)) continue;
      const url = new URL(link, `http://site${PAGES[i]}`);
      const target = url.host === 'site' && fileFor(url.pathname);
      const anchor = url.hash.slice(1);
      if (!target || (anchor && !fs.readFileSync(target, 'utf8').includes(`id="${anchor}"`))) broken.push(`${file}: ${link}`);
    }
  }
  assert.deepEqual(broken, []);
});

test('the addresses the app and the server send people to exist', () => {
  const links = read('mobile/src/utils/links.ts');
  const site = links.match(/SITE = '([^']+)'/)[1];
  const used = [
    ...[...links.matchAll(/`\$\{SITE\}([^`]+)`/g)].map((m) => site + m[1]),
    ...[...read('backend/src/payments/payments.service.ts').matchAll(/'(https:\/\/pin-gig\.com\/[^']+)'/g)].map((m) => m[1]),
  ];
  assert.ok(used.length >= 5, `only found ${used}`);
  assert.deepEqual(used.filter((url) => !fileFor(new URL(url).pathname)), []);
});

test('both host settings serve the privacy page', () => {
  for (const config of configs) {
    assert.equal(config.cleanUrls, true);
    assert.deepEqual(config.rewrites, [{ source: '/privacy', destination: '/privacy.html' }]);
  }
});

test('the pages after Stripe payout setup lead back to the app', () => {
  for (const file of ['payouts/done.html', 'payouts/retry.html']) {
    assert.ok(source(file).includes(`href="${scheme}://`), `${file} has no ${scheme}:// link`);
  }
});

test('the home page leads to Support, Terms, Privacy and account deletion', () => {
  const missing = ['/support', '/terms', '/privacy', '/delete-account'].filter((p) => !source('index.html').includes(`href="${p}"`));
  assert.deepEqual(missing, []);
});

// ── What the pages promise ─────────────────────────────────────────────

const payments = read('backend/src/payments/payments.service.ts');
const orders = read('backend/src/orders/orders.service.ts');
const setting = (name) => Number(payments.match(new RegExp(`'${name}', ([\\d.]+)`))[1]);
const hours = (name) => Number(orders.match(new RegExp(`${name} = (\\d+) \\* 60 \\* 60 \\* 1000`))[1]);
const FEE = setting('PLATFORM_FEE_PERCENTAGE');
const MIN = setting('MIN_REWARD_USD');
const MAX = setting('MAX_REWARD_USD');
const PAYOUT = setting('MIN_PAYOUT_USD');
const DONE = hours('DONE_RESPONSE_MS');
const CANCEL = hours('CANCEL_RESPONSE_MS');
const REVIEW = Number(orders.match(/'AI_DISPUTE_DELAY_HOURS', (\d+)/)[1]);
const found = (pattern) => [...ALL.matchAll(pattern)].map((m) => Number(m[1]));

test('the deployed server does not change the amounts the pages give', () => {
  const task = read('ecs/task-definition.json');
  assert.doesNotMatch(task, /PLATFORM_FEE|_REWARD_USD|MIN_PAYOUT|AI_DISPUTE_DELAY|STRIPE_CONNECT_(RETURN|REFRESH)/);
});

test('rewards, fee and payout amounts on the pages match the server', () => {
  assert.ok(ALL.includes(`between $${MIN} and $${MAX}`), 'reward limits');
  assert.deepEqual([...new Set(found(/reach(?:es)? \$(\d+)|at least \$(\d+)/g).filter(Boolean))], [PAYOUT]);
  assert.deepEqual(found(/(\d+)% (?:service |platform )?fee/g).filter((p) => p !== FEE), []);
  assert.match(orders, /getUTCDate\(\) !== 1/);
  assert.match(ALL, /on the 1st/);
});

test('no page shows a reward the app would refuse', () => {
  const refused = found(/\$(\d+(?:\.\d+)?)/g).filter((n) => n !== PAYOUT && (n < MIN || n > MAX));
  assert.deepEqual(refused, [], `rewards are $${MIN} to $${MAX}`);
});

test('the fee is shown before paying, as the Terms say', () => {
  assert.match(words(source('terms.html')), /service fee is shown in the App before you pay/);
  assert.match(read('mobile/src/screens/HomeScreen.tsx'), /rewardHint=[\s\S]{0,400}platformFeePercentage\}% fee/);
});

test('the waiting times on the pages match the server', () => {
  const allowed = [REVIEW, CANCEL, DONE];
  assert.deepEqual(found(/(\d+) hours/g).filter((h) => !allowed.includes(h)), []);
  for (const file of ['terms.html', 'support.html']) {
    const text = words(source(file));
    for (const promise of [
      new RegExp(`${DONE} hours`),
      new RegExp(`(respond|response)[^.]* within ${CANCEL} hours|within ${CANCEL} hours, the gig is cancelled`),
      new RegExp(`after ${REVIEW} hours`, 'i'),
    ]) {
      assert.match(text, promise, `${file} says nothing like ${promise}`);
    }
  }
});

const APP = ['screens', 'utils', 'services', 'components', 'navigation']
  .flatMap((dir) =>
    fs
      .readdirSync(path.join(ROOT, 'mobile/src', dir), { recursive: true })
      .filter((f) => /\.tsx?$/.test(f))
      .map((f) => read(`mobile/src/${dir}/${f}`)),
  )
  .join('\n')
  .toLowerCase();
/** A button, tab or title the app really has, whatever its capitals. */
const inApp = (name) => [`'${name}'`, `"${name}"`, `>${name}<`].some((s) => APP.includes(s.toLowerCase()));

test('the buttons and tabs the pages name are in the app', () => {
  const named = new Set();
  for (const file of FILES) {
    const html = source(file);
    // Bold words inside an instruction, not the headings of a list
    for (const [, name] of html.matchAll(/(?:[Tt]ap|[Cc]hoose|under|\bthe|also) <strong>([^<:]+)<\/strong>/g)) named.add(name);
    for (const [, name] of words(html).matchAll(/tap "([^"]+)"/g)) named.add(name);
  }
  assert.ok(named.size >= 5, `only found ${[...named]}`);
  const missing = [...named]
    .flatMap((name) => name.split('→').map((part) => part.trim()))
    // The menu is a picture, and "Block" is "Block user" there
    .filter((name) => name !== '⋯' && !inApp(name) && !(name === 'Block' && inApp('Block user')));
  assert.deepEqual(missing, []);
});

test('the home page says the requester pays when posting, not when confirming', () => {
  assert.doesNotMatch(words(source('index.html')), /Confirm & pay/);
});

test('the Privacy Policy mentions notifications about messages only if there are any', () => {
  const chat = fs.readdirSync(path.join(ROOT, 'backend/src/chat')).map((f) => read(`backend/src/chat/${f}`)).join('');
  const promised = /push notifications about [^.]*messages/.test(words(source('privacy.html')));
  assert.equal(promised, /notificationsService|sendToUser/i.test(chat));
});

// ── On a phone ─────────────────────────────────────────────────────────

/** Words that stick out of the screen or are cut off by their box. */
function cutOff() {
  const wide = document.documentElement.clientWidth;
  const bad = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node.parentElement;
    if (!node.textContent.trim() || element.closest('script,style') || !element.checkVisibility()) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const box of range.getClientRects()) {
      let [left, right] = [0, wide];
      for (let up = element; up && up !== document.body; up = up.parentElement) {
        if (getComputedStyle(up).overflowX === 'visible') continue;
        const frame = up.getBoundingClientRect();
        [left, right] = [Math.max(left, frame.left), Math.min(right, frame.right)];
      }
      if (box.width && (box.left < left - 1 || box.right > right + 1)) bad.push(node.textContent.trim().slice(0, 40));
    }
  }
  return [...new Set(bad)];
}

const sideways = () => document.documentElement.scrollWidth - document.documentElement.clientWidth;

/** As a phone set to large text does: every letter bigger, the screen the same. */
function largeText(times) {
  const sizes = [...document.querySelectorAll('body *')].map((e) => [e, parseFloat(getComputedStyle(e).fontSize)]);
  for (const [element, size] of sizes) element.style.fontSize = `${size * times}px`;
}

async function open(browser, base, page, width, problems) {
  const tab = await browser.newPage({ viewport: { width, height: 700 } });
  tab.on('console', (m) => m.type() === 'error' && problems.push(`${page}: ${m.text()}`));
  tab.on('pageerror', (e) => problems.push(`${page}: ${e.message}`));
  // Nothing leaves this machine
  await tab.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => route.abort());
  tab.on('response', (r) => r.status() >= 400 && problems.push(`${page}: ${r.status()} ${r.url()}`));
  await tab.goto(base + page, { waitUntil: 'load' });
  return tab;
}

look('every page opens without errors', async ({ browser, base }) => {
  const problems = [];
  for (const page of [...PAGES, '/privacy.html']) {
    const tab = await open(browser, base, page, 390, problems);
    await tab.waitForTimeout(200);
    await tab.close();
  }
  assert.deepEqual(problems, []);
});

for (const [say, times] of [['', 1], [' with large text', 1.6]]) {
  look(`every page fits a phone screen${say}`, async ({ browser, base }) => {
    const bad = {};
    for (const width of [320, 390]) {
      for (const page of PAGES) {
        const tab = await open(browser, base, page, width, []);
        if (times !== 1) await tab.evaluate(largeText, times);
        const [over, cut] = [await tab.evaluate(sideways), await tab.evaluate(cutOff)];
        if (over > 0 || cut.length) bad[`${page} at ${width}px`] = { over, cut: cut.slice(0, 6) };
        await tab.close();
      }
    }
    assert.deepEqual(bad, {});
  });
}

look('the links within the home page bring their heading into view', async ({ browser, base }) => {
  const tab = await open(browser, base, '/', 1100, []);
  for (const anchor of ['#how', '#money', '#stamps', '#questions', '#contact']) {
    await tab.click(`nav a[href="${anchor}"]`);
    await tab.waitForFunction(
      (id) => {
        const heading = document.querySelector(`${id} h2`);
        const bar = document.querySelector('nav').getBoundingClientRect().bottom;
        const { top, bottom } = heading.getBoundingClientRect();
        return top >= bar && bottom <= innerHeight;
      },
      anchor,
      { timeout: 10_000 },
    );
  }
  await tab.close();
});

test('the home page works out the helper\'s share with the fee the server takes', () => {
  assert.equal(Number(source('index.html').match(/const FEE = ([\d.]+)/)[1]) * 100, FEE);
  assert.match(source('index.html'), new RegExp(`min="${MIN}" max="${MAX}"`));
});

look('tapping a coin on the street shows that gig, and the slider the helper\'s share', async ({ browser, base }) => {
  const tab = await open(browser, base, '/', 1100, []);
  await tab.click('.pin[data-reward="60"]');
  assert.equal(await tab.textContent('#gigTitle'), 'Carry a couch up two floors');
  assert.equal(await tab.textContent('#gigCut'), `$${(60 * (1 - FEE / 100)).toFixed(2)}`);
  await tab.fill('#reward', '100');
  assert.equal(await tab.textContent('#helperGets'), `$${(100 - FEE).toFixed(2)}`);
  await tab.close();
});

look('every coin on the street stands on something, at any width', async ({ browser, base }) => {
  const floating = [];
  for (const width of [390, 768, 1100, 1440, 1920]) {
    const tab = await open(browser, base, '/', width, []);
    await tab.addStyleTag({ content: '.pin, .bike { animation: none !important; } .bike { display: none; }' });
    floating.push(...await tab.evaluate((wide) => {
      const behind = ['#a9c9ef', '#8fd6b8', '#fff']; // the far houses, the hill and the clouds
      document.querySelector('.street').scrollIntoView({ block: 'center', behavior: 'instant' });
      const pins = [...document.querySelectorAll('.pin')].filter((pin) => pin.offsetWidth);
      return pins.filter((pin) => {
        const { left, width: across, bottom } = pin.getBoundingClientRect();
        const under = document.elementFromPoint(left + across / 2, bottom + 3);
        const fill = under?.closest('[fill]')?.getAttribute('fill');
        return !under?.closest('.town') || !fill || behind.includes(fill);
      }).map((pin) => `${pin.dataset.title} at ${wide}px`);
    }, width));
    await tab.close();
  }
  assert.deepEqual(floating, []);
});

look('tapping the mail address on the home page says it was copied', async ({ browser, base }) => {
  const tab = await open(browser, base, '/', 390, []);
  await tab.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await tab.click('#copyBtn');
  await tab.waitForSelector('text=✓ Copied!');
  assert.equal(await tab.evaluate(() => navigator.clipboard.readText()), 'team@pin-gig.com');
  await tab.close();
});

// ── Running them ───────────────────────────────────────────────────────

function serve() {
  const server = http.createServer((request, response) => {
    const file = fileFor(new URL(request.url, 'http://site').pathname);
    // Browsers ask for an icon by themselves
    if (!file) return response.writeHead(request.url === '/favicon.ico' ? 204 : 404).end();
    const type = { '.png': 'image/png', '.svg': 'image/svg+xml', '.css': 'text/css', '.woff2': 'font/woff2' }[path.extname(file)] ?? 'text/html; charset=utf-8';
    response.writeHead(200, { 'Content-Type': type }).end(fs.readFileSync(file));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function main() {
  let chromium = null;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    console.log('Playwright is not installed: the pages are not looked at in a browser.');
  }
  const world = {};
  let server;
  if (chromium) {
    server = await serve();
    world.base = `http://127.0.0.1:${server.address().port}`;
    world.browser = await chromium.launch();
  }
  let failed = 0;
  let skipped = 0;
  for (const { name, run, browser } of tests) {
    if (browser && !chromium) {
      skipped += 1;
      continue;
    }
    try {
      await run(world);
      console.log(`✅ ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`❌ ${name}\n   ${error.message.replace(/\n/g, '\n   ')}`);
    }
  }
  console.log(`\n${tests.length - failed - skipped} passed, ${failed} failed, ${skipped} skipped`);
  await world.browser?.close();
  server?.close();
  process.exit(failed ? 1 : 0);
}

main();
