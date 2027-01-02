/**
 * Screens left open while things change: the server hanging up the live
 * connections against the network dropping, the app away for a long time, both
 * people on the same gig page, the chat and each tab. Nobody pulls to refresh.
 */
import net, { type AddressInfo, type Socket } from 'net';
import { Network, phoneFor, ServerTrouble, type Phone } from './support';
import { Faulty } from './support/faults';
import { accept, chat, newcomer, openMyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';
import { happenedAt } from './support/time';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(done: () => boolean, what: string, ms = 15_000) {
  for (const end = Date.now() + ms; !done(); ) {
    if (Date.now() > end) throw new Error(`Still waiting ${what}`);
    await sleep(100);
  }
}

/**
 * One phone's connection, which can do what the server does when it hangs up a
 * live connection by itself: unlike a lost signal, the app is told, and has to
 * connect again on its own.
 */
async function balancer() {
  const links = new Set<Socket>();
  const live = new Set<Socket>();
  let down = false;
  let opened = 0;
  const server = net.createServer((phone) => {
    if (down) return void phone.destroy();
    const backend = net.connect(Number(new URL(process.env.FLOW_URL!).port), 'localhost');
    phone.once('data', (data) => {
      if (/^upgrade: websocket/im.test(data.toString('latin1'))) {
        opened += 1;
        live.add(phone);
      }
    });
    for (const [from, to] of [[phone, backend], [backend, phone]]) {
      links.add(from);
      from.on('error', () => undefined);
      from.on('close', () => {
        links.delete(from);
        live.delete(from);
        to.destroy();
      });
      from.pipe(to);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  /** An unmasked text frame, as the server sends them. */
  const frame = (text: string) => Buffer.concat([Buffer.from([0x81, text.length]), Buffer.from(text)]);
  const cut = () => {
    down = true;
    for (const link of links) link.destroy();
  };
  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    cut,
    restore: () => void (down = false),
    /** Socket.IO's "disconnect", for gig updates and, if it is open, the chat; then waits for a new connection. */
    async hangUp({ chatOpen = false } = {}) {
      const before = opened;
      expect(live.size).toBeGreaterThan(0);
      for (const phone of live) {
        phone.write(frame('41'));
        if (chatOpen) phone.write(frame('41/chat,'));
      }
      // While it is away, whatever happens is not announced to this phone
      return () => until(() => opened > before && live.size > 0, 'for the app to connect again');
    },
    stop() {
      cut();
      server.close();
    },
  };
}

type Line = Awaited<ReturnType<typeof balancer>>;
const lines: Line[] = [];
const networks: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const line of [...lines.splice(0), ...networks.splice(0)]) line.stop();
});

async function line() {
  const made = await balancer();
  lines.push(made);
  return made;
}

async function network() {
  const made = await Network.start();
  networks.push(made);
  return made;
}

/** Ann and Ben next to each other, Ben ready to be paid, and Ann's paid gig. */
async function annAndBen(title: string, through: { ann?: { url: string }; ben?: { url: string } } = {}) {
  const home = somewhere();
  const ann = await newcomer(phoneFor('Ann', through.ann), home);
  const ben = await newcomer(phoneFor('Ben', through.ben), home);
  await setUpPayouts(ben);
  const id = await paidGig(ann, title);
  return { ann, ben, id, home };
}

/** The same, with Ben already on the job. */
async function atWork(title: string, through: { ann?: { url: string }; ben?: { url: string } } = {}) {
  const all = await annAndBen(title, through);
  await all.ben.call('post', `/orders/${all.id}/accept`);
  return all;
}

/** Both look at the gig. */
async function bothOnTheGig(ann: Phone, ben: Phone, title: string) {
  await openMyGig(ann, title);
  await openMyGig(ben, title, 'Helping');
}

const titles = (phone: Phone) => phone.device.dialogs.map((dialog) => dialog.title);

