/**
 * Our logs contain messages, locations and requests. They help while developing,
 * but on a customer's phone anyone with a cable could read them.
 */
if (!__DEV__) {
  for (const level of ['log', 'info', 'debug', 'warn', 'error'] as const) {
    console[level] = () => {};
  }
}
