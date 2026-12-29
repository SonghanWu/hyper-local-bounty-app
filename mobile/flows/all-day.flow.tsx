/** The app left open all day: nothing piles up, and what should stop does. */
import { Network, phoneFor, type Phone } from './support';
import { accept, chat, emailFor, logIn, logOut, newcomer, openMyGig, openNearbyGig, somewhere } from './support/people';
import { paidGig, setUpPayouts } from './support/seed';

const PASSWORD = 'Sunny123day';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Repeating timers that are running, on all phones. */
const intervals = new Set<unknown>();
const realSet = global.setInterval;
const realClear = global.clearInterval;
global.setInterval = ((...args: Parameters<typeof setInterval>) => {
  const id = realSet(...args);
  intervals.add(id);
  return id;
}) as typeof setInterval;
global.clearInterval = ((id: any) => {
  intervals.delete(id);
  realClear(id);
}) as typeof clearInterval;

/** One phone's network, noting what it asks for and which live connections are open. */
async function watched() {
  const network = await Network.start();
  const requests: string[] = [];
  const live = new Set<unknown>();
  (network as any).server.on('connection', (socket: any) => {
    socket.on('data', (data: Buffer) => {
      const text = data.toString('latin1');
      for (const [, method, path] of text.matchAll(/(GET|POST|PUT|PATCH|DELETE) (\/\S*) HTTP\/1\.1/g)) {
        requests.push(`${method} ${path.split('?')[0]}`);
      }
      if (/^upgrade: websocket/im.test(text)) live.add(socket);
    });
    socket.on('close', () => live.delete(socket));
  });
  return {
    network,
    live: () => live.size,
    /** The requests made while doing this. */
    async during(action: () => Promise<unknown>, settleMs = 1000) {
      const before = requests.length;
      await action();
      await sleep(settleMs);
      return requests.slice(before);
    },
  };
}

let line: Awaited<ReturnType<typeof watched>>;
beforeEach(async () => {
  line = await watched();
});
afterEach(() => line.network.stop());

const times = (list: string[], wanted: RegExp) => list.filter((item) => wanted.test(item)).length;
const appListeners = (phone: Phone) => (phone as any).appStateListeners.size as number;
const updates = (phone: Phone) => phone.device.dialogs.filter((d) => d.title === 'Gig updated').length;

/** Wait for the chat to be open and ready for typing. */
const inChat = (phone: Phone) => phone.type('Type a message', '');

async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 300 && !done(); i++) await sleep(100);
  if (!done()) throw new Error(`Still waiting ${what}`);
}

/** Ann posted a paid gig that Ben is helping with. Ann's phone is the watched one. */
async function annAndBenAtWork(title: string) {
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann', line.network), location);
  const ben = await newcomer(phoneFor('Ben'), location);
  await setUpPayouts(ben);
  const id = await paidGig(ann, title);
  await openNearbyGig(ben, title);
  await accept(ben);
  return { ann, ben, id };
}

test('two hundred page changes: listeners, timers and connections stay as they were', async () => {
  const { ann, ben } = await annAndBenAtWork('Walk the dog');
  const round = async () => {
    await ann.tap('Map');
    await ann.sees(/gigs? within/);
    await ann.tap('My gigs');
    await ann.tap('Walk the dog');
    await ann.tap('Chat with Ben');
    await inChat(ann);
    await ann.goBack();
    await ann.goBack();
    await ann.tap('Wallet');
    await ann.tap('Paid: Walk the dog');
    await ann.sees('Requester');
    await ann.goBack();
    await ann.tap('Profile');
    await ann.tap('Nearby');
  };
  await round();
  await sleep(500);
  const start = { listeners: appListeners(ann), timers: intervals.size, live: line.live() };
  for (let i = 0; i < 16; i++) await round();
  await sleep(500);
  expect({ listeners: appListeners(ann), timers: intervals.size, live: line.live() }).toEqual(start);
  expect(start.live).toBe(1);
  expect(ann.device.watchers.size).toBe(0);
  expect(ann.device.dialogs).toEqual([]);

  // One refresh, one request
  const pulled = await line.during(() => ann.pullToRefresh());
  expect(times(pulled, /GET \/orders\/nearby/)).toBe(1);
  await ann.tap('My gigs');
  await ann.sees('Walk the dog');
  expect(times(await line.during(() => ann.pullToRefresh()), /GET \/orders\/my-orders/)).toBe(1);
  await ann.tap('Wallet');
  await sleep(500);
  const wallet = await line.during(() => ann.pullToRefresh());
  expect(times(wallet, /GET \/orders\/my-orders/)).toBe(1);
  expect(times(wallet, /GET \/wallet\/balance/)).toBe(1);

  // One piece of news, one pop-up and one reload
  await openMyGig(ann, 'Walk the dog');
  const news = await line.during(async () => {
    await ben.tap('Mark as done');
    await ben.answer('Work finished?', 'Mark as done');
    await ann.sees('Gig updated');
  }, 1500);
  expect(updates(ann)).toBe(1);
  expect(times(news, /GET \/orders\/[0-9a-f-]{36}$/)).toBe(1);
  await ann.answer('Gig updated');
  await ann.goBack();

  // The map asks every ten seconds, but only while it is the page being looked at
  await ann.tap('Map');
  await ann.tap('Profile');
  await sleep(500);
  expect(times(await line.during(() => sleep(11_000), 0), /nearby/)).toBe(0);
  // Longer than usual: CI is about three times slower
}, 300_000);

