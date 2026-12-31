import type { Socket } from 'socket.io-client';
import { uuid } from '../utils/uuid';
import { currentLogin } from './login';
import { unsentMessages } from './unsent-messages';

const SEND_TIMEOUT_MS = 10000;
/** Longer than a few tries to reconnect, so a lift or a short tunnel goes unnoticed. */
const CONNECT_TIMEOUT_MS = 8000;

/** 'unknown': it left the phone, but nothing came back in time. */
export type SendResult = { status: 'sent' | 'offline' | 'unknown' } | { status: 'refused'; reason: string; gone?: boolean };

interface Outgoing {
  id: string;
  text: string;
  to?: string;
  /** Handed to the current connection. */
  onItsWay: boolean;
  timer: ReturnType<typeof setTimeout>;
  finish: (result: SendResult) => void;
}

/** What this login still has to send, per gig: also when its chat was left and opened again. */
const waitingFor = new Map<string, Outgoing[]>();

/** Everything this login has not had an answer to yet. */
export function stillSending(): Array<{ orderId: string; id: string; text: string; to?: string }> {
  const mine = `${currentLogin()} `;
  return [...waitingFor].flatMap(([key, messages]) =>
    key.startsWith(mine) ? messages.map(({ id, text, to }) => ({ orderId: key.slice(mine.length), id, text, to })) : [],
  );
}

/**
 * Sends chat messages in the order they were typed. One that was on its way when
 * the connection broke goes out again on the next one, under the same id, so the
 * server keeps it once.
 */
export class ChatOutbox {
  private readonly waiting: Outgoing[];

  constructor(
    private socket: Socket,
    private orderId: string,
  ) {
    const key = `${currentLogin()} ${orderId}`;
    this.waiting = waitingFor.get(key) ?? [];
    waitingFor.set(key, this.waiting);
    const startOver = () => this.waiting.forEach((message) => (message.onItsWay = false));
    // The chat was opened again: from now on this connection sends what is left
    startOver();
    socket.on('connect', () => this.flush());
    socket.on('disconnect', startOver);
  }

  send(text: string, to?: string, id: string = uuid()): Promise<SendResult> {
    return new Promise((resolve) => {
      const message: Outgoing = {
        id,
        text,
        to,
        onItsWay: false,
        timer: setTimeout(() => message.finish({ status: 'offline' }), CONNECT_TIMEOUT_MS),
        finish: (result) => {
          clearTimeout(message.timer);
          const place = this.waiting.indexOf(message);
          if (place >= 0) this.waiting.splice(place, 1);
          unsentMessages.settled(message.id);
          resolve(result);
        },
      };
      this.waiting.push(message);
      unsentMessages.keep({ id, orderId: this.orderId, text, to });
      this.flush();
    });
  }

  /** Messages from before the app was closed, which nobody is sending any more. */
  async leftBehind(): Promise<Array<{ id: string; text: string; to?: string }>> {
    return unsentMessages.take(this.orderId, (id) => this.waiting.some((message) => message.id === id));
  }

  /** The message is in the chat, even if the answer to sending it got lost. */
  arrived(id: string) {
    this.waiting.find((message) => message.id === id)?.finish({ status: 'sent' });
  }

  private flush() {
    if (!this.socket.connected) return;
    for (const message of this.waiting.filter((each) => !each.onItsWay)) {
      message.onItsWay = true;
      clearTimeout(message.timer);
      message.timer = setTimeout(() => message.finish({ status: 'unknown' }), SEND_TIMEOUT_MS);
      this.socket.emit(
        'send_message',
        { id: message.id, orderId: this.orderId, message: message.text, to: message.to || undefined },
        (response: { error?: string; gone?: boolean }) =>
          message.finish(
            response.error ? { status: 'refused', reason: response.error, gone: response.gone } : { status: 'sent' },
          ),
      );
    }
  }
}
