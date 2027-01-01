import { keptOnPhone } from './kept-on-phone';
import { unsentMessages } from './unsent-messages';

/**
 * Half-written messages, so leaving a chat to read the gig doesn't lose them.
 * Each is for one person on one gig: a new helper must not find words meant for
 * the one before.
 */
export const chatDrafts = new Map<string, string>();
export const draftKey = (orderId: string, personId: string) => `${orderId} ${personId}`;

/** Who each gig's chat was last with, for when it can't be asked. */
export const chattingWith = new Map<string, string>();

/** Words back in a field that may have reached the chat after all, by message id. */
const unconfirmed = new Map<string, { key: string; text: string }>();

const listeners = new Map<string, Set<(text: string) => void>>();

/** Hear of text that comes back to a draft, e.g. sent before the chat was last opened. */
export function onDraftReturned(key: string, listener: (text: string) => void): () => void {
  const mine = listeners.get(key) ?? new Set();
  listeners.set(key, mine.add(listener));
  return () => {
    mine.delete(listener);
    if (!mine.size && listeners.get(key) === mine) listeners.delete(key);
  };
}

/** What is in the field now. */
export function keepText(key: string, text: string): void {
  if (text) chatDrafts.set(key, text);
  else chatDrafts.delete(key);
  void onPhone.save();
}

function change(key: string, text: string): void {
  keepText(key, text);
  listeners.get(key)?.forEach((listener) => listener(text));
}

/** Put a message that was not sent back, after anything written since. */
export function returnToDraft(key: string, text: string): void {
  change(key, [chatDrafts.get(key), text].filter(Boolean).join('\n'));
}

/** The same for one that may have arrived: see `idToSendAgain` and `draftArrived`. */
export function returnUnconfirmed(key: string, id: string, text: string): void {
  unconfirmed.set(id, { key, text });
  returnToDraft(key, text);
}

/** Sent again unchanged, it keeps its id, so the server keeps it once. */
export function idToSendAgain(key: string, text: string): string | undefined {
  for (const [id, message] of unconfirmed) {
    if (message.key !== key || message.text.trim() !== text.trim()) continue;
    unconfirmed.delete(id);
    return id;
  }
}

/** It is in the chat, so it leaves the field, unless it was rewritten there. */
export function draftArrived(id: string): void {
  const message = unconfirmed.get(id);
  if (!message) return;
  unconfirmed.delete(id);
  const lines = `\n${chatDrafts.get(message.key)}\n`;
  const without = lines.replace(`\n${message.text}\n`, () => '\n');
  if (without !== lines) change(message.key, without.slice(1, -1));
}

interface Drafts {
  drafts: [string, string][];
  people: [string, string][];
  sent: [string, { key: string; text: string }][];
}

/** Of someone whose login expired, out of reach until they are back. */
let aside: ({ owner: string } & Drafts) | null = null;

const onPhone = keptOnPhone<Drafts>('chat_drafts', () => {
  if (chatDrafts.size) return { of: { drafts: [...chatDrafts], people: [...chattingWith], sent: [...unconfirmed] } };
  if (!aside) return null;
  const { owner, ...of } = aside;
  return { of, owner };
});

function putBack({ drafts, people, sent }: Drafts): void {
  people.forEach(([orderId, person]) => chattingWith.has(orderId) || chattingWith.set(orderId, person));
  sent.forEach(([id, message]) => {
    unconfirmed.set(id, message);
    // In its field again, so not to be put there a second time
    void unsentMessages.settled(id);
  });
  // Last, as this writes all of it to the phone. Written since, it is newer
  drafts.forEach(([key, text]) => chatDrafts.has(key) || change(key, text));
}

/** From before the app was closed, if it was them. */
export async function restoreDrafts(): Promise<void> {
  const { drafts, people, sent } = (await onPhone.read()) ?? {};
  const isText = (all: unknown) => Array.isArray(all) && all.every((each) => typeof each?.[0] === 'string' && typeof each[1] === 'string');
  if (aside || !drafts || !people || !sent || !isText(drafts) || !isText(people) || !Array.isArray(sent)) return;
  putBack({ drafts, people, sent: sent.filter((each) => typeof each?.[1]?.key === 'string' && typeof each[1].text === 'string') });
}

/** `sending`: messages with no answer yet, which may or may not be in the chat. */
export function setDraftsAside(owner: string, sending: { orderId: string; id: string; text: string; to?: string }[] = []): void {
  const sent = [
    ...unconfirmed,
    ...sending.map(({ orderId, id, text, to }) => [id, { key: draftKey(orderId, to ?? ''), text }] as const),
  ] as [string, { key: string; text: string }][];
  if (!chatDrafts.size && !sending.length) return;
  const drafts = new Map(chatDrafts);
  for (const [, { key, text }] of sent.slice(unconfirmed.size)) {
    drafts.set(key, [drafts.get(key), text].filter(Boolean).join('\n'));
  }
  aside = { owner, drafts: [...drafts], people: [...chattingWith], sent };
}

/** Someone has logged in: theirs again if they are the same person, gone for good if not. */
export function takeDraftsBack(userId: string): void {
  const before = aside;
  // What is on the phone, if anything, is read later
  if (!before) return;
  aside = null;
  if (before.owner === userId) putBack(before);
  else void onPhone.save();
}

export function dropDraftsAside(): void {
  aside = null;
}

export function forgetDrafts(): void {
  chatDrafts.clear();
  chattingWith.clear();
  unconfirmed.clear();
  void onPhone.save();
}

/** As when the app starts. */
export function resetDrafts(): void {
  aside = null;
  chatDrafts.clear();
  chattingWith.clear();
  unconfirmed.clear();
  onPhone.reset();
}