test('location is followed only while the switch is on and someone is logged in', async () => {
  const email = emailFor('Ann');
  const location = somewhere();
  const ann = await newcomer(phoneFor('Ann', line.network), location, email);
  const watching = () => ann.device.watchers.size;

  await ann.toggle('Share my location');
  await until(() => watching() === 1, 'for the watch');
  for (const tab of ['Map', 'My gigs', 'Wallet', 'Profile', 'Nearby']) await ann.tap(tab);
  await ann.leaveAndReturn();
  expect(watching()).toBe(1);
  await ann.toggle('Share my location');
  await until(() => watching() === 0, 'for the watch to stop');

  await ann.toggle('Share my location');
  await until(() => watching() === 1, 'for the watch');
  await logOut(ann);
  expect(watching()).toBe(0);
  await until(() => line.live() === 0, 'for the live connection to close');

  await logIn(ann, email);
  await ann.sees('Gigs near you');
  expect(watching()).toBe(0);
  await ann.toggle('Share my location');
  await until(() => watching() === 1, 'for the watch');

  // The password changes on another phone, which ends this login
  const other = phoneFor('Ann');
  other.device.location = location;
  await other.openApp();
  await logIn(other, email);
  await other.sees('Gigs near you');
  await other.call('get', '/users/me');
  await other.tap('Profile');
  await other.tap('Change password');
  await other.type('Current password', PASSWORD);
  await other.type('New password', 'Rainy456day');
  await other.type('Confirm new password', 'Rainy456day');
  await other.tap('Save changes');
  await other.answer('Changes saved');
  await ann.tap('My gigs');
  await ann.answer('Please log in again');
  await ann.sees('New to PinGig?');
  expect(watching()).toBe(0);
  await until(() => line.live() === 0, 'for the live connection to close');
});

test('six lost connections later: one live connection, one message, one pop-up', async () => {
  const { ann, ben } = await annAndBenAtWork('Feed the cat');
  await openMyGig(ann, 'Feed the cat');
  await ann.tap('Chat with Ben');
  await ben.tap('Chat with Ann');
  await inChat(ann);
  await chat(ben, 'Hello');
  await ann.sees('Hello');

  for (let i = 0; i < 6; i++) {
    line.network.cut();
    await sleep(300);
    line.network.restore();
    await until(() => line.live() === 1, `to reconnect, time ${i + 1}`);
  }
  await sleep(1500);
  // The chat shares the one connection
  expect(line.live()).toBe(1);
  await chat(ben, 'Cat is fed');
  await ann.sees('Cat is fed');
  await sleep(500);
  expect(ann.lines().filter((text) => text === 'Cat is fed')).toHaveLength(1);

  await ann.goBack();
  await ben.goBack();
  const news = await line.during(async () => {
    await ben.tap('Mark as done');
    await ben.answer('Work finished?', 'Mark as done');
    await ann.sees('Gig updated');
  }, 1500);
  expect(updates(ann)).toBe(1);
  expect(times(news, /GET \/orders\/[0-9a-f-]{36}$/)).toBe(1);
});

test('tapping a gig notification while in its chat does not stack a second gig page', async () => {
  const { ann, ben, id } = await annAndBenAtWork('Water the roses');
  await openMyGig(ann, 'Water the roses');
  // Three times during the day: in the chat, a banner about this gig is tapped
  for (let i = 0; i < 3; i++) {
    await ann.tap('Chat with Ben');
    await inChat(ann);
    ann.device.tapNotification(id);
    await ann.sees('Requester');
  }
  await sleep(1000);

  const news = await line.during(async () => {
    await ben.tap('Mark as done');
    await ben.answer('Work finished?', 'Mark as done');
    await ann.sees('Gig updated');
  }, 1500);
  expect({
    popUps: updates(ann),
    reloads: times(news, /GET \/orders\/[0-9a-f-]{36}$/),
    liveConnections: line.live(),
  }).toEqual({ popUps: 1, reloads: 1, liveConnections: 1 });
});
