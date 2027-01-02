import { io, Socket } from 'socket.io-client';
import { ChatMessage } from '../src/chat/chat-message.entity';
import { Order, OrderStatus } from '../src/orders/order.entity';
import { Report } from '../src/safety/report.entity';
import { User } from '../src/users/user.entity';
import { Harness } from './harness';

/**
 * The community guidelines hold wherever someone can write what others read:
 * it is refused with the word to change, nothing of it is kept, nobody is told.
 */
jest.setTimeout(60_000);

let h: Harness;
let ann: User; // posts gigs
let ben: User; // helps
const sockets: Socket[] = [];

beforeAll(async () => {
  h = await Harness.start();
});
afterAll(() => h.stop());
beforeEach(async () => {
  [ann, ben] = [await h.user('Ann', false), await h.user('Ben')];
});
afterEach(() => sockets.splice(0).forEach((s) => s.disconnect()));

const BAD = 'Bring me cocaine please';
const why = `The PinGig community guidelines don't allow "cocaine". Please edit it and try again.`;
const place = { rewardAmount: 20, latitude: 40.8, longitude: -73.9 };

it.each([
  ['title', { title: BAD }],
  ['description', { title: 'Carry boxes', description: BAD }],
])('a new gig with it in the %s', async (_field, text) => {
  expect(await h.http('POST', '/orders', { as: ann, body: { ...place, ...text } })).toMatchObject({ status: 400, body: { message: why } });
  expect(await h.db.getRepository(Order).countBy({ requesterId: ann.id })).toBe(0);
});

it.each(['title', 'description'])('a changed %s: the gig stays as it was', async (field) => {
  const order = await h.paidOrder(ann);
  expect(await h.http('PUT', `/orders/${order.id}`, { as: ann, body: { [field]: BAD } })).toMatchObject({ status: 400, body: { message: why } });
  expect(await h.order(order.id)).toMatchObject({ title: order.title, description: order.description });
});

it('a name, when registering and later', async () => {
  const email = `cocaine-${ann.id}@test.com`;
  const body = { name: 'Cocaine Carl', email, password: 'Passw0rd1' };
  const refused = { status: 400, body: { message: why } };
  expect(await h.http('POST', '/auth/register', { body })).toMatchObject(refused);
  expect(await h.db.getRepository(User).countBy({ email })).toBe(0);
  expect(await h.http('PATCH', '/users/me', { as: ann, body: { name: body.name } })).toMatchObject(refused);
  expect(await h.db.getRepository(User).findOneByOrFail({ id: ann.id })).toMatchObject({ name: 'Ann' });
});

it('a message: the sender is told which word, the other one sees nothing, and the next one goes through', async () => {
  const order = await h.acceptedOrder(ann, ben);
  const connect = async (user: User) => {
    const socket = io(`${h.url}/chat`, { auth: { token: h.token(user) }, forceNew: true, reconnection: false, transports: ['websocket'] });
    sockets.push(socket);
    await socket.timeout(5000).emitWithAck('join_chat', { orderId: order.id });
    return socket;
  };
  const [from, to] = [await connect(ann), await connect(ben)];
  const heard: string[] = [];
  to.on('new_message', (m) => heard.push(m.message));
  const say = (message: string) => from.timeout(5000).emitWithAck('send_message', { orderId: order.id, message });
  expect(await say(BAD)).toMatchObject({ error: why });
  expect(await say('Bring me coffee please')).toMatchObject({ success: true });
  await new Promise((r) => setTimeout(r, 200));
  expect(heard).toEqual(['Bring me coffee please']);
  expect((await h.db.getRepository(ChatMessage).findBy({ orderId: order.id })).map((m) => m.message)).toEqual(heard);
});

describe('What the team can do about a report is in its mail, ready to paste', () => {
  const act = async (body: object) => {
    const made = await h.http('POST', '/reports', { as: ben, body: { reason: 'SCAM', ...body } });
    expect(made.status).toBe(201);
    const { id } = await h.db.getRepository(Report).findOneByOrFail({ reporterId: ben.id });
    for (let i = 0; i < 100 && !h.teamMails('New report').some((m) => m.text.includes(id)); i++) await new Promise((r) => setTimeout(r, 20));
    return h.teamMails('New report').find((m) => m.text.includes(id))!.text.split('\n').filter((line) => line.includes('moderate.js'));
  };
  const remove = (order: Order) => `Remove the gig: node dist/scripts/moderate.js remove-gig ${order.id}`;
  const suspend = (user: User) => `Suspend the user: node dist/scripts/moderate.js suspend ${user.id}`;

  it('an open gig: take it down, or suspend who posted it', async () => {
    const order = await h.paidOrder(ann);
    expect(await act({ orderId: order.id })).toEqual([remove(order), suspend(ann)]);
  });

  it('a gig that is over: only the person', async () => {
    const order = await h.paidOrder(ann);
    await h.set(order.id, { status: OrderStatus.CANCELLED });
    expect(await act({ orderId: order.id })).toEqual([suspend(ann)]);
  });

  it('a person, and a message', async () => {
    expect(await act({ reportedUserId: ann.id })).toEqual([suspend(ann)]);
    const cat = await h.user('Cat');
    const order = await h.acceptedOrder(ben, cat);
    const message = await h.say(order, cat, 'Pay me outside');
    await h.db.getRepository(Report).delete({ reporterId: ben.id });
    expect(await act({ messageId: message.id })).toEqual([remove(order), suspend(cat)]);
  });
});
