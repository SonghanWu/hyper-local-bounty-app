// The website again, from two sides: is every claim true of the code, and can every visitor use the pages.
//   node tests/test-website-truth.js
// Numbers and lists are read out of the code. Links and fit at 390 px are in test-website.js.
const assert = require('assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const SITE = path.join(ROOT, 'website');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const readAll = (dir) =>
  fs.readdirSync(path.join(ROOT, dir), { recursive: true })
    .filter((f) => /\.tsx?$/.test(f) && !/\.spec\.ts$/.test(f))
    .map((f) => read(path.join(dir, f)))
    .join('\n');

const tests = [];
const test = (name, run, browser = false) => tests.push({ name, run, browser });
const look = (name, run) => test(name, run, true);

const FILES = [...fs.readdirSync(SITE), ...fs.readdirSync(path.join(SITE, 'payouts')).map((f) => `payouts/${f}`)].filter(
  (f) => f.endsWith('.html'),
);
const PAGES = FILES.map((file) => '/' + file.replace(/(index)?\.html$/, ''));
const source = (file) => read(`website/${file}`);
const words = (html) =>
  html
    .replace(/<(style|script|svg)[\s\S]*?<\/\1>|<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
const page = (name) => words(source(`${name}.html`));
const HOME = page('index');
const PRIVACY = page('privacy');
const ALL = FILES.map((f) => words(source(f))).join(' ');

const SERVER = readAll('backend/src');
const APP = readAll('mobile/src') + read('mobile/App.tsx');
const orders = read('backend/src/orders/orders.service.ts');
const payments = read('backend/src/payments/payments.service.ts');
const gateway = read('backend/src/payments/stripe-gateway.ts');
const users = read('backend/src/users/users.service.ts');
const stamps = read('backend/src/users/stamps.ts');
const notifications = read('backend/src/notifications/notifications.service.ts');

const found = (text, pattern, what) => {
  const match = text.match(pattern);
  assert.ok(match, `the code no longer has ${what}; update this test`);
  return match[1];
};
const FEE = () => Number(found(payments, /'PLATFORM_FEE_PERCENTAGE', ([\d.]+)/, 'the fee'));
const share = (reward) => (reward * (1 - FEE() / 100)).toFixed(2);

// ── What the pages say, against the code ───────────────────────────────

test('the amounts shown before anything is touched are the fee the server takes', () => {
  const html = source('index.html');
  const card = Number(html.match(/id="gigReward">\$(\d+)/)[1]);
  const slider = Number(html.match(/id="rewardOut">\$(\d+)/)[1]);
  assert.equal(html.match(/id="gigCut">\$([\d.]+)/)[1], share(card));
  assert.equal(html.match(/id="helperGets">\$([\d.]+)/)[1], share(slider));
  assert.equal(Number(html.match(/id="feeIs">(\d+)%/)[1]), FEE());
});

test('the home page does not say the helper gets the whole reward while a fee is taken off', () => {
  if (FEE() > 0) assert.doesNotMatch(HOME, /The reward is yours/, `the helper gets the reward minus ${FEE()}%`);
});

test('the stamps on the home page are the ones the server gives, in its words', () => {
  const real = [...stamps.matchAll(/name: '([^']+)',\s+how: '([^']+?)\.?',/g)].map(([, name, how]) => `${name}: ${how}`);
  const shown = [...source('index.html').matchAll(/<strong>([^<]+)<\/strong><span>([^<]+)<\/span><\/li>/g)].map(
    ([, name, how]) => `${name}: ${how}`,
  );
  assert.deepEqual(shown.sort(), real.sort());
  const spelled = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];
  assert.ok(HOME.includes(`${spelled[real.length]} little pictures`), `there are ${real.length} stamps`);
});

test('the Privacy Policy gives the real length of nearby alerts and names the switch that stops them', () => {
  const day = Number(found(notifications, /POSITION_COUNTS_MS = (\d+) \* 60 \* 60 \* 1000/, 'the alert window'));
  assert.match(PRIVACY, new RegExp(`for ${day} hours after that we use it to notify you`));
  const label = PRIVACY.match(/turning off "([^"]+)"/)[1];
  assert.ok(APP.includes(label), `no "${label}" in the app`);
});

test('the time to ask for a person is the one the decision mail gives', () => {
  const days = found(orders, /email team@pin-gig\.com within (\d+) days/, 'the appeal time');
  for (const file of ['privacy', 'terms', 'support']) assert.match(page(file), new RegExp(`within ${days} days`), file);
});

