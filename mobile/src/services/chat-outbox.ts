import type { Socket } from 'socket.io-client';
import { uuid } from '../utils/uuid';

const SEND_TIMEOUT_MS = 10000;
/** Longer than a few tries to reconnect, so a lift or a short tunnel goes unnoticed. */
const CONNECT_TIMEOUT_MS = 8000;

/** 'unknown': it left the phone, but nothing came back in time. */
export type SendResult = { status: 'sent' | 'offline' | 'unknown' } | { status: 'refused'; reason: string };

interface Outgoing {
  id: string;
  text: string;
  /** Handed to the current connection. */
  onItsWay: boolean;
  timer: ReturnType<typeof setTimeout>;
  finish: (result: SendResult) => void;
}

/**
 * Sends chat messages in the order they were typed. One that was on its way when
 * the connection broke goes out again on the next one, under the same id, so the
 * server keeps it once.
 */
export class ChatOutbox {
  private waiting: Outgoing[] = [];

  constructor(
    private socket: Socket,
    private orderId: string,
  ) {
    socket.on('connect', () => this.flush());
    socket.on('disconnect', () => this.waiting.forEach((message) => (message.onItsWay = false)));
  }

  send(text: string): Promise<SendResult> {
    return new Promise((resolve) => {
      const message: Outgoing = {
        id: uuid(),
        text,
        onItsWay: false,
        timer: setTimeout(() => message.finish({ status: 'offline' }), CONNECT_TIMEOUT_MS),
        finish: (result) => {
          clearTimeout(message.timer);
          this.waiting = this.waiting.filter((other) => other !== message);
          resolve(result);
        },
      };
      this.waiting.push(message);
      this.flush();
    });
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
        { id: message.id, orderId: this.orderId, message: message.text },
        (response: { error?: string }) =>
          message.finish(response.error ? { status: 'refused', reason: response.error } : { status: 'sent' }),
      );
    }
  }
}