/** Read the news that popped up, however often. */
async function dismissNews(phone: Phone) {
  while (phone.device.dialogs.length) await phone.answer(/./);
}

async function confirm(phone: Phone) {
  await phone.tap("Confirm it's done");
  await phone.answer('Is the work done?', 'Complete');
  await phone.answer('Gig completed');
}

// ── Both on the same gig page ─────────────────────────────────────────

test('the server hangs up on both while the gig is accepted, done and confirmed: both pages keep up', async () => {
  const hers = await line();
  const his = await line();
  const { ann, ben, id } = await annAndBen('Carry boxes', { ann: hers, ben: his });
  await openMyGig(ann, 'Carry boxes');
  await ben.tap('Nearby');
  await ben.pullToRefresh();
  await ben.tap('Carry boxes');
  await ben.sees('Requester');

  // Accepted in the moment Ann's phone is between two connections
  let back = await hers.hangUp();
  await accept(ben);
  await back();
  await ann.sees('Chat with Ben');
  await dismissNews(ann);

  back = await hers.hangUp();
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await back();
  await ann.sees('Is the work done?');
  await dismissNews(ann);

  back = await his.hangUp();
  await confirm(ann);
  await back();
  await ben.sees('Completed');
  await ben.doesNotSee('Waiting for confirmation');
  await dismissNews(ben);

  // Connected again, so the next news is announced, once
  await ann.sees('Completed');
  await sleep(1000);
  expect([titles(ann), titles(ben)]).toEqual([[], []]);
  expect((await ann.call('get', `/orders/${id}`)).order.status).toBe('COMPLETED');
});

test('a cancel request and its refusal, each while the other has no signal: both pages end up the same', async () => {
  const hers = await network();
  const his = await network();
  const { ann, ben } = await atWork('Mow the lawn', { ann: hers, ben: his });
  await bothOnTheGig(ann, ben, 'Mow the lawn');

  his.cut();
  await ann.tap('Cancel gig');
  await ann.answer('Cancel this gig?', 'Cancel gig');
  await ann.answer('Cancellation requested');
  expect(ben.reads('Cancellation requested')).toBe(false);
  his.restore();
  await ben.sees('Cancellation requested');
  expect(ben.hasButton('Mark as done')).toBe(false);

  hers.cut();
  await ben.tap('Decline');
  await ben.answer('Decline cancellation?', 'Decline');
  await ben.sees('Cancellation declined');
  hers.restore();
  await ann.sees('Cancellation declined');
  await ann.doesNotSee('Cancellation requested');
  expect(ann.hasButton('Cancel gig')).toBe(false);
  expect(ann.hasButton("Confirm it's done")).toBe(true);
});

test('a problem is reported and judged while first one and then the other is cut off', async () => {
  const hers = await network();
  const his = await network();
  const { ann, ben, id } = await atWork('Clean the gutter', { ann: hers, ben: his });
  await bothOnTheGig(ann, ben, 'Clean the gutter');
  // The test judge reads in the chat who it is to decide for
  await ann.tap('Chat with Ben');
  await chat(ann, 'My side [fake:refund]');
  await ann.sees(/My side/);
  await ann.goBack();
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.sees('Is the work done?');
  await dismissNews(ann);

  his.cut();
  await ann.tap('Report a problem');
  await ann.answer('Report a problem?', 'Report problem');
  await ann.sees('Problem reported');
  his.restore();
  await ben.sees('Problem reported');
  await ben.doesNotSee('Waiting for confirmation');
  await dismissNews(ben);

  // The verdict arrives while Ann is in a tunnel
  hers.cut();
  let status = '';
  for (let i = 0; i < 150 && status !== 'COMPLETED' && status !== 'CANCELLED'; i++) {
    await sleep(200);
    status = (await ben.call('get', `/orders/${id}`)).order.status;
  }
  expect(status).toBe('CANCELLED');
  await ben.sees('Cancelled');
  expect(ann.reads('Problem reported')).toBe(true);
  hers.restore();
  await ann.sees('Cancelled');
  await ann.doesNotSee('Problem reported');
  await ben.doesNotSee('Problem reported');
});

