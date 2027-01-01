import { EventEmitter } from 'events';
import { io } from 'socket.io-client';
import * as SecureStore from 'expo-secure-store';
import websocketService from '../src/services/websocket.service';

/** The live connection, on a network that comes and goes. Real drops: flows/weak-network.flow.tsx */
jest.mock('socket.io-client', () => ({ io: jest.fn() }));
jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn() }));
jest.mock('../src/services/geofencing.service', () => ({ __esModule: true, default: { stopMonitoring: jest.fn() } }));

class FakeSocket extends EventEmitter {
  connected = false;
  answer: (event: string, data: unknown) => Promise<unknown> = async () => ({ success: true, users: [] });
  timeout = jest.fn(() => ({ emitWithAck: (event: string, data: unknown) => this.answer(event, data) }));
  disconnect = jest.fn(() => void (this.connected = false));
  up() {
    this.connected = true;
    this.emit('connect');
  }
}
const sockets: FakeSocket[] = [];
const token = SecureStore.getItemAsync as jest.Mock;
beforeEach(() => {
  websocketService.disconnect();
  sockets.length = 0;
  for (const level of ['log', 'error'] as const) jest.spyOn(console, level).mockImplementation(() => {});
  token.mockResolvedValue('t1');
  (io as jest.Mock).mockClear().mockImplementation(() => (sockets.push(new FakeSocket()), sockets[sockets.length - 1]));
});

async function connect() {
  const result = websocketService.connect();
  await new Promise((resolve) => setImmediate(resolve));
  return { result, socket: sockets[sockets.length - 1] };
}

it('does not connect without a login', async () => {
  token.mockResolvedValue(null);
  expect(await websocketService.connect()).toBe(false);
  expect(io).not.toHaveBeenCalled();
});

it('a first attempt still under way ends when another one or a log out takes its place', async () => {
  const first = await connect();
  const second = await connect();
  expect(await first.result).toBe(false);
  second.socket.up();
  expect(await second.result).toBe(true);

  const third = await connect();
  websocketService.disconnect();
  expect(await third.result).toBe(false);
});

it('connects although the login could not be read at first', async () => {
  token.mockRejectedValueOnce(new Error('User interaction is not allowed'));
  websocketService.connect();
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(io).toHaveBeenCalledTimes(1);
});

it('reports a failed first attempt, keeps trying, and tells listeners when it works', async () => {
  const onConnect = jest.fn();
  websocketService.on('connect', onConnect);
  const { result, socket } = await connect();
  socket.emit('connect_error', new Error('offline'));
  expect(await result).toBe(false);
  expect((io as jest.Mock).mock.calls[0][1].reconnectionAttempts).toBeUndefined(); // no limit
  expect(socket.disconnect).not.toHaveBeenCalled();
  socket.up();
  expect(onConnect).toHaveBeenCalledTimes(1);
  expect(websocketService.getConnectionStatus()).toBe(true);
  websocketService.off('connect', onConnect);
});

it('sends the login saved at that moment with every attempt', async () => {
  await connect();
  const { auth } = (io as jest.Mock).mock.calls[(io as jest.Mock).mock.calls.length - 1][1];
  for (const now of ['t1', 't2']) {
    token.mockResolvedValue(now);
    expect(await new Promise((resolve) => auth(resolve))).toEqual({ token: now });
  }
});

it('keeps listeners over a new connection, and drops removed ones', async () => {
  const [kept, removed] = [jest.fn(), jest.fn()];
  websocketService.on('order_accepted', kept);
  websocketService.on('order_accepted', removed);
  await connect();
  const { socket } = await connect();
  websocketService.off('order_accepted', removed);
  expect(sockets[0].disconnect).toHaveBeenCalled(); // never two at once
  socket.emit('order_accepted', { orderId: 'o1' });
  expect(kept).toHaveBeenCalledTimes(1);
  expect(removed).not.toHaveBeenCalled();
  websocketService.off('order_accepted', kept);
});

const ASK: Array<[string, () => Promise<unknown>, onFailure: unknown]> = [
  ['updateLocation', () => websocketService.updateLocation(1, 2), false],
];
describe.each(ASK)('%s', (_, ask, onFailure) => {
  it('fails at once without a connection', async () => {
    expect(await ask()).toEqual(onFailure);
  });
  it.each<[string, () => Promise<unknown>]>([
    ['no answer in time', () => Promise.reject(new Error('operation has timed out'))],
    ['a refusal', async () => ({ error: 'Unauthorized' })],
    ['an empty answer', async () => undefined],
  ])('fails on %s', async (__, answer) => {
    const { socket } = await connect();
    socket.up();
    socket.answer = answer;
    expect(await ask()).toEqual(onFailure);
    expect(socket.timeout).toHaveBeenCalledWith(5000);
  });
  it('works', async () => {
    const { socket } = await connect();
    socket.up();
    expect(await ask()).toBeTruthy();
  });
});
