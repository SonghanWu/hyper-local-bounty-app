/**
 * The app store updated the app overnight: what older versions left on the phone
 * meets today's app. And the other way round during a deploy: today's app talks
 * to a server that still answers like the version before.
 */
import http from 'http';
import net, { type AddressInfo, type Socket } from 'net';
import { database, Network, phoneFor, pushedTo, type Phone } from './support';
import { chat, emailFor, logIn, logOut, newcomer, openMyGig, postGig, signUp, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';
import { phoneClock } from './support/time';

/** What no person should ever read. */
const NONSENSE = /undefined|NaN|Invalid Date|\bnull\b|\[object|-\d+ (min|hours?|days?) ago/;

const stored = async (phone: Phone, key: string): Promise<any> => phone.device.storage.getItem(key);
const keep = async (phone: Phone, key: string, value: string) => phone.device.storage.setItem(key, value);
const pushAddress = () => `ExponentPushToken[${Math.random().toString(36).slice(2, 14)}]`;

/** Wait, without failing: the assertion after it says what was wrong. */
async function until(phone: Phone, done: () => boolean, tries = 80) {
  for (let i = 0; i < tries && !done(); i++) await phone.rest();
}

function clean(phone: Phone) {
  expect(phone.lines().filter((line) => NONSENSE.test(line))).toEqual([]);
}

/** Look at every tab: it opens, and reads sensibly. */
async function walkTabs(phone: Phone) {
  for (const [tab, sign] of [
    ['Nearby', 'Gigs near you'],
    ['Map', /within/],
    ['My gigs', /^Posted \(/],
    ['Wallet', 'History'],
    ['Profile', 'Save changes'],
  ] as const) {
    await phone.tap(tab);
    await phone.sees(sign);
    clean(phone);
  }
  expect(phone.reads('New to PinGig?')).toBe(false);
}

const serverGigs = (title: string) => database('SELECT id, status FROM orders WHERE title = $1', [title]);
const unique = (words: string) => `${words} ${Math.random().toString(36).slice(2, 7)}`;
const userId = async (phone: Phone) => (await phone.call('get', '/users/me')).user.id as string;

/** Ann's gig taken by Bo, both signed up, Bo's phone about to open the chat. */
async function chatting(title: string, network?: Network) {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const bo = await newcomer(phoneFor('Bo', network), spot);
  await setUpPayouts(bo);
  const id = await paidGig(ann, title);
  await bo.call('post', `/orders/${id}/accept`);
  bo.putAway();
  return { ann, bo, id };
}

const field = (phone: Phone) =>
  String(phone.elements().find((n) => n.props.placeholder === 'Type a message')?.props.value ?? '');
const hasField = (phone: Phone) => phone.elements().some((n) => n.props.placeholder === 'Type a message');
const inChat = async (phone: Phone, id: string) =>
  database('SELECT message FROM chat_messages WHERE "orderId" = $1 ORDER BY "createdAt"', [id]).map((row) => row.message);

let network: Network;
beforeEach(async () => {
  network = await Network.start();
});
const servers: Older[] = [];
afterEach(() => {
  network.stop();
  servers.splice(0).forEach((server) => server.stop());
});

// ── What an older (or much newer) version left on the phone ─────────

const EVERY_KEY = [
  'user',
  'token',
  'installed',
  'push_token',
  'push_token_logged_out',
  'location_sharing_off',
  'unfinished_gig',
  'started_payment',
  'unsent_messages',
  'notifications_asked',
  'new_gig_words',
  'chat_drafts',
];

test.each([
  ['cut off half way', () => '{"id":"3f2a","cont'],
  ['empty', () => ''],
  ['the word null', () => 'null'],
  [
    'written by a much newer version',
    (key: string) => (key === 'installed' ? '{"schema":9}' : '{"schema":9,"items":{"a":{"b":[1,2,3]}}}'),
  ],
])('everything kept on the phone is %s: it opens logged in, and they can post, look around and log out', async (_, junk) => {
  const ann = await newcomer(phoneFor('Ann'));
  const before = unique('Kept from before');
  await paidGig(ann, before);
  await ann.closeApp();
  // The mark of a finished install is only ever looked at for being there
  for (const key of EVERY_KEY) await keep(ann, key, junk(key) || (key === 'installed' ? '1' : ''));
  await ann.openApp();
  await ann.sees('Gigs near you');
  await walkTabs(ann);
  await openMyGig(ann, before);
  clean(ann);
  await ann.goBack();
  const after = unique('Posted after');
  await ann.tap('Nearby');
  await postGig(ann, after);
  expect(serverGigs(after)).toHaveLength(1);
  await logOut(ann);
  expect(ann.device.keychain.has('token')).toBe(false);
});

test.each([
  ['as an empty list, as it should be', '[]'],
  ['cut off half way', '[{"id":"1","orderId":'],
  ['in a newer shape', '{"version":2,"messages":[]}'],
  ['the word null', 'null'],
])(
  'the list of unsent messages was left %s: a message typed afterwards still survives the app being closed',
  async (_, junk) => {
    const { bo, id } = await chatting(unique('Unsent after junk'), network);
    await bo.closeApp();
    await keep(bo, 'unsent_messages', junk);
    await bo.openApp();
    await openMyGig(bo, serverTitle(id), 'Helping');
    await bo.tap('Chat with Ann');
    await until(bo, () => hasField(bo));
    for (let i = 0; i < 10; i++) await bo.rest();

    // No signal as they send, and the app is closed before it returns
    network.cut();
    await chat(bo, 'Ring the side door');
    await bo.closeApp();
    network.restore();

    await bo.openApp();
    await openMyGig(bo, serverTitle(id), 'Helping');
    await bo.tap('Chat with Ann');
    await until(bo, () => hasField(bo));
    await until(bo, () => field(bo) !== '', 40);
    // Neither sent nor back in the field would mean it is simply gone
    expect({ inTheField: field(bo), inTheChat: await inChat(bo, id) }).toEqual({
      inTheField: 'Ring the side door',
      inTheChat: [],
    });
  },
);

const serverTitle = (id: string): string => database('SELECT title FROM orders WHERE id = $1', [id])[0].title;

test('messages the version before had not got through: the unsent one is back in the field, the one that arrived is not', async () => {
  const { ann, bo, id } = await chatting(unique('Two left behind'));
  await ann.call('get', `/orders/${id}`);
  await openMyGig(bo, serverTitle(id), 'Helping');
  await bo.tap('Chat with Ann');
  await chat(bo, 'This one arrived');
  await bo.sees('This one arrived');
  await until(bo, () => false, 5);
  const [arrived] = database('SELECT id FROM chat_messages WHERE "orderId" = $1', [id]);
  await bo.closeApp();
  await keep(
    bo,
    'unsent_messages',
    JSON.stringify([
      { id: arrived.id, orderId: id, text: 'This one arrived' },
      { id: '6b1f0c3e-6a39-4a59-9d65-6f3f6a0f1d11', orderId: id, text: 'This one never left', since: 1 },
    ]),
  );
  await bo.openApp();
  await openMyGig(bo, serverTitle(id), 'Helping');
  await bo.tap('Chat with Ann');
  await bo.sees('This one arrived');
  await until(bo, () => field(bo) !== '');
  expect(field(bo)).toBe('This one never left');
  expect(await inChat(bo, id)).toEqual(['This one arrived']);
});

const DRAFT = (title: string) =>
  JSON.stringify({ title, description: `Please help with: ${title}`, rewardAmount: 20 });

test('a gig the version before sent but never heard back about: the same words again make no second one', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  const title = unique('Sent before the update');
  const id = '0d6f3a52-7c11-4f6e-9c5b-' + Math.random().toString(16).slice(2, 14).padEnd(12, '0');
  await ann.call('post', '/orders', {
    id,
    title,
    description: `Please help with: ${title}`,
    rewardAmount: 20,
    ...ann.device.location,
  });
  await ann.closeApp();
  await keep(ann, 'unfinished_gig', JSON.stringify({ id, content: DRAFT(title), startedAt: Date.now() - 60_000 }));
  await ann.openApp();
  await ann.sees('Gigs near you');
  await postGig(ann, title);
  expect(serverGigs(title).map((g) => g.id)).toEqual([id]);
});

test.each([
  ['without the time it was started', { id: '5a0c1f7e-2b7d-4c59-8a4e-0f4d2b9c1a11' }],
  ['without its id', { startedAt: Date.now() }],
  ['as started in the future, by a clock since put right', { id: '5a0c1f7e-2b7d-4c59-8a4e-', startedAt: Date.now() + 1e11 }],
])('a half-sent gig stored %s does not stop the same words being posted', async (_, shape) => {
  const ann = await newcomer(phoneFor('Ann'));
  const title = unique('Half stored');
  await ann.closeApp();
  // An id of its own each run, where the stored one is only a beginning
  const whole = 'id' in shape && shape.id.endsWith('-') ? { ...shape, id: shape.id + Math.random().toString(16).slice(2, 14).padEnd(12, '0') } : shape;
  await keep(ann, 'unfinished_gig', JSON.stringify({ ...whole, content: DRAFT(title) }));
  await ann.openApp();
  await ann.sees('Gigs near you');
  await ann.tap('Post a gig');
  await ann.type('What do you need done?', title);
  await ann.type('Details (optional)', `Please help with: ${title}`);
  await ann.type('Reward in dollars', '20');
  await ann.tap('Continue to payment');
  await until(ann, () => ann.device.dialogs.length > 0);
  expect(ann.device.dialogs.map((d) => `${d.title}: ${d.message}`)).toEqual([
    'Gig posted: Payment received. Your gig is now visible to helpers nearby. If nobody takes it within 30 days, you get a full refund.',
  ]);
  expect(serverGigs(title)).toHaveLength(1);
});

test('a demo account saved by a version that did not know about demo accounts is a practice account again', async () => {
  const address = 'team+review_flow16@pin-gig.com';
  const phone = phoneFor('Rae');
  phone.device.location = somewhere();
  await phone.openApp();
  if (database('SELECT 1 FROM users WHERE email = $1', [address]).length) await logIn(phone, address);
  else await signUp(phone, address);
  await phone.sees('Gigs near you');
  await phone.closeApp();
  const { demo, ...old } = JSON.parse(await stored(phone, 'user'));
  expect(demo).toBe(true);
  await keep(phone, 'user', JSON.stringify(old));
  await phone.openApp();
  await phone.sees('Gigs near you');
  await phone.tap('Post a gig');
  await phone.sees('This is a practice account: no card is charged and no real money is paid.');
  expect(phone.hasButton('Post gig')).toBe(true);
  expect(phone.hasButton('Continue to payment')).toBe(false);
});

test.each([
  ['with signal', false],
  ['first without signal', true],
])('the account was deleted elsewhere before the updated app is opened %s: sent to log in, nothing of theirs left', async (_, offline) => {
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann', network), somewhere(), email);
  await ann.closeApp();
  const other = phoneFor('Ann');
  other.device.location = somewhere();
  await other.openApp();
  await logIn(other, email);
  await other.sees('Gigs near you');
  await other.tap('Profile');
  await other.tap('Delete account');
  await other.answer('Delete account?', 'Delete');
  await other.answer('Account deleted');

  if (offline) network.cut();
  await ann.openApp();
  if (offline) {
    await until(ann, () => ann.hasButton('My gigs'));
    network.restore();
    await until(ann, () => ann.device.dialogs.length > 0 || ann.reads('New to PinGig?'), 150);
    if (ann.device.dialogs.length) await ann.answer('Please log in again');
  }
  await ann.sees('New to PinGig?');
  clean(ann);
  await until(ann, () => ann.device.keychain.size === 0);
  expect(ann.device.keychain.has('token')).toBe(false);
  expect(await stored(ann, 'user')).toBeNull();
  await logIn(ann, email);
  await ann.sees(/Invalid|not|incorrect|wrong/i);
});

test('the update comes with a new push address: the server has it as soon as the app opens', async () => {
  const ann = phoneFor('Ann');
  const old = (ann.device.pushToken = pushAddress());
  await newcomer(ann);
  await until(ann, () => pushedTo(old).length > 0, 100);
  await ann.closeApp();
  const fresh = (ann.device.pushToken = pushAddress());
  await ann.openApp();
  await ann.sees('Gigs near you');
  await until(ann, () => pushedTo(fresh).length > 0, 100);
  expect(pushedTo(fresh)).toEqual(['Ann']);
  expect(pushedTo(old)).toEqual([]);
  expect(await stored(ann, 'push_token')).toBe(fresh);
});

test.each([
  ['two years ahead', 2 * 365 * 24],
  ['two years behind', -2 * 365 * 24],
])('the phone clock is %s after the update: still logged in, gigs and times read sensibly', async (_, hours) => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const ben = await newcomer(phoneFor('Ben'), spot);
  const title = unique('Clock gig');
  await paidGig(ben, title);
  await ann.closeApp();
  phoneClock(hours);
  await ann.openApp();
  await ann.sees(title);
  clean(ann);
  await ann.tap(title);
  await ann.sees('Requester');
  clean(ann);
  await ann.goBack();
  await walkTabs(ann);
  expect(ann.device.keychain.has('token')).toBe(true);
});

// ── A server that answers like the version before ───────────────────

type Reply = { status?: number; body: unknown };
type Rewrite = (route: string, body: any, status: number) => Reply | undefined;

/** Today's backend behind a front that answers as an older one did. */
class Older {
  private readonly links = new Set<Socket>();
  private readonly server = http.createServer((req, res) => this.handle(req, res));
  /** The routes it has answered differently. */
  readonly changed: string[] = [];
  constructor(private readonly rewrite: Rewrite) {}

  static async start(rewrite: Rewrite) {
    const older = new Older(rewrite);
    older.server.on('connection', (link) => older.track(link));
    older.server.on('upgrade', (req, link) => older.upgrade(req, link as Socket));
    await new Promise<void>((resolve) => older.server.listen(0, '127.0.0.1', resolve));
    servers.push(older);
    return older;
  }

  get url() {
    return `http://localhost:${(this.server.address() as AddressInfo).port}`;
  }

  stop() {
    for (const link of this.links) link.destroy();
    this.server.close();
  }

  private get port() {
    return Number(new URL(process.env.FLOW_URL!).port);
  }

  private track(link: Socket) {
    this.links.add(link);
    link.on('error', () => undefined);
    link.on('close', () => this.links.delete(link));
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const options = { port: this.port, path: req.url, method: req.method, headers: req.headers };
    const forward = http.request(options, (answer) => {
      const chunks: Buffer[] = [];
      answer.on('data', (chunk) => chunks.push(chunk));
      answer.on('end', () => {
        let text = Buffer.concat(chunks).toString();
        let status = answer.statusCode!;
        const route = `${req.method} ${req.url!.split('?')[0]}`;
        if (!req.url!.startsWith('/socket.io') && text.startsWith('{')) {
          const reply = this.rewrite(route, JSON.parse(text), status);
          if (reply) {
            this.changed.push(route);
            status = reply.status ?? status;
            text = JSON.stringify(reply.body);
          }
        }
        const { etag, 'transfer-encoding': _, ...headers } = answer.headers;
        res.writeHead(status, { ...headers, 'content-length': Buffer.byteLength(text) }).end(text);
      });
    });
    forward.on('error', () => res.destroy());
    req.pipe(forward);
  }

  private upgrade(req: http.IncomingMessage, link: Socket) {
    this.track(link);
    const backend = net.connect(this.port, 'localhost', () => {
      const headers = req.rawHeaders.reduce((all, part, i) => all + part + (i % 2 ? '\r\n' : ': '), '');
      backend.write(`${req.method} ${req.url} HTTP/1.1\r\n${headers}\r\n`);
      link.pipe(backend).pipe(link);
    });
    this.track(backend);
    link.on('close', () => backend.destroy());
    backend.on('close', () => link.destroy());
  }
}

/** Drop these fields from every object in an answer, however deep. */
function without(body: any, fields: string[]): any {
  if (Array.isArray(body)) return body.map((item) => without(item, fields));
  if (!body || typeof body !== 'object') return body;
  return Object.fromEntries(
    Object.entries(body)
      .filter(([key]) => !fields.includes(key))
      .map(([key, value]) => [key, without(value, fields)]),
  );
}
const drop = (fields: string[]): Rewrite => (_, body) => ({ body: without(body, fields) });
const notThere = (route: string): Reply => ({
  status: 404,
  body: { statusCode: 404, message: `Cannot ${route}`, error: 'Not Found' },
});

/** Signed up and working against today's server; reopened against the old one. */
async function downgraded(phone: Phone, rewrite: Rewrite) {
  const older = await Older.start(rewrite);
  const next = phoneFor(phone.owner, older);
  next.device.location = phone.device.location;
  for (const [key, value] of phone.device.keychain) next.device.keychain.set(key, value);
  for (const key of await phone.device.storage.getAllKeys()) await keep(next, key, await stored(phone, key));
  await next.openApp();
  await next.sees('Gigs near you');
  return { next, older };
}

test.each([
  ['no payment state on gigs', ['paymentStatus', 'isDemo', 'chargebackAt']],
  ['no dates but the day it was posted', ['acceptedAt', 'completedAt', 'doneAt', 'updatedAt', 'returnedAt']],
  ['nothing about cancellations, problems or earlier helpers', ['cancelRequestedAt', 'cancelDeclinedAt', 'disputedAt', 'earlierHelpers', 'lastHelper', 'isApproximate']],
])('an older server with %s: open, taken, finished and cancelled gigs read without nonsense', async (_, fields) => {
  const spot = somewhere();
  const ann = await newcomer(phoneFor('Ann'), spot);
  const bo = await newcomer(phoneFor('Bo'), spot);
  await setUpPayouts(bo);
  const [open, taken, done, gone] = ['Old open', 'Old taken', 'Old done', 'Old gone'].map(unique);
  await paidGig(ann, open);
  const takenId = await paidGig(ann, taken);
  await bo.call('post', `/orders/${takenId}/accept`);
  const doneId = await paidGig(ann, done);
  await bo.call('post', `/orders/${doneId}/accept`);
  await bo.call('post', `/orders/${doneId}/mark-done`);
  await ann.call('post', `/orders/${doneId}/complete`);
  await ann.call('post', `/orders/${await paidGig(ann, gone)}/cancel`);
  await bo.closeApp();
  await ann.closeApp();

  for (const [phone, tab, titles] of [
    [ann, 'Posted', [open, taken, done, gone]],
    [bo, 'Helping', [taken, done]],
  ] as const) {
    const { next, older } = await downgraded(phone, drop(fields));
    await walkTabs(next);
    for (const title of titles) {
      await openMyGig(next, title, tab);
      await next.sees(title);
      clean(next);
      await next.goBack();
    }
    await next.tap('Wallet');
    // Card payments are only listed where the server says how they stand
    await next.sees(fields.includes('paymentStatus') ? 'History' : new RegExp(done));
    clean(next);
    expect(older.changed.length).toBeGreaterThan(0);
    await next.closeApp();
  }
});

test('an older server with a shorter profile (no demo, verified, radius or rating): nobody is logged out, a new name saves', async () => {
  const email = emailFor('Ann');
  const ann = await newcomer(phoneFor('Ann'), somewhere(), email);
  await ann.closeApp();
  const { next, older } = await downgraded(ann, (route, body) =>
    /\/(users|auth)\//.test(route) ? { body: without(body, ['demo', 'emailVerified', 'notificationRadius', 'rating']) } : undefined,
  );
  await walkTabs(next);
  await next.type('Name', 'Annabel');
  await next.tap('Save changes');
  await next.answer('Changes saved');
  clean(next);
  expect(database('SELECT name, "notificationRadius" FROM users WHERE email = $1', [email])).toEqual([
    { name: 'Annabel', notificationRadius: 2000 },
  ]);
  expect(older.changed).toContain('GET /auth/me');
  expect(next.device.keychain.has('token')).toBe(true);
});

test('an older server with fewer payment rules and payout facts: the form, a post and the wallet read sensibly', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await ann.closeApp();
  const { next, older } = await downgraded(ann, (route, body) =>
    route.startsWith('GET /payments/')
      ? { body: without(body, ['maxRewardUsd', 'minPayoutUsd', 'demo', 'detailsSubmitted']) }
      : undefined,
  );
  await next.tap('Post a gig');
  await next.sees(/^\$10–\$200\. /);
  clean(next);
  await next.tap('Close');
  const title = unique('Old rules');
  await postGig(next, title);
  expect(serverGigs(title)).toHaveLength(1);
  await walkTabs(next);
  await next.tap('Wallet');
  await next.sees('Not set up yet');
  expect(older.changed).toContain('GET /payments/config');
});

