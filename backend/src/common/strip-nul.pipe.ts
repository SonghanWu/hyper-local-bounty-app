import { Injectable, PipeTransform } from '@nestjs/common';

/** Deeper than any request of ours; stops a nested bomb from exhausting the stack. */
const MAX_DEPTH = 8;

function strip(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.replace(/\u0000/g, '');
  if (depth >= MAX_DEPTH || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => strip(item, depth + 1));
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, strip(item, depth + 1)]));
}

/** Drops NUL bytes from everything a client sends: Postgres refuses them with an error. */
@Injectable()
export class StripNulPipe implements PipeTransform {
  transform(value: unknown) {
    return strip(value);
  }
}