test('the Privacy Policy lists everything about a gig that the dispute model is given', () => {
  const fields = found(orders, /const input: DisputeCase = \{([\s\S]*?)messages:/, 'the dispute case');
  const said = {
    title: /title/, description: /description/, rewardUsd: /reward/, acceptedAt: /accepted/, doneAt: /marked done/,
    disputedAt: /disputed/, cancelRequestedAt: /cancelled/, cancelDeclinedAt: /declines a cancellation/,
  };
  const missing = [...fields.matchAll(/^\s+(\w+)/gm)]
    .map((m) => m[1])
    .filter((f) => f !== 'kind' && !said[f]?.test(PRIVACY));
  assert.deepEqual(missing, []);
});

test('no page offers AI agents while the deployed server has them switched off', () => {
  if (!/"AGENT_API",\s*"value":\s*"on"/.test(read('ecs/task-definition.json'))) {
    assert.doesNotMatch(ALL, /AI agents?|MCP|agent key/i);
  }
});

test('the Privacy Policy names every outside company that gets data from the app or server', () => {
  const uses = {
    Stripe: /from 'stripe'|stripe-react-native/,
    'Amazon Web Services': /@aws-sdk\//,
    Bedrock: /client-bedrock-runtime/,
    Expo: /expo-server-sdk/,
    Google: /PROVIDER_GOOGLE|google\.com\/maps/,
    Apple: /maps\.apple\.com/,
  };
  const code = SERVER + APP;
  const unnamed = Object.entries(uses)
    .filter(([company, pattern]) => pattern.test(code))
    .filter(([company]) => !(company === 'Apple' ? /Apple Maps/ : company === 'Google' ? /Google Maps/ : new RegExp(company)).test(PRIVACY))
    .map(([company]) => company);
  assert.deepEqual(unnamed, [], 'the app shows Google or Apple maps and sends them a gig\'s exact spot');
});

test('the Privacy Policy says a position is removed on disconnect only if the server removes it', () => {
  const gatewayCode = read('backend/src/location/location.gateway.ts');
  const onDisconnect = found(gatewayCode, /async handleDisconnect[^{]*\{([\s\S]*?)\n  \}/, 'handleDisconnect');
  if (!/forgetLocation|updateUserLocation|redis/i.test(onDisconnect)) {
    assert.doesNotMatch(PRIVACY, /removed when you disconnect/, 'the position stays in the database after a disconnect');
  }
});

test('the Privacy Policy says the helper who takes a gig sees its exact location', () => {
  assert.match(orders, /if \(order\.helperId === viewerId\) return order;/);
  assert.match(PRIVACY, /(helper|accepts?)[^.]{0,120}exact|exact[^.]{0,120}(helper|accepts?)/i);
});

test('the Privacy Policy mentions profile photos only if someone can add one', () => {
  const canAdd = /avatar\??:/.test(readAll('backend/src/users/dto') + readAll('backend/src/auth/dto'));
  if (!canAdd) assert.doesNotMatch(PRIVACY, /add a phone number and profile photo|display name, profile photo/);
});

test('the Privacy Policy mentions ratings only if there are ratings', () => {
  // A field in a type is not a rating: no screen shows one and nothing on the server writes one
  if (!/\.rating\b/.test(APP)) assert.doesNotMatch(PRIVACY, /\bratings\b/);
});

test('what the deletion page says is erased, the server erases', () => {
  const erasing = found(users, /async deleteAccount[\s\S]*?(user\.email = null;[\s\S]*?)await manager\.save/, 'deleteAccount');
  for (const field of ['email', 'phone', 'name', 'avatar', 'lastLatitude', 'lastLongitude', 'expoPushToken']) {
    assert.match(erasing, new RegExp(`user\\.${field} = `), field);
  }
});

test('the deletion page says that Stripe keeps what it was given', () => {
  const gives = /customers\.create\(\{\s*email[^}]*name,/.test(gateway);
  const removes = /customers\.del|accounts\.del/.test(gateway);
  if (gives && !removes) assert.match(page('delete-account'), /Stripe/);
});

test('the payout return page does not claim that details were submitted', () => {
  // Stripe opens return_url whenever someone leaves its form, finished or not
  assert.match(gateway, /return_url: returnUrl/);
  assert.doesNotMatch(page('payouts/done'), /details were submitted|All set/);
});

test('Support tells someone who cannot log in about "Forgot password?"', () => {
  assert.match(APP, /label="Forgot password\?"/);
  assert.match(page('support'), /forgot(ten)? (your )?password/i);
});

test('the age is the same on the sign-up screen and every page that gives one', () => {
  const age = found(APP, /at least (\d+) and agree/, 'the age at sign-up');
  for (const file of ['index', 'privacy', 'terms']) {
    const given = [...page(file).matchAll(/(\d+) or older|at least (\d+) years|under (\d+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
    assert.ok(given.length, `${file} gives no age`);
    assert.deepEqual([...new Set(given)], [age], file);
  }
});

test('the site, the app and the server give the same contact address', () => {
  const addresses = (text) => [...new Set(text.match(/[\w.-]+@pin-gig\.com/g))].filter((a) => !/^(no-reply|appreview)/.test(a));
  assert.deepEqual(addresses(FILES.map(source).join('')), ['team@pin-gig.com']);
  assert.deepEqual(addresses(APP), ['team@pin-gig.com']);
  assert.deepEqual(addresses(SERVER), ['team@pin-gig.com']);
});

test('the Wallet explains payouts with the day and amount on the site', () => {
  const least = found(payments, /'MIN_PAYOUT_USD', (\d+)/, 'the payout minimum');
  assert.match(APP, new RegExp(`On the 1st of each month[\\s\\S]{0,80}reach \\$${least}`));
  assert.match(HOME, new RegExp(`on the 1st, once they reach \\$${least}`));
});

// ── Pictures, previews ─────────────────────────────────────────────────

const pngSize = (file) => {
  const bytes = fs.readFileSync(path.join(SITE, file));
  return [bytes.readUInt32BE(16), bytes.readUInt32BE(20)];
};

test('pictures, the font and the favicon exist, and sized pictures keep their shape', () => {
  for (const file of FILES) {
    for (const [tag] of source(file).matchAll(/<img [^>]*>/g)) {
      const src = tag.match(/src="\/?([^"]+)"/)[1];
      const [w, h] = pngSize(src);
      const given = tag.match(/width="(\d+)" height="(\d+)"/);
      if (given) assert.ok(Math.abs(given[1] / given[2] - w / h) < 0.01, `${file}: ${src} is ${w}x${h}`);
      assert.match(tag, /\salt="/, `${file}: ${src} has no alt`);
    }
    for (const icon of ['favicon.png', 'favicon.svg']) assert.ok(source(file).includes(`rel="icon" href="/${icon}"`), `${file} has no ${icon}`);
  }
  // Byte 25 of a PNG is its color type: 6 has transparency, so no white box around the logo
  for (const icon of ['icon.png', 'favicon.png']) assert.equal(fs.readFileSync(path.join(SITE, icon))[25], 6, `${icon} is not transparent`);
  assert.ok(fs.statSync(path.join(SITE, 'favicon.svg')).size > 0);
  assert.match(read('website/site.css'), /url\(\/figtree\.woff2\)/);
  assert.ok(fs.statSync(path.join(SITE, 'figtree.woff2')).size > 0);
});

test('a shared link to the home page shows a title, a text and a large picture', () => {
  const html = source('index.html');
  const meta = (name) => found(html, new RegExp(`(?:property|name)="${name}" content="([^"]+)"`), name);
  for (const name of ['og:title', 'og:description', 'og:url', 'description']) meta(name);
  assert.deepEqual(pngSize(meta('og:image').replace('https://pin-gig.com/', '')), [1200, 630]);
  assert.equal(meta('twitter:card'), 'summary_large_image');
});

// ── In a browser ───────────────────────────────────────────────────────

async function open(world, address, options = {}) {
  const context = await world.browser.newContext({ viewport: { width: 390, height: 700 }, ...options });
  await context.route(/^https?:\/\/(?!127\.0\.0\.1)/, (route) => route.abort());
  const tab = await context.newPage();
  await tab.goto(world.base + address, { waitUntil: 'load' });
  return tab;
}
const close = (tab) => tab.context().close();

async function everyPage(world, options, inside) {
  const bad = {};
  for (const address of PAGES) {
    const tab = await open(world, address, options);
    const result = await inside(tab, address);
    if (result?.length) bad[address] = result.slice(0, 8);
    await close(tab);
  }
  return bad;
}

/** Text sticking out of the screen or cut by its box, and sideways scrolling. */
function overflow() {
  const wide = document.documentElement.clientWidth;
  const bad = document.documentElement.scrollWidth > wide ? ['scrolls sideways'] : [];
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

look('every page fits a 320 px phone with text at 200 %', async (world) => {
  const bad = await everyPage(world, { viewport: { width: 320, height: 640 } }, async (tab) => {
    await tab.evaluate(() => {
      const sizes = [...document.querySelectorAll('body *')].map((e) => [e, parseFloat(getComputedStyle(e).fontSize)]);
      for (const [element, size] of sizes) element.style.fontSize = `${size * 2}px`;
    });
    return tab.evaluate(overflow);
  });
  assert.deepEqual(bad, {});
});

look('every page fits a tablet and a desktop', async (world) => {
  for (const width of [768, 1280]) {
    const bad = await everyPage(world, { viewport: { width, height: 800 } }, (tab) => tab.evaluate(overflow));
    assert.deepEqual(bad, {}, `${width}px: ${JSON.stringify(bad)}`);
  }
});

look('every coin on the street that shows can be tapped', async (world) => {
  for (const width of [320, 768, 1280]) {
    const tab = await open(world, '/', { viewport: { width, height: 800 }, reducedMotion: 'reduce' });
    const pins = tab.locator('.pin:visible');
    assert.ok((await pins.count()) >= 3);
    for (const pin of await pins.all()) await pin.click({ timeout: 3000 });
    await close(tab);
  }
});

look('the keyboard reaches every control and shows where it is', async (world) => {
  const bad = await everyPage(world, { viewport: { width: 1100, height: 800 }, reducedMotion: 'reduce' }, async (tab) => {
    const wanted = await tab.locator('a[href]:visible, button:visible, input:visible, summary:visible').count();
    const problems = [];
    for (let i = 0; i < wanted; i += 1) {
      await tab.keyboard.press('Tab');
      const where = await tab.evaluate(() => {
        const e = document.activeElement;
        const box = e.getBoundingClientRect();
        const ring = getComputedStyle(e).outlineStyle !== 'none';
        const seen = box.bottom > 0 && box.top < innerHeight;
        e.dataset.reached = '1';
        return ring && seen ? null : `${e.tagName} "${e.textContent.trim().slice(0, 30)}" ${ring ? 'off screen' : 'no focus ring'}`;
      });
      if (where) problems.push(where);
    }
    const reached = await tab.locator('[data-reached]').count();
    if (reached !== wanted) problems.push(`reached ${reached} of ${wanted}`);
    return problems;
  });
  assert.deepEqual(bad, {});
});

/** Each text against the colour behind it; on a gradient, against every colour in it. */
function faint() {
  const rgb = (css) => (css.match(/[\d.]+/g) ?? []).map(Number);
  const light = ([r, g, b]) =>
    [r, g, b]
      .map((c) => (c / 255 <= 0.03928 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4))
      .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
  const behind = (element) => {
    for (let e = element; e; e = e.parentElement) {
      const style = getComputedStyle(e);
      const stops = style.backgroundImage.match(/rgba?\([^)]+\)/g);
      if (stops) return stops.map(rgb);
      const colour = rgb(style.backgroundColor);
      if (colour.length === 3 || colour[3] === 1) return [colour];
    }
    return [[255, 255, 255]];
  };
  const bad = new Set();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node.parentElement;
    if (!node.textContent.trim() || element.closest('script,style,svg') || !element.checkVisibility()) continue;
    const style = getComputedStyle(element);
    const size = parseFloat(style.fontSize);
    const need = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5;
    for (const back of behind(element)) {
      const [a, b] = [light(rgb(style.color)), light(back)];
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      if (ratio < need) bad.add(`${node.textContent.trim().slice(0, 30)}: ${ratio.toFixed(2)} < ${need}`);
    }
  }
  return [...bad];
}

look('all text has enough contrast, also on a phone set to dark', async (world) => {
  for (const colorScheme of ['light', 'dark']) {
    const bad = await everyPage(world, { colorScheme }, (tab) => tab.evaluate(faint));
    assert.deepEqual(bad, {}, `${colorScheme}: ${JSON.stringify(bad)}`);
  }
});

look('with reduced motion nothing moves and jumps are instant', async (world) => {
  const bad = await everyPage(world, { reducedMotion: 'reduce' }, (tab) =>
    tab.evaluate(() => [
      ...document.getAnimations().map((a) => a.animationName ?? 'transition'),
      ...(getComputedStyle(document.documentElement).scrollBehavior === 'auto' ? [] : ['smooth scrolling']),
    ]),
  );
  assert.deepEqual(bad, {});
});

look('without JavaScript all text, the address and the links are still there', async (world) => {
  const tab = await open(world, '/', { javaScriptEnabled: false });
  for (const selector of ['h1', '#gigTitle', '#rewardOut', '#copyBtn', 'details summary', 'footer a[href="/delete-account"]']) {
    assert.ok(await tab.locator(selector).first().isVisible(), selector);
  }
  assert.equal(await tab.textContent('#copyBtn'), 'team@pin-gig.com');
  await tab.click('details:nth-of-type(2) summary');
  assert.ok(await tab.locator('details:nth-of-type(2) p').isVisible());
  await close(tab);
});

look('a screen reader finds a language, one main part, headings in order and named controls', async (world) => {
  const bad = await everyPage(world, {}, (tab) =>
    tab.evaluate(() => {
      const problems = [];
      if (document.documentElement.lang !== 'en') problems.push('no language');
      if (document.querySelectorAll('main').length !== 1) problems.push('not one <main>');
      if (document.querySelectorAll('h1').length !== 1) problems.push('not one h1');
      let level = 1;
      // The gig card's heading comes right after the h1
      for (const heading of document.querySelectorAll('h1,h2,h3,h4')) {
        const now = Number(heading.tagName[1]);
        if (now > level + 1) problems.push(`h${level} then h${now}`);
        level = now;
      }
      for (const e of document.querySelectorAll('a[href],button,input')) {
        const name = e.getAttribute('aria-label') || e.labels?.[0]?.textContent || e.textContent.trim();
        if (!name) problems.push(`${e.outerHTML.slice(0, 60)} has no name`);
      }
      return problems;
    }),
  );
  assert.deepEqual(bad, {});
});

look('the home page is under 500 KB and does not jump when pictures arrive late', async (world) => {
  const context = await world.browser.newContext({ viewport: { width: 390, height: 700 } });
  const tab = await context.newPage();
  await tab.route(/\.(png|woff2)$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    await route.continue();
  });
  let bytes = 0;
  const bodies = [];
  tab.on('response', (r) => bodies.push(r.body().then((b) => (bytes += b.length), () => {})));
  await tab.addInitScript(() => {
    window.shift = 0;
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (!e.hadRecentInput) window.shift += e.value;
    }).observe({ type: 'layout-shift', buffered: true });
  });
  await tab.goto(world.base + '/', { waitUntil: 'load' });
  // Scroll through, so that the lazy pictures load too
  for (let y = 0; y < 8000; y += 500) {
    await tab.evaluate((top) => scrollTo({ top, behavior: 'instant' }), y);
    await tab.waitForTimeout(80);
  }
  await tab.waitForLoadState('networkidle');
  await Promise.all(bodies);
  const shift = await tab.evaluate(() => window.shift);
  await context.close();
  assert.ok(bytes < 500_000, `${bytes} bytes`);
  assert.ok(shift < 0.1, `layout shift ${shift}`);
});

look('the payout pages show the way back to the app at once, big enough to tap', async (world) => {
  for (const address of ['/payouts/done', '/payouts/retry']) {
    const tab = await open(world, address, { viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true });
    const box = await tab.locator('a[href^="pingig://"]').boundingBox();
    assert.ok(box.y + box.height <= 568, `${address}: the link is at ${Math.round(box.y)}px`);
    assert.ok(box.height >= 24, `${address}: the link is ${box.height}px high`);
    await close(tab);
  }
});

look('the Terms print whole', async (world) => {
  const tab = await open(world, '/terms', { viewport: { width: 700, height: 900 } });
  await tab.emulateMedia({ media: 'print' });
  assert.deepEqual(await tab.evaluate(overflow), []);
  const hidden = await tab.$$eval('main h2, main p, main li', (all) => all.filter((e) => !e.checkVisibility()).length);
  assert.equal(hidden, 0);
  assert.ok((await tab.pdf({ format: 'Letter' })).length > 10_000);
  await close(tab);
});

// ── Running them ───────────────────────────────────────────────────────

function serve() {
  const types = { '.png': 'image/png', '.css': 'text/css', '.woff2': 'font/woff2' };
  const server = http.createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://site');
    const name = pathname.endsWith('/') ? `${pathname}index.html` : pathname;
    const file = [name, `${name}.html`]
      .map((n) => path.join(SITE, n))
      .find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
    if (!file) return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': types[path.extname(file)] ?? 'text/html; charset=utf-8' }).end(fs.readFileSync(file));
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
      console.log(`❌ ${name}\n   ${error.message.split('\n').slice(0, 14).join('\n   ')}`);
    }
  }
  console.log(`\n${tests.length - failed - skipped} passed, ${failed} failed, ${skipped} skipped`);
  await world.browser?.close();
  server?.close();
  process.exit(failed ? 1 : 0);
}

main();
