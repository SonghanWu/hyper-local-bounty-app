/**
 * The load balancer in front of the server answers 502, 503 or 504 with a page
 * of HTML: at once or after many seconds, sometimes although the server did the
 * work. The person tries again, looks elsewhere, pulls to refresh or reopens the
 * app. Nothing may happen twice, nothing untrue or unreadable may be shown, and
 * the app has to recover by itself.
 */
import fs from 'fs';
import http from 'http';
import net, { type AddressInfo, type Socket } from 'net';
import { database, phoneFor, sentToHelper, type Phone } from './support';
import {
  accept,
  chat,
  emailFor,
  fillInGig,
  finishPayoutSetup,
  logIn,
  newcomer,
  openMyGig,
  openNearbyGig,
  PASSWORD,
  postGig,
  somewhere,
} from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

type Status = 502 | 503 | 504;
interface Trouble {
  /** Matched against "POST /orders". */
  route: RegExp;
  /** And against what was sent, for the requests of the live connection. */
  body?: RegExp;
  status: Status;
  /** The server does the work all the same. */
  done?: boolean;
  afterMs?: number;
  times: number;
}

const NAMES: Record<Status, string> = { 502: 'Bad Gateway', 503: 'Service Temporarily Unavailable', 504: 'Gateway Time-out' };
const page = (status: Status) =>
  `<html>\r\n<head><title>${status} ${NAMES[status]}</title></head>\r\n<body>\r\n<center><h1>${status} ${NAMES[status]}</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n`;

/** More than the app waits for an answer. */
const TOO_LONG = 17_000;

class Balancer {
  private troubles: Trouble[] = [];
  private readonly links = new Set<Socket>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private readonly server = http.createServer((request, response) => this.handle(request, response));
  /** Some networks and balancers only pass ordinary requests. */
  noWebsockets = false;
  /** Requests that got an error page, as "POST /orders". */
  readonly met: string[] = [];
  /** Requests that the server answered. */
  readonly passed: string[] = [];

  static async start() {
    const balancer = new Balancer();
    balancer.server.on('connection', (link) => balancer.track(link));
    balancer.server.on('upgrade', (request, link, head) => balancer.upgrade(request, link as Socket, head));
    await new Promise<void>((resolve) => balancer.server.listen(0, '127.0.0.1', resolve));
    return balancer;
  }

  get url() {
    return `http://localhost:${(this.server.address() as AddressInfo).port}`;
  }

  answer(route: RegExp, status: Status, trouble: Partial<Trouble> = {}) {
    this.troubles.push({ route, status, times: 1, ...trouble });
  }

  /** The trouble is over. */
  heal() {
    this.troubles = [];
  }

  stop() {
    this.timers.forEach(clearTimeout);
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

  private handle(request: http.IncomingMessage, response: http.ServerResponse) {
    const chunks: Buffer[] = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const what = `${request.method} ${request.url}`;
      const trouble = this.troubles.find(
        (t) => t.times > 0 && t.route.test(what) && (!t.body || t.body.test(body.toString())),
      );
      if (trouble) trouble.times -= 1;
      const fail = () => {
        const timer = setTimeout(() => {
          this.timers.delete(timer);
          this.met.push(what);
          if (!response.destroyed) response.writeHead(trouble!.status, { 'Content-Type': 'text/html' }).end(page(trouble!.status));
        }, trouble!.afterMs ?? 0);
        this.timers.add(timer);
      };
      if (trouble && !trouble.done) return fail();
      const options = { port: this.port, path: request.url, method: request.method, headers: request.headers };
      const forward = http.request(options, (answer) => {
        if (trouble) {
          answer.resume();
          return void answer.on('end', fail);
        }
        this.passed.push(what);
        response.writeHead(answer.statusCode!, answer.headers);
        answer.pipe(response);
      });
      forward.on('error', () => response.destroy());
      forward.end(body);
    });
  }

  private upgrade(request: http.IncomingMessage, link: Socket, head: Buffer) {
    this.track(link);
    if (this.noWebsockets) {
      return void link.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    }
    const backend = net.connect(this.port, 'localhost', () => {
      const headers = request.rawHeaders.reduce((all, part, i) => all + part + (i % 2 ? '\r\n' : ': '), '');
      backend.write(`${request.method} ${request.url} HTTP/1.1\r\n${headers}\r\n`);
      backend.write(head);
      link.pipe(backend).pipe(link);
    });
    this.track(backend);
    link.on('close', () => backend.destroy());
    backend.on('close', () => link.destroy());
  }
}

