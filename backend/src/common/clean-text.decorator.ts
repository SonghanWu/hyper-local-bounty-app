import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsString, MaxLength, MinLength } from 'class-validator';

/** Trims, and drops NUL bytes and half characters, which the database would refuse or change. */
export const cleanText = (value: unknown) =>
  typeof value === 'string' ? value.replace(/\u0000/g, '').replace(/\p{Surrogate}/gu, '\ufffd').trim() : value;

/** Titles and names stand in the middle of our mails, where a line break would let them add lines of their own. */
export const oneLine = (value: unknown) =>
  typeof value === 'string' ? (cleanText(value) as string).replace(/[\s\u0085]+/g, ' ') : value;

/** User-entered text: cleaned first, then length-checked. */
export function CleanText(opts: { min?: number; max: number; message?: string; oneLine?: boolean }) {
  return applyDecorators(
    Transform(({ value }) => (opts.oneLine ? oneLine(value) : cleanText(value))),
    IsString(),
    MinLength(opts.min ?? 0, { message: opts.message }),
    MaxLength(opts.max, { message: opts.message }),
  );
}