test.each([
  ['who am I', 'GET /auth/me'],
  ['the blocked people', 'GET /users/me/blocks'],
  ['payout status', 'GET /payments/connect/status'],
])('an older server answers 404 about %s: the app opens, every tab works, nobody is logged out', async (_, missing) => {
  const ann = await newcomer(phoneFor('Ann'));
  await ann.closeApp();
  const { next, older } = await downgraded(ann, (route) => (route === missing ? notThere(route) : undefined));
  await walkTabs(next);
  // The last tab is on screen before its answers are in
  await until(next, () => older.changed.includes(missing));
  await next.rest();
  expect(older.changed).toContain(missing);
  expect(next.device.keychain.has('token')).toBe(true);
  expect(next.device.dialogs).toEqual([]);
});

test('logging out against a server too old to forget the phone: logged out all the same, and the next person takes over', async () => {
  const ann = phoneFor('Ann');
  const token = (ann.device.pushToken = pushAddress());
  await newcomer(ann);
  await until(ann, () => pushedTo(token).length > 0, 100);
  await ann.closeApp();
  const ben = emailFor('Ben');
  await (await newcomer(phoneFor('Ben'), somewhere(), ben)).closeApp();
  const older = await Older.start((route) => (route === 'POST /auth/forget-phone' ? notThere(route) : undefined));
  const next = phoneFor('Ann', older);
  next.device.location = ann.device.location;
  next.device.pushToken = token;
  for (const [key, value] of ann.device.keychain) next.device.keychain.set(key, value);
  for (const key of await ann.device.storage.getAllKeys()) await keep(next, key, await stored(ann, key));
  await next.openApp();
  await next.sees('Gigs near you');
  await logOut(next);
  await until(next, () => older.changed.length > 0);
  expect(older.changed).toEqual(['POST /auth/forget-phone']);
  expect(next.device.dialogs).toEqual([]);
  await logIn(next, ben);
  await next.sees('Gigs near you');
  await until(next, () => pushedTo(token).join() === 'Ben', 100);
  expect(pushedTo(token)).toEqual(['Ben']);
});

