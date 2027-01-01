import { ChatOutbox } from '../src/services/chat-outbox';

jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

/** A connection that answers only when the test says so. */
function fakeSocket(connected: boolean) {
  const listeners: Record<string, () => void> = {};
  const sent: { id: string; message: string; answer: (response: object) => void }[] = [];
  return {
    sent,
    io: { disconnect: jest.fn(), open: jest.fn() },
    connected,
    on: (event: string, listener: () => void) => void (listeners[event] = listener),
    emit: (_: string, { id, message }: any, answer: any) => void sent.push({ id, message, answer }),
    change(event: 'connect' | 'disconnect') {
      this.connected = event === 'connect';
      listeners[event]();
    },
  };
}

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

it('sends again, once and in order, what was on its way when the connection broke', async () => {
  const socket = fakeSocket(true);
  const outbox = new ChatOutbox(socket as any, 'gig');
  const results = [outbox.send('one'), outbox.send('two')];
  socket.change('disconnect');
  results.push(outbox.send('three'));
  socket.change('connect');

  expect(socket.sent.map((m) => m.message)).toEqual(['one', 'two', 'one', 'two', 'three']);
  expect(socket.sent[2].id).toBe(socket.sent[0].id);
  expect(new Set(socket.sent.map((m) => m.id)).size).toBe(3);
  socket.sent.slice(2).forEach((m) => m.answer({ success: true }));
  expect(await Promise.all(results)).toEqual(Array(3).fill({ status: 'sent' }));

  socket.change('disconnect');
  socket.change('connect');
  expect(socket.sent).toHaveLength(5);
});

it('takes a message that shows up in the chat as sent, though its answer was lost', async () => {
  const socket = fakeSocket(true);
  const outbox = new ChatOutbox(socket as any, 'gig');
  const result = outbox.send('hello');
  socket.change('disconnect');
  outbox.arrived(socket.sent[0].id);
  expect(await result).toEqual({ status: 'sent' });
  socket.change('connect');
  expect(socket.sent).toHaveLength(1);
});

it('gives up on a message that never left, and does not send it later', async () => {
  const socket = fakeSocket(false);
  const result = new ChatOutbox(socket as any, 'gig').send('hello');
  jest.advanceTimersByTime(8000);
  expect(await result).toEqual({ status: 'offline' });
  socket.change('connect');
  expect(socket.sent).toEqual([]);
});

it('says so when no answer came, and passes on a refusal', async () => {
  const socket = fakeSocket(true);
  const outbox = new ChatOutbox(socket as any, 'gig');
  const lost = outbox.send('lost');
  const refused = outbox.send('refused');
  socket.sent[1].answer({ error: 'You cannot message this user' });
  expect(await refused).toEqual({ status: 'refused', reason: 'You cannot message this user' });
  jest.advanceTimersByTime(10000);
  expect(await lost).toEqual({ status: 'unknown' });
  // The next try gets a new line
  expect(socket.io.disconnect).toHaveBeenCalledTimes(1);
  expect(socket.io.open).toHaveBeenCalledTimes(1);
});
