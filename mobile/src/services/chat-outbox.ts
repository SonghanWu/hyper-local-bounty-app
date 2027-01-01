import type { Socket } from 'socket.io-client';
import { uuid } from '../utils/uuid';
import { currentLogin } from './login';
import { unsentMessages } from './unsent-messages';
import { startAgain } from './websocket.service';

const SEND_TIMEOUT_MS = 10000;
/** Longer than a few tries to reconnect, so a lift or a short tunnel goes unnoticed. */
const CONNECT_TIMEOUT_MS = 8000;

/** 'unknown': it left the phone, but nothing came back in time. */
export type SendResult = { status: 'sent' | 'offline' | 'unknown' } | { status: 'refused'; reason: string; gone?: boolean };

interface Outgoing {
  id: string;
  since: number;
  text: string;
  to?: string;
  /** Handed to the current connection. */
  onItsWay: boolean;
  timer: ReturnType<typeof setTimeout>;
  finish: (result: SendResult) => void;
}

/** What this login still has to send, per gig: also when its chat was left and opened again. */
const waitingFor = new Map<string, Outgoing[]>();

/** A message that takes longer than this is shown as being sent. Most are in the chat before. */
const SHOW_AFTER_MS = 1000;
export type Sending = { id: string; text: string; since: number };
const watchers = new Map<string, () => void>();
const keyOf = (orderId: string) => `${currentLogin()} ${orderId}`;

/** What of this gig's chat has been on its way for a while, newest first. Returns what ends the watching. */
export function watchSending(orderId: string, show: (sending: Sending[]) => void) {
  const key = keyOf(orderId);
  let timer: ReturnType<typeof setTimeout>;
  let shown = '';
  const look = () => {
    clearTimeout(timer);
    const now = Date.now();
    const all = waitingFor.get(key) ?? [];
    const slow = all.filter(({ since }) => now - since >= SHOW_AFTER_MS);
    const ids = slow.map(({ id }) => id).join();
    if (ids !== shown) show(slow.map(({ id, text, since }) => ({ id, text, since })).reverse());
    shown = ids;
    const next = all.find((message) => !slow.includes(message));
    if (next) timer = setTimeout(look, Math.max(next.since + SHOW_AFTER_MS - now, 10));
  };
  watchers.set(key, look);
  look();
  return () => {
    clearTimeout(timer);
    if (watchers.get(key) === look) watchers.delete(key);
  };
}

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
  private readonly key: string;

  constructor(
    private socket: Socket,
    private orderId: string,
  ) {
    const key = (this.key = keyOf(orderId));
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
        since: Date.now(),
        text,
        to,
        onItsWay: false,
        timer: setTimeout(() => message.finish({ status: 'offline' }), CONNECT_TIMEOUT_MS),
        finish: (result) => {
          clearTimeout(message.timer);
          const place = this.waiting.indexOf(message);
          if (place >= 0) this.waiting.splice(place, 1);
          watchers.get(this.key)?.();
          // After their login expired it stays for when they are back
          if (this.key === keyOf(this.orderId)) unsentMessages.settled(message.id);
          resolve(result);
        },
      };
      this.waiting.push(message);
      watchers.get(this.key)?.();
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
      message.timer = setTimeout(() => {
        message.finish({ status: 'unknown' });
        // The line is probably dead, which the phone can take over a minute to notice. Trying again needs a new one
        if (this.socket.connected) startAgain(this.socket);
      }, SEND_TIMEOUT_MS);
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