// ── Exactly what the installed build (8ef3fcd) leaves ──────────────

// It kept `token` in the Keychain and these, nothing else: no unsent messages,
// no half-sent gig, and no note that notifications were ever asked about
const OLD_KEYS = ['user', 'installed', 'push_token', 'push_token_logged_out', 'location_sharing_off'];

async function asTheOldAppLeftIt(phone: Phone) {
  await phone.closeApp();
  for (const key of await phone.device.storage.getAllKeys()) {
    if (!OLD_KEYS.includes(key)) await phone.device.storage.removeItem(key);
  }
}

const isOn = (phone: Phone, label: string) => {
  const found = phone.elements().find((n) => n.props.accessibilityLabel === label && n.props.onValueChange);
  return !!(found?.props.value ?? found?.props.on);
};
const OFF_LINK = 'Notifications are turned off. Allow them in Settings.';

/** Signed up, with sharing switched off and a push address the server knows. */
async function oldUser(email: string) {
  const ann = phoneFor('Ann');
  const address = (ann.device.pushToken = pushAddress());
  await newcomer(ann, somewhere(), email);
  await until(ann, () => pushedTo(address).length > 0, 100);
  await ann.toggle('Share my location');
  await until(ann, () => !isOn(ann, 'Share my location'));
  await asTheOldAppLeftIt(ann);
  await keep(ann, 'location_sharing_off', '1');
  return { ann, address };
}

