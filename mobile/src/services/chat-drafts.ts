/** Half-written messages by gig, so leaving a chat to read the gig doesn't lose them. */
export const chatDrafts = new Map<string, string>();

const listeners = new Map<string, Set<(text: string) => void>>();

/** Hear of text that comes back to a gig's draft, e.g. sent before the chat was last opened. */
export function onDraftReturned(orderId: string, listener: (text: string) => void): () => void {
  const mine = listeners.get(orderId) ?? new Set();
  listeners.set(orderId, mine.add(listener));
  return () => {
    mine.delete(listener);
    if (!mine.size && listeners.get(orderId) === mine) listeners.delete(orderId);
  };
}

/** Put a message that was not sent back, after anything written since. */
export function returnToDraft(orderId: string, text: string): void {
  const texts = [chatDrafts.get(orderId), text].filter(Boolean).join('\n');
  chatDrafts.set(orderId, texts);
  listeners.get(orderId)?.forEach((listener) => listener(texts));
}
