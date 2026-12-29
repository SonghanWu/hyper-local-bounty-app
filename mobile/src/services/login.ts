/**
 * Which login the app is on. Someone can log out, and someone else log in on the
 * same phone, while an answer is still on its way: it must not reach the new person.
 */
let current = 0;

export const currentLogin = () => current;

/** Someone logged in or out. */
export function loginChanged() {
  current += 1;
}

/**
 * Goes on only if this is still the same login. Otherwise it never does, so
 * nothing that would have followed (a pop-up, a payment sheet, a saved user) happens.
 */
export function ifStillOn<T>(login: number, value: T): Promise<T> {
  return login === current ? Promise.resolve(value) : new Promise(() => {});
}