test('updated while logged in: still in, sharing and alerts still off, and logging out forgets the old push address', async () => {
  const { ann, address } = await oldUser(emailFor('Ann'));
  expect(await stored(ann, 'push_token')).toBe(address);
  await ann.openApp();
  await ann.sees('Gigs near you');
  await until(ann, () => false, 10);
  expect(isOn(ann, 'Share my location')).toBe(false);
  expect(isOn(ann, 'Alerts for new gigs')).toBe(false);
  expect(ann.device.questions.filter((q) => q === 'notifications')).toEqual([]);
  await walkTabs(ann);
  await logOut(ann);
  await until(ann, () => pushedTo(address).length === 0, 100);
  expect(pushedTo(address)).toEqual([]);
  expect(ann.device.keychain.has('token')).toBe(false);
});

test('the login has expired at the very first start of the new app: log in again, and sharing is still off', async () => {
  const email = emailFor('Ann');
  const { ann, address } = await oldUser(email);
  ann.device.keychain.set('token', 'expired');
  await ann.openApp();
  await ann.sees('New to PinGig?');
  await until(ann, () => pushedTo(address).length === 0, 100);
  expect(pushedTo(address)).toEqual([]);
  if (ann.device.dialogs.length) await ann.answer('Please log in again');
  await logIn(ann, email);
  await ann.sees('Gigs near you');
  await until(ann, () => pushedTo(address).length > 0, 100);
  expect(pushedTo(address)).toEqual(['Ann']);
  expect(isOn(ann, 'Share my location')).toBe(false);
  expect(isOn(ann, 'Alerts for new gigs')).toBe(false);
});