// ── Away for hours ────────────────────────────────────────────────────

test('in a pocket for days with the chat open: every message once, and the page says it is all paid', async () => {
  const hers = await network();
  const { ann, ben, id } = await atWork('Paint a shed', { ann: hers });
  await openMyGig(ann, 'Paint a shed');
  await ann.tap('Chat with Ben');
  await openMyGig(ben, 'Paint a shed', 'Helping');
  await ben.tap('Chat with Ann');
  await chat(ann, 'Morning');
  await ben.sees('Morning');

  await ann.goTo('background');
  hers.cut();
  await chat(ben, 'Bought the paint');
  await chat(ben, 'All painted');
  await ben.goBack();
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ben.sees('Waiting for confirmation');
  // Nobody confirms for three days
  happenedAt(id, 'doneAt', new Date(Date.now() - 73 * 3_600_000));
  await ben.sees('Completed');
  hers.restore();
  await ann.goTo('active');

  await ann.sees('All painted');
  await ann.sees('Bought the paint');
  for (const text of ['Morning', 'Bought the paint', 'All painted']) {
    expect(ann.lines().filter((each) => each === text)).toHaveLength(1);
  }
  await ann.goBack();
  await ann.sees('Completed');
  expect(ann.hasButton("Confirm it's done")).toBe(false);
  expect(ann.hasButton('Report a problem')).toBe(false);
});

test('the app comes back to a connection that died without a word: the open chat shows what was written', async () => {
  const faulty = await Faulty.start();
  networks.push(faulty);
  const { ann, ben } = await atWork('Feed the fish', { ann: faulty });
  await openMyGig(ann, 'Feed the fish');
  await ann.tap('Chat with Ben');
  await openMyGig(ben, 'Feed the fish', 'Helping');
  await ben.tap('Chat with Ann');
  await chat(ben, 'On my way');
  await ann.sees('On my way');

  // Wi-Fi gives way to mobile data in the pocket: nothing arrives on the old connection
  await ann.goTo('background');
  faulty.deafen();
  await chat(ben, 'The food is gone, buying more');
  await ben.sees('The food is gone, buying more');
  await ann.goTo('active');

  await ann.sees('The food is gone, buying more');
});

// ── Many reconnections ────────────────────────────────────────────────

test('hung up on again and again in a chat: each message once on both phones, one pop-up for news', async () => {
  const hers = await line();
  const { ann, ben } = await atWork('Water the lemon', { ann: hers });
  await openMyGig(ann, 'Water the lemon');
  await ann.tap('Chat with Ben');
  await openMyGig(ben, 'Water the lemon', 'Helping');
  await ben.tap('Chat with Ann');
  await chat(ann, 'Hello Ben');
  await ben.sees('Hello Ben');

  const said = ['Hello Ben'];
  for (let i = 1; i <= 4; i++) {
    const back = await hers.hangUp({ chatOpen: true });
    said.push(`From Ben ${i}`, `From Ann ${i}`);
    await chat(ben, `From Ben ${i}`);
    await chat(ann, `From Ann ${i}`);
    await back();
    await ann.sees(`From Ben ${i}`);
    await ben.sees(`From Ann ${i}`);
  }
  await sleep(1500);
  for (const phone of [ann, ben]) {
    for (const text of said) expect([text, phone.lines().filter((each) => each === text).length]).toEqual([text, 1]);
  }
  expect(titles(ann)).toEqual([]);
  // The gig updates come back a moment after the chat does
  await sleep(2000);

  await ann.goBack();
  await ben.goBack();
  await ben.tap('Mark as done');
  await ben.answer('Work finished?', 'Mark as done');
  await ann.sees('Is the work done?');
  await sleep(1500);
  expect(titles(ann)).toEqual(['Gig updated']);
});

