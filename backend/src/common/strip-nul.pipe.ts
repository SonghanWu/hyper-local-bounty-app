import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

/** Deeper than any request of ours; stops a nested bomb from exhausting the stack. */
const MAX_DEPTH = 8;

/** Names every object has already. Nothing of ours uses them, and libraries trip over them. */
const TAKEN = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf']);

function strip(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.replace(/\u0000/g, '').replace(/\p{Surrogate}/gu, '\ufffd');
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) throw new BadRequestException('Invalid request');
  if (Array.isArray(value)) return value.map((item) => strip(item, depth + 1));
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  if (Object.keys(value).some((key) => TAKEN.has(key))) throw new BadRequestException('Invalid request');
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, strip(item, depth + 1)]));
}

/** Drops NUL bytes and half characters from everything a client sends: Postgres and others refuse them with an error. */
@Injectable()
export class StripNulPipe implements PipeTransform {
  transform(value: unknown) {
    return strip(value);
  }
}
