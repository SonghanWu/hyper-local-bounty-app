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