// ── A slow answer ─────────────────────────────────────────────────────

test('a slow answer about "accepted" lands after "done" is already shown: the page stays on done', async () => {
  const slow = await ServerTrouble.start();
  networks.push(slow);
  const { ann, ben, id } = await annAndBen('Fix the gate', { ann: slow });
  await openMyGig(ann, 'Fix the gate');

  const release = slow.hold(new RegExp(`GET /orders/${id}$`));
  await ben.call('post', `/orders/${id}/accept`);
  await until(() => slow.hits === 1, 'for the page to ask about the gig');
  // Time for the server to write that answer before anything else happens
  await sleep(1500);
  await ben.call('post', `/orders/${id}/mark-done`);
  await ann.sees('Is the work done?');
  release();
  await sleep(1500);
  await dismissNews(ann);

  expect({ asksAnn: ann.reads('Is the work done?'), canReport: ann.hasButton('Report a problem') }).toEqual({
    asksAnn: true,
    canReport: true,
  });
});

// ── The tabs ──────────────────────────────────────────────────────────

test('watching My gigs when the signal drops and someone accepts: the list names the helper', async () => {
  const hers = await network();
  const { ann, ben, id } = await annAndBen('Wash the car', { ann: hers });
  await ann.tap('My gigs');
  await ann.sees('Open');

  hers.cut();
  await ben.call('post', `/orders/${id}/accept`);
  hers.restore();

  await ann.sees('Ben is your helper');
});

test('watching the Wallet while the requester confirms: the money appears', async () => {
  const { ann, ben, id } = await atWork('Stack the wood');
  await ben.call('post', `/orders/${id}/mark-done`);
  await ben.tap('Wallet');
  await ben.sees('No payments yet');

  await ann.call('post', `/orders/${id}/complete`);

  await ben.sees('Earned: Stack the wood');
});

test.each([
  ['Wallet', 'No payments yet', 'Earned: Stack the wood'],
  ['My gigs', 'Stack the wood', /^Completed$/],
])('watching %s, and the one question after the news is met by a server in trouble: it asks again by itself', async (tab, before, after) => {
  const server = await ServerTrouble.start();
  try {
    const { ann, ben, id } = await atWork('Stack the wood', { ben: server });
    await ben.call('post', `/orders/${id}/mark-done`);
    await ben.tap(tab);
    if (tab === 'My gigs') await ben.tap(/^Helping/);
    await ben.sees(before);
    server.on(/my-orders/, { status: 502 });

    await ann.call('post', `/orders/${id}/complete`);

    await ben.sees(after);
    expect(server.hits).toBe(1);
  } finally {
    server.stop();
  }
});

test('on Nearby, the distance is changed in a dead spot: the list comes back with the signal', async () => {
  const his = await network();
  const { ben } = await annAndBen('Sweep the path', { ben: his });
  await ben.pullToRefresh();
  await ben.sees('Sweep the path');

  his.cut();
  await ben.tap('5 km');
  await ben.sees("Couldn't load gigs");
  his.restore();

  await ben.sees('Sweep the path');
  await ben.doesNotSee("Couldn't load gigs");
});

test('a gig taken while it is being looked at in the Nearby list: the tap explains, the list is then right', async () => {
  const { ben, home } = await annAndBen('Untaken');
  const cat = await newcomer(phoneFor('Cat'), home);
  await setUpPayouts(cat);
  const dee = await newcomer(phoneFor('Dee'), home);
  const id = await paidGig(dee, 'Gone in a flash');
  await ben.pullToRefresh();
  await ben.sees('Gone in a flash');

  await cat.call('post', `/orders/${id}/accept`);
  await ben.tap('Gone in a flash');
  await ben.answer("Couldn't load this gig");
  await ben.sees('Gigs near you');
  await ben.doesNotSee('Gone in a flash');
  await ben.sees('Untaken');
});
