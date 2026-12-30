type Read = (name: string) => string | undefined;
const fromEnvironment: Read = (name) => process.env[name];

/**
 * A number from the environment, or the default if it isn't set. A mistyped
 * one stops the server at its start, where a deploy notices, instead of
 * quietly changing what people are charged or paid.
 */
export function numberSetting(
  name: string,
  normal: number,
  { min = 0, max = Infinity, read = fromEnvironment }: { min?: number; max?: number; read?: Read } = {},
): number {
  const text = read(name);
  if (text === undefined) return normal;
  const value = Number(text);
  if (text.trim() === '' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${name}="${text}" is not a number from ${min} to ${max}`);
  }
  return value;
}

/** One of a few words, or undefined if it isn't set. */
export function choiceSetting<T extends string>(name: string, choices: readonly T[], read = fromEnvironment): T | undefined {
  const text = read(name);
  if (text === undefined || (choices as readonly string[]).includes(text)) return text as T | undefined;
  throw new Error(`${name}="${text}" is not one of ${choices.join(', ')}`);
}