// ── What people see ────────────────────────────────────────────────────

/** Words and code meant for programmers. */
const RAW = /<\/?[a-z!]|nginx|Bad Gateway|Time-?out|Temporarily Unavailable|\b50[234]\b|status code|Network Error|undefined|\bNaN\b|\[object|\b(ACCEPTED|COMPLETED|PENDING|CANCELLED|REQUIRES_PAYMENT)\b/;

/** Every dialog each phone has shown. */
const shown = new Map<Phone, string[]>();
function watched(phone: Phone) {
  const said: string[] = [];
  shown.set(phone, said);
  const dialogs = phone.device.dialogs;
  const push = dialogs.push.bind(dialogs);
  dialogs.push = (...more) => {
    said.push(...more.map((d) => `${d.title}: ${d.message ?? ''}`));
    return push(...more);
  };
  return phone;
}
const said = (phone: Phone, words: RegExp) => shown.get(phone)!.filter((line) => words.test(line));
/** Nothing unreadable on the screen right now. */
const readable = (phone: Phone) => expect(phone.lines().filter((line) => RAW.test(line))).toEqual([]);

let balancer: Balancer;
beforeEach(async () => {
  balancer = await Balancer.start();
});
afterEach(() => {
  balancer.stop();
  const raw = [...shown.values()].flat().filter((line) => RAW.test(line));
  shown.clear();
  expect(raw).toEqual([]);
});

/** Watch the screen until this holds. */
async function until(phone: Phone, done: () => boolean, ms = 30_000) {
  const end = Date.now() + ms;
  while (!done() && Date.now() < end) await phone.rest();
  if (!done()) {
    throw new Error(`${phone.owner} never got there. On screen:\n  ${phone.lines().join('\n  ')}`);
  }
}
const awhile = async (phone: Phone, rests = 10) => {
  for (let i = 0; i < rests; i++) await phone.rest();
};

/** The dialog that follows an answer which may take a long time. */
async function eventually(phone: Phone, title: string) {
  await until(phone, () => phone.device.dialogs.some((d) => d.title === title));
  const dialog = await phone.answer(title);
  return dialog.message ?? '';
}

async function reopen(phone: Phone) {
  await phone.closeApp();
  await phone.openApp();
  await phone.sees('Gigs near you');
}

/** `name` is behind the balancer, the other next door with a good connection. */
async function pair(behind: 'Ann' | 'Ben') {
  const spot = somewhere();
  const ann = watched(phoneFor('Ann', behind === 'Ann' ? balancer : undefined));
  const ben = watched(phoneFor('Ben', behind === 'Ben' ? balancer : undefined));
  await newcomer(ann, spot);
  await newcomer(ben, spot);
  return [ann, ben] as const;
}

async function solo(name: string, email = emailFor(name)) {
  const phone = watched(phoneFor(name, balancer));
  await newcomer(phone, somewhere(), email);
  return phone;
}

/** A paid gig of Ann's that Ben has taken, both looking at it. */
async function takenGig(ann: Phone, ben: Phone, title: string) {
  await setUpPayouts(ben);
  await paidGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  await openMyGig(ann, title);
  await ann.sees('Chat with Ben');
  ann.putAway();
  const [gig] = await ann.myGigs();
  return gig.id as string;
}

const myId = async (phone: Phone) => (await phone.call('get', '/users/me')).user.id as string;
const orderRow = (id: string) => database('SELECT * FROM orders WHERE id = $1', [id])[0];
const payouts = (id: string) =>
  fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8').split(`Stripe payout for order ${id}:`).length - 1;
const onScreen = (phone: Phone, line: string | RegExp) =>
  phone.lines().filter((each) => (typeof line === 'string' ? each === line : line.test(each))).length;
const walletRows = async (phone: Phone, rows: string[]) => {
  await phone.goHome();
  await phone.tap('Wallet');
  const read = () => phone.lines().filter((line) => /^(Paid|Earned|Refunded)[^:]*:/.test(line)).sort();
  await until(phone, () => read().join() === [...rows].sort().join(), 10_000);
  readable(phone);
};

// ── Posting and paying ─────────────────────────────────────────────────

test('post: saved, but a 504 comes much too late; the same button again posts and charges once', async () => {
  const ann = await solo('Ann');
  balancer.answer(/^POST \/orders$/, 504, { done: true, afterMs: TOO_LONG });
  await fillInGig(ann, 'Carry a sofa');
  await eventually(ann, 'Could not post your gig');
  readable(ann);
  await ann.tap('Continue to payment');
  await ann.answer('Gig posted');

  const gigs = await ann.myGigs();
  expect(gigs.map((gig) => [gig.title, gig.paymentStatus])).toEqual([['Carry a sofa', 'PAID']]);
  expect(ann.device.sheetsShown).toBe(1);
  await walletRows(ann, ['Paid: Carry a sofa']);
});

test('post: saved behind a 503, then the app is closed; the gig is in My gigs, to be paid once', async () => {
  const ann = await solo('Ann');
  balancer.answer(/^POST \/orders$/, 503, { done: true, afterMs: 3000 });
  await fillInGig(ann, 'Sort the shed');
  await ann.answer('Could not post your gig');
  await reopen(ann);
  await openMyGig(ann, 'Sort the shed');
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.sees('Open');

  expect(await ann.myGigs()).toHaveLength(1);
  expect(ann.device.sheetsShown).toBe(1);
  await walletRows(ann, ['Paid: Sort the shed']);
});

test('pay: the card sheet is made but a 502 comes back, twice; the third Pay charges once', async () => {
  const ann = await solo('Ann');
  balancer.answer(/payment-sheet$/, 502, { done: true });
  balancer.answer(/payment-sheet$/, 504, { done: true, afterMs: 5000 });
  await fillInGig(ann, 'Hang curtains');
  await ann.answerBoth('Payment failed', 'Payment needed');
  await openMyGig(ann, 'Hang curtains');
  await ann.tap(/^Pay /);
  await ann.answer('Payment failed');
  readable(ann);
  await ann.tap(/^Pay /);
  await ann.answer('Payment received');
  await ann.sees('Open');

  expect(balancer.met).toHaveLength(2);
  expect(ann.device.sheetsShown).toBe(1);
  await walletRows(ann, ['Paid: Hang curtains']);
});

test('pay: charged, and then every question about the gig gets a 503; nobody is asked to pay again', async () => {
  const ann = await solo('Ann');
  ann.device.card = 'cancel';
  await fillInGig(ann, 'Wash windows');
  await ann.answer('Payment needed');
  await openMyGig(ann, 'Wash windows');
  const [{ id }] = await ann.myGigs();
  ann.device.card = 'pay';
  balancer.answer(new RegExp(`^GET /orders/${id}$`), 503, { times: 40 });
  await ann.tap(/^Pay /);
  await eventually(ann, 'Payment received');
  await awhile(ann);
  expect(ann.hasButton(/^Pay /)).toBe(false);
  readable(ann);

  // Away and back while it is still going on
  await ann.goHome();
  await ann.tap('My gigs');
  await ann.sees('Wash windows');
  balancer.heal();
  await openMyGig(ann, 'Wash windows');
  await ann.sees('Open');
  expect(ann.hasButton(/^Pay /)).toBe(false);
  expect(ann.device.sheetsShown).toBe(2);
  await walletRows(ann, ['Paid: Wash windows']);
});

// ── Taking a gig and letting it go ─────────────────────────────────────

test('accept: done, but answered 504 after five seconds; the page shows it and the requester hears once', async () => {
  const [ann, ben] = await pair('Ben');
  await setUpPayouts(ben);
  await postGig(ann, 'Walk the dog');
  await openMyGig(ann, 'Walk the dog');
  await openNearbyGig(ben, 'Walk the dog');
  balancer.answer(/\/accept$/, 504, { done: true, afterMs: 5000 });
  await ben.tap(/^Accept for /);
  await ben.answer('Accept this gig?', 'Accept');
  await eventually(ben, 'Could not accept this gig');
  await ben.sees('In progress');
  expect(ben.hasButton(/^Accept for /)).toBe(false);
  await ann.answer('Gig updated');
  await ben.goHome();
  await openMyGig(ben, 'Walk the dog', 'Helping');
  await ben.sees('Mark as done');
  readable(ben);
  expect(said(ann, /accepted/)).toHaveLength(1);
});

test('accept: a 503 with nothing done, so they press Accept again and have it once', async () => {
  const [ann, ben] = await pair('Ben');
  await setUpPayouts(ben);
  await postGig(ann, 'Water plants');
  await openNearbyGig(ben, 'Water plants');
  balancer.answer(/\/accept$/, 503);
  await ben.tap(/^Accept for /);
  await ben.answer('Accept this gig?', 'Accept');
  await ben.answer('Could not accept this gig');
  await ben.sees('Open');
  await accept(ben);
  await ben.goHome();
  await ben.tap('My gigs');
  await ben.sees('Helping (1)');
});

test('accept: done, the answer held too long, and the app closed meanwhile; it is there on reopening', async () => {
  const [ann, ben] = await pair('Ben');
  await setUpPayouts(ben);
  await postGig(ann, 'Fix the gate');
  await openNearbyGig(ben, 'Fix the gate');
  balancer.answer(/\/accept$/, 502, { done: true, afterMs: TOO_LONG });
  await ben.tap(/^Accept for /);
  await ben.answer('Accept this gig?', 'Accept');
  await reopen(ben);
  await ben.tap('My gigs');
  await ben.sees('Helping (1)');
  await openMyGig(ben, 'Fix the gate', 'Helping');
  await ben.sees('In progress');
  await awhile(ben);
  readable(ben);
});

test('drop out: a 502 with nothing done, then done behind a 504; the requester hears of it once', async () => {
  const [ann, ben] = await pair('Ben');
  const id = await takenGig(ann, ben, 'Rake leaves');
  const dropOut = async () => {
    await ben.tap('Cancel gig');
    await ben.answer('Drop out of this gig?', 'Drop out');
  };
  balancer.answer(/\/cancel$/, 502);
  await dropOut();
  await ben.answer('Could not cancel this gig');
  await ben.sees('In progress');
  expect(orderRow(id).status).toBe('ACCEPTED');

  balancer.answer(/\/cancel$/, 504, { done: true, afterMs: 4000 });
  await dropOut();
  await eventually(ben, 'Could not cancel this gig');
  await ben.sees(/^Accept for /);
  expect(ben.hasButton('Cancel gig')).toBe(false);
  await ann.answer('Gig updated');
  await ann.sees('Open');
  expect(said(ann, /dropped out/)).toHaveLength(1);
  await ben.goHome();
  await ben.tap('My gigs');
  await ben.sees('Helping (0)');
});

test('cancel a paid gig: done behind a 504 that comes too late; refunded once, shown as cancelled', async () => {
  const ann = await solo('Ann');
  const id = await paidGig(ann, 'Move a piano');
  await openMyGig(ann, 'Move a piano');
  balancer.answer(/\/cancel$/, 504, { done: true, afterMs: TOO_LONG });
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await eventually(ann, 'Could not cancel this gig');
  await ann.sees('Cancelled');
  expect(ann.hasButton('Cancel gig')).toBe(false);
  expect(orderRow(id).paymentStatus).toBe('REFUNDED');
  await walletRows(ann, ['Paid: Move a piano', 'Refunded: Move a piano']);
});

test('asking to cancel, then agreeing: each done behind an error page, one request and one refund', async () => {
  const spot = somewhere();
  const second = await Balancer.start();
  try {
    const ann = watched(phoneFor('Ann', balancer));
    const ben = watched(phoneFor('Ben', second));
    await newcomer(ann, spot);
    await newcomer(ben, spot);
    const id = await takenGig(ann, ben, 'Clear the garage');

    balancer.answer(/\/cancel$/, 503);
    await ann.tap('Cancel gig');
    await ann.answer('Cancel this gig?', 'Cancel gig');
    await ann.answer('Could not cancel this gig');
    await ann.sees('In progress');
    balancer.answer(/\/cancel$/, 502, { done: true });
    await ann.tap('Cancel gig');
    await ann.answer('Cancel this gig?', 'Cancel gig');
    await ann.answer('Could not cancel this gig');
    await ann.sees('Cancellation requested');
    expect(ann.hasButton('Cancel gig')).toBe(false);

    await ben.sees('Cancellation requested');
    expect(said(ben, /wants to cancel/)).toHaveLength(1);
    ben.putAway();
    second.answer(/cancel-request\/approve$/, 504, { done: true, afterMs: 5000 });
    await ben.tap('Agree to cancel');
    await ben.answer('Agree to cancel?', 'Agree');
    await eventually(ben, 'Could not cancel this gig');
    await ben.sees('Cancelled');
    expect(ben.hasButton('Agree to cancel')).toBe(false);
    await ann.answer('Gig updated');
    await ann.sees('Cancelled');
    expect(orderRow(id).paymentStatus).toBe('REFUNDED');
    await walletRows(ann, ['Paid: Clear the garage', 'Refunded: Clear the garage']);
    await walletRows(ben, []);
  } finally {
    second.stop();
  }
});

// ── Finishing ──────────────────────────────────────────────────────────

test('mark as done: a 504 with nothing done, then done behind a 502; told of once', async () => {
  const [ann, ben] = await pair('Ben');
  const id = await takenGig(ann, ben, 'Paint a door');
  const markDone = async () => {
    await ben.tap('Mark as done');
    await ben.answer('Work finished?', 'Mark as done');
  };
  balancer.answer(/mark-done$/, 504);
  await markDone();
  await ben.answer('Could not mark this gig as done');
  await ben.sees('Mark as done');
  expect(orderRow(id).doneAt).toBeNull();
  balancer.answer(/mark-done$/, 502, { done: true });
  await markDone();
  await ben.answer('Could not mark this gig as done');
  await ben.sees('Waiting for confirmation');
  expect(ben.hasButton('Mark as done')).toBe(false);
  await ann.answer('Gig updated');
  await ann.sees('Is the work done?');
  expect(said(ann, /finished/)).toHaveLength(1);
});

test('confirm: done behind a 503 that comes too late; paid to the helper once', async () => {
  const [ann, ben] = await pair('Ann');
  const id = await takenGig(ann, ben, 'Mow the grass');
  await ben.call('post', `/orders/${id}/mark-done`);
  await ann.answer('Gig updated');
  await ann.sees('Is the work done?');
  balancer.answer(/\/complete$/, 503, { done: true, afterMs: TOO_LONG });
  await ann.tap("Confirm it's done");
  await ann.answer('Is the work done?', 'Complete');
  await eventually(ann, 'Could not complete this gig');
  await ann.sees('Completed');
  expect(ann.hasButton("Confirm it's done")).toBe(false);
  readable(ann);
  expect(await sentToHelper(id)).toBe('$17.00');
  expect(payouts(id)).toBe(1);
  await walletRows(ben, ['Earned: Mow the grass']);
  await walletRows(ann, ['Paid: Mow the grass']);
});

test('report a problem: a 503 with nothing done, then done behind a 504; one report, payment on hold', async () => {
  const [ann, ben] = await pair('Ann');
  const id = await takenGig(ann, ben, 'Clean the oven');
  await ben.call('post', `/orders/${id}/mark-done`);
  await ann.answer('Gig updated');
  const report = async () => {
    await ann.tap('Report a problem');
    await ann.answer('Report a problem?', 'Report problem');
  };
  balancer.answer(/\/dispute$/, 503);
  await report();
  await ann.answer('Could not report the problem');
  await ann.sees('Is the work done?');
  expect(orderRow(id).disputedAt).toBeNull();
  balancer.answer(/\/dispute$/, 504, { done: true, afterMs: 3000 });
  await report();
  await eventually(ann, 'Could not report the problem');
  await ann.sees('Problem reported');
  expect(ann.hasButton('Report a problem')).toBe(false);
  await until(ben, () => said(ben, /reported a problem/).length > 0, 10_000);
  expect(said(ben, /reported a problem/)).toHaveLength(1);
});

// ── Chat ───────────────────────────────────────────────────────────────

test('chat over ordinary requests: a message stored behind a 502 and one lost to a 504 both arrive once', async () => {
  balancer.noWebsockets = true;
  const [ann, ben] = await pair('Ann');
  const id = await takenGig(ann, ben, 'Bring a ladder');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await chat(ann, 'Hello');
  await ben.sees('Hello');

  const sending = (text: string) => ({ body: new RegExp(text) });
  balancer.answer(/^POST \/socket\.io/, 502, { done: true, ...sending('Gate code is 12') });
  await chat(ann, 'Gate code is 12');
  await ben.sees('Gate code is 12');
  await ann.sees('Gate code is 12');
  await awhile(ann, 40);
  balancer.answer(/^POST \/socket\.io/, 504, sending('Come round the back'));
  await chat(ann, 'Come round the back');
  await until(ben, () => ben.reads('Come round the back'));
  await awhile(ann, 40);

  expect(balancer.met.filter((what) => what.startsWith('POST /socket.io'))).toHaveLength(2);
  const stored = database('SELECT message FROM chat_messages WHERE "orderId" = $1', [id]);
  expect(stored.map((row) => row.message).sort()).toEqual(['Come round the back', 'Gate code is 12', 'Hello']);
  for (const phone of [ann, ben]) {
    for (const line of ['Hello', 'Gate code is 12', 'Come round the back']) expect(onScreen(phone, line)).toBe(1);
    readable(phone);
  }
  expect(said(ann, /Message not sent/)).toEqual([]);
});

test('chat: opening it meets a 504; Try again or coming back to it shows everything once', async () => {
  const [ann, ben] = await pair('Ann');
  const id = await takenGig(ann, ben, 'Feed the fish');
  await ben.tap('Chat with Ann');
  await chat(ben, 'The key is under the mat');
  balancer.answer(/^GET \/chat\/.*messages/, 504, { afterMs: 3000 });
  await ann.tap('Chat with Ben');
  await ann.sees("Couldn't open this chat");
  readable(ann);
  expect(ann.hasButton('send')).toBe(false);
  await ann.tap('Try again');
  await ann.sees('The key is under the mat');
  expect(onScreen(ann, 'The key is under the mat')).toBe(1);
  // Once connected, the chat catches up quietly: that must not be what meets the next trouble
  await until(ann, () => balancer.passed.filter((what) => /^GET \/chat\/.*messages/.test(what)).length >= 2, 10_000);

  balancer.answer(/^GET \/chat\/.*messages/, 503);
  await ann.goBack();
  await ann.tap('Chat with Ben');
  await ann.sees("Couldn't open this chat");
  // Back out and in again instead
  await ann.goBack();
  await ann.tap('Chat with Ben');
  await ann.sees('The key is under the mat');
  expect(database('SELECT 1 FROM chat_messages WHERE "orderId" = $1', [id])).toHaveLength(1);
});

// ── Editing, safety, account ───────────────────────────────────────────

test('edit: a 502 with nothing done, then saved behind a 504; Save again changes nothing more', async () => {
  const ann = await solo('Ann');
  const id = await paidGig(ann, 'Water the lawn');
  await openMyGig(ann, 'Water the lawn');
  await ann.tap('Edit gig');
  await ann.type('What do you need done?', 'Water the lawn and hedge');
  balancer.answer(/^PUT /, 502);
  await ann.tap('Save changes');
  await ann.answer('Could not save your changes');
  expect(orderRow(id).title).toBe('Water the lawn');
  balancer.answer(/^PUT /, 504, { done: true, afterMs: 4000 });
  await ann.tap('Save changes');
  await eventually(ann, 'Could not save your changes');
  expect(orderRow(id).title).toBe('Water the lawn and hedge');
  await ann.tap('Save changes');
  await until(ann, () => !ann.hasButton('Save changes'), 10_000);
  await ann.sees('Water the lawn and hedge');
  readable(ann);
  expect((await ann.myGigs()).map((gig) => gig.title)).toEqual(['Water the lawn and hedge']);
});

/** Ann behind the balancer, reading Ben's gig. */
async function atBensGig(title: string) {
  const [ann, ben] = await pair('Ann');
  await paidGig(ben, title);
  await openNearbyGig(ann, title);
  return [ann, ben] as const;
}

test('block: a 503 with nothing done, then done behind a 504; blocked once and said truthfully', async () => {
  const [ann] = await atBensGig('Trim a tree');
  const block = async () => {
    await ann.tap('Report or block');
    await ann.answer('Options', 'Block user');
    await ann.answer('Block Ben?', 'Block');
  };
  const blocks = async () => database('SELECT 1 FROM user_blocks WHERE "blockerId" = $1', [await myId(ann)]).length;
  balancer.answer(/\/block$/, 503);
  await block();
  await ann.answer('Could not block');
  expect(await blocks()).toBe(0);
  balancer.answer(/\/block$/, 504, { done: true, afterMs: 5000 });
  await block();
  await eventually(ann, 'Could not block');
  // Tries again from where they are
  await block();
  await ann.answer('Blocked');
  await ann.sees('Gigs near you');
  await ann.doesNotSee('Trim a tree');
  expect(await blocks()).toBe(1);
  await ann.tap('Profile');
  await ann.sees('Blocked people');
  expect(onScreen(ann, 'Ben')).toBe(1);
});

test('report: filed behind a 502, sent again after reopening the app: one report', async () => {
  const [ann] = await atBensGig('Sweep a path');
  const report = async () => {
    await ann.tap('Report or block');
    await ann.answer('Options', 'Report');
    // Android shows the reasons two at a time
    await ann.answer('Why are you reporting this?', 'Spam');
  };
  balancer.answer(/\/reports$/, 502, { done: true, afterMs: 2000 });
  await report();
  await ann.answer('Could not send report');
  await reopen(ann);
  await openNearbyGig(ann, 'Sweep a path');
  await report();
  await ann.answer('Report sent');
  expect(database('SELECT 1 FROM reports WHERE "reporterId" = $1', [await myId(ann)])).toHaveLength(1);
});

async function changePassword(phone: Phone) {
  await phone.tap('Profile');
  await phone.tap('Change password');
  await phone.type('Current password', PASSWORD);
  await phone.type('New password', 'Rainy456day');
  await phone.type('Confirm new password', 'Rainy456day');
  await phone.tap('Save changes');
}

test('change password: a 503 with nothing done is not called a success, and the retry is', async () => {
  const ann = await solo('Ann');
  balancer.answer(/^PATCH \/users\/me$/, 503);
  await changePassword(ann);
  await ann.answer('Could not save your changes');
  expect(said(ann, /new password|Changes saved/i)).toEqual([]);
  await ann.tap('Save changes');
  await ann.answer('Changes saved');
  await reopen(ann);
});

test('change password: done behind a 504 that comes too late; told which password works, still logged in', async () => {
  const email = emailFor('Ann');
  const ann = await solo('Ann', email);
  balancer.answer(/^PATCH \/users\/me$/, 504, { done: true, afterMs: TOO_LONG });
  await changePassword(ann);
  expect(await eventually(ann, 'Changes saved')).toMatch(/new password/);
  await reopen(ann);
  await ann.tap('Profile');
  await ann.sees('Profile');
  expect(said(ann, /log in again/)).toEqual([]);
});

test('change password: done, and the check afterwards gets a 503 too; they can still get back in', async () => {
  const email = emailFor('Ann');
  const ann = await solo('Ann', email);
  balancer.answer(/^PATCH \/users\/me$/, 502, { done: true });
  balancer.answer(/^POST \/auth\/login$/, 503);
  await changePassword(ann);
  await ann.answer('Could not save your changes');
  await awhile(ann, 30);
  // They press it again; the old login has ended by now
  if (ann.hasButton('Save changes')) await ann.tap('Save changes');
  await ann.sees('New to PinGig?');
  ann.putAway();
  await logIn(ann, email, 'Rainy456day');
  await ann.sees('Gigs near you');
  readable(ann);
});

async function askToDelete(phone: Phone) {
  await phone.tap('Delete account');
  await phone.answer('Delete account?', 'Delete');
}

test('delete account: a 503 with nothing done keeps them in; then done behind a 504, and they are told', async () => {
  const email = emailFor('Ann');
  const ann = await solo('Ann', email);
  const accounts = () => database('SELECT 1 FROM users WHERE email = $1', [email]).length;
  await ann.tap('Profile');
  balancer.answer(/^DELETE \/users\/me$/, 503);
  await askToDelete(ann);
  await ann.answer('Could not delete account');
  expect(accounts()).toBe(1);
  balancer.answer(/^DELETE \/users\/me$/, 504, { done: true, afterMs: TOO_LONG });
  await askToDelete(ann);
  await eventually(ann, 'Account deleted');
  await ann.sees('New to PinGig?');
  expect(accounts()).toBe(0);
  expect(said(ann, /log in again/)).toEqual([]);
});

test('delete account: done, the check afterwards fails too; the next tries end at the sign-in screen', async () => {
  const email = emailFor('Ann');
  const ann = await solo('Ann', email);
  await ann.tap('Profile');
  // Loaded, so the 503 below isn't for this page's own request
  await ann.sees("Email can't be changed.");
  balancer.answer(/^DELETE \/users\/me$/, 502, { done: true });
  // Every question, as often as it is asked: the deletion also hangs up the live connection, and on a slow
  // computer the app finds out that way before the 502 arrives
  balancer.answer(/^GET /, 503, { times: Infinity });
  await askToDelete(ann);
  await ann.answer('Could not delete account');
  await askToDelete(ann);
  await ann.sees('New to PinGig?');
  balancer.heal();
  ann.putAway();
  await logIn(ann, email);
  await ann.sees(/Invalid|incorrect|wrong/i);
  readable(ann);
  await ann.closeApp();
  await ann.openApp();
  await ann.sees('New to PinGig?');
});

// ── Getting paid ───────────────────────────────────────────────────────

test('payout setup: the account is made behind a 504; the next try opens the same one', async () => {
  const ann = await solo('Ann');
  await ann.tap('Wallet');
  await ann.sees('Not set up yet');
  balancer.answer(/connect\/onboard$/, 504, { done: true, afterMs: 5000 });
  await ann.tap('Set up payouts');
  await eventually(ann, 'Could not open payout setup');
  expect(ann.device.openedLinks).toEqual([]);
  const account = database('SELECT "stripeAccountId" AS a FROM users WHERE id = $1', [await myId(ann)])[0].a;
  await ann.tap('Set up payouts');
  await finishPayoutSetup(ann);
  expect(ann.device.openedLinks).toHaveLength(1);
  expect(ann.device.openedLinks[0]).toContain(account);
  await ann.leaveAndReturn();
  await ann.sees('Ready to receive payments');
  balancer.answer(/connect\/status$/, 503);
  await ann.leaveAndReturn();
  await awhile(ann);
  await ann.sees('Ready to receive payments');
  readable(ann);
});

test('payout status gets a 503 on the first look: not knowing is not called "not set up"', async () => {
  const ann = await solo('Ann');
  await setUpPayouts(ann);
  balancer.answer(/connect\/status$/, 503);
  await ann.tap('Wallet');
  await ann.sees("Couldn't check your payout setup");
  expect(ann.reads('Not set up yet')).toBe(false);
  await ann.pullToRefresh();
  await ann.sees('Ready to receive payments');
  readable(ann);
});

test('wallet while the payment settings get a 503: no made-up balance, no missing payments', async () => {
  // The balancer's bad minute starts before the app has asked how payments work
  balancer.answer(/payments\/config$/, 503, { times: 30 });
  const ann = await solo('Ann');
  await paidGig(ann, 'Paid before');
  await ann.tap('Wallet');
  // Not knowing is said, and nothing is made up
  await ann.answer("Couldn't load your wallet");
  await awhile(ann);
  readable(ann);
  const during = ann.lines().filter((line) => /Virtual currency|Your balance|No payments yet|^\$\d/.test(line));
  balancer.heal();
  await ann.pullToRefresh();
  await ann.sees('Paid: Paid before');
  expect(during).toEqual([]);
});

test('a look at the wallet fails long after a newer one worked: not a word of it', async () => {
  const ann = await solo('Ann');
  await paidGig(ann, 'Paid and shown');
  balancer.answer(/wallet\/balance$/, 503, { afterMs: 3_000 });
  await ann.tap('Wallet');
  await ann.tap('Nearby');
  await ann.tap('Wallet');
  await ann.sees('Paid: Paid and shown');
  expect(balancer.met).toEqual([]);
  await ann.until(() => balancer.met.length > 0, 'for the first look to fail');
  await awhile(ann);
  expect(ann.device.dialogs).toHaveLength(0);
  expect(ann.reads('Paid: Paid and shown')).toBe(true);
});
