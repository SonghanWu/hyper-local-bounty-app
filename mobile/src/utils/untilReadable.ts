const TRIES = 10;
const PAUSE_MS = 300;

/** The Keychain and the storage can be locked for a moment while the phone wakes up. */
export async function untilReadable<T>(read: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await read();
    } catch (error) {
      if (tries === TRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
    }
  }
}
