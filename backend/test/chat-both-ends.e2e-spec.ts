import { randomUUID } from 'crypto';
import { io, Socket } from 'socket.io-client';
import { Harness } from './harness';

let h: Harness;
const sockets: Socket[] = [];

beforeAll(async () => {
  h = await Harness.start();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterAll(async () => {
  sockets.forEach((socket) => socket.disconnect());
  await h.stop();
});

async function talking() {
  const [ann, ben] = [await h.user('Ann'), await h.user('Ben')];
  const order = await h.acceptedOrder(ann, ben);
  const socket = io(`${h.url}/chat`, { auth: { token: h.token(ann) }, transports: ['websocket'], forceNew: true });
  sockets.push(socket);
  await new Promise<void>((resolve) => socket.on('connect', () => resolve()));
  const send = (message: string, id?: string) =>
    socket.timeout(20_000).emitWithAck('send_message', { id, orderId: order.id, message });
  return { send };
}

it('at the flood limit: says it is about messages, and one already in the chat is not called unsent', async () => {
  const { send } = await talking();
  const id = randomUUID();
  expect(await send('first', id)).toMatchObject({ success: true });
  await Promise.all(Array.from({ length: 299 }, (_, i) => send(`${i}`)));

  expect(await send('one too many', randomUUID())).toEqual({
    error: 'You have sent too many messages. Try again in 15 minutes.',
  });
  // Its answer was lost, so the phone sends it again
  expect(await send('first', id)).toMatchObject({ success: true, data: { id, message: 'first' } });
}, 60_000);

it("a helper who left sends a message again whose answer was lost: the owner's chat does not turn back to them", async () => {
  const [ann, ben, cat] = [await h.user('Ann'), await h.user('Ben'), await h.user('Cat')];
  const order = await h.acceptedOrder(ann, ben);
  const connect = async (user: typeof ann) => {
    const socket = io(`${h.url}/chat`, { auth: { token: h.token(user) }, transports: ['websocket'], forceNew: true });
    sockets.push(socket);
    await new Promise<void>((resolve) => socket.on('connect', () => resolve()));
    return socket;
  };
  const [annPhone, benPhone] = [await connect(ann), await connect(ben)];
  const heard: string[] = [];
  annPhone.on('new_message', (m) => heard.push(m.message));
  await annPhone.timeout(5000).emitWithAck('join_chat', { orderId: order.id });
  const id = randomUUID();
  const send = () => benPhone.timeout(5000).emitWithAck('send_message', { id, orderId: order.id, message: 'On my way' });
  expect(await send()).toMatchObject({ success: true });
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(heard).toEqual(['On my way']);

  await h.orders.cancelOrder(order.id, ben.id);
  await h.orders.acceptOrder(order.id, cat.id);
  expect(await send()).toMatchObject({ success: true, data: { id } });
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(heard).toEqual(['On my way']);
});