// Android says 'denied' but may ask again after one refusal, and after being switched off in Settings
test.each(['refused under the old app', 'allowed under the old app, then switched off'])(
  'notifications %s: at most one question, then the way to Settings, and it stays',
  async () => {
    const ann = await newcomer(phoneFor('Ann'));
    await asTheOldAppLeftIt(ann);
    const android = ann.device.os === 'android';
    ann.device.notificationsAllowed = false;
    ann.device.notificationsAsked = android ? 'once' : 'blocked';
    ann.device.questions.length = 0;
    await ann.openApp();
    await ann.sees('Gigs near you');
    if (android) await ann.answer('Allow PinGig notifications?', "Don't allow");
    await ann.sees(OFF_LINK);
    await ann.closeApp();
    await ann.openApp();
    await ann.sees(OFF_LINK);
    await until(ann, () => false, 10);
    expect(ann.device.questions).toEqual(android ? ['notifications'] : []);
    expect(ann.device.dialogs).toEqual([]);
  },
);

test('allowed, opened once by the new app, then switched off: Android asks once more, an iPhone not at all', async () => {
  const ann = await newcomer(phoneFor('Ann'));
  await asTheOldAppLeftIt(ann);
  await ann.openApp();
  await ann.sees('Gigs near you');
  for (let i = 0; i < 40 && !(await stored(ann, 'notifications_asked')); i++) await ann.rest();
  await ann.closeApp();
  ann.device.notificationsAllowed = false;
  ann.device.notificationsAsked = ann.device.os === 'android' ? 'once' : 'blocked';
  ann.device.questions.length = 0;
  await ann.openApp();
  await ann.sees('Gigs near you');
  const android = ann.device.os === 'android';
  if (android) await ann.answer('Allow PinGig notifications?', "Don't allow");
  await ann.sees(OFF_LINK);
  await ann.closeApp();
  await ann.openApp();
  await ann.sees(OFF_LINK);
  await until(ann, () => false, 10);
  expect(ann.device.questions).toEqual(android ? ['notifications'] : []);
});

test('logged out under the old app with no signal: the new app still tells the server to forget the phone', async () => {
  const { ann, address } = await oldUser(emailFor('Ann'));
  ann.device.keychain.delete('token');
  await ann.device.storage.removeItem('user');
  await ann.device.storage.removeItem('push_token');
  await keep(ann, 'push_token_logged_out', address);
  expect(pushedTo(address)).toEqual(['Ann']);
  await ann.openApp();
  await ann.sees('New to PinGig?');
  await until(ann, () => pushedTo(address).length === 0, 100);
  expect(pushedTo(address)).toEqual([]);
});
