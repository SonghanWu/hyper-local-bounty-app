/**
 * Lets a test hold back the answer of any one thing the app asks of the phone
 * (storage, the keychain, permissions, GPS, Stripe's sheet), see
 * `device.slowStep`, or have the phone fail to do it, see `device.failStep`.
 */
export function slowly<T extends object>(part: string, library: T): T {
  const { device } = require('./device-state');
  for (const [name, { value: real }] of Object.entries(Object.getOwnPropertyDescriptors(library))) {
    if (typeof real !== 'function') continue;
    (library as any)[name] = Object.assign((...args: unknown[]) => {
      // Stripe's library puts its errors in the answer instead
      if ((part === 'storage' || name.endsWith('Async')) && device.failStep?.(`${part} ${name}`)) return Promise.reject(new Error(`${name} failed`));
      const answer = real(...args);
      if (!device.slowStep || typeof answer?.then !== 'function') return answer;
      return answer.finally(() => device.slowStep?.(`${part} ${name}`));
    }, real);
  }
  return library;
}
