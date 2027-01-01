import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsString, MaxLength, MinLength } from 'class-validator';

/** Nothing anyone can see: zero-width characters, fillers and the empty braille cell. */
const isInvisible = (text: string) => /^[\s\p{Default_Ignorable_Code_Point}\p{Cf}\u0085\u2800]*$/u.test(text);

const clean = (text: string) => text.replace(/\u0000/g, '').replace(/\p{Surrogate}/gu, '\ufffd').trim();

/** Trims, and drops NUL bytes and half characters, which the database would refuse or change. */
export const cleanText = (value: unknown) => {
  if (typeof value !== 'string') return value;
  const text = clean(value);
  return isInvisible(text) ? '' : text;
};

/** Titles and names stand in the middle of our mails, where a line break would let them add lines of their own. */
export const oneLine = (value: unknown) =>
  typeof value === 'string' ? (cleanText(value) as string).replace(/[\s\u0085]+/g, ' ') : value;

/** User-entered text: cleaned first, then length-checked. */
export function CleanText(opts: { min?: number; max: number; message?: string; oneLine?: boolean }) {
  return applyDecorators(
    Transform(({ value }) => (opts.oneLine ? oneLine(value) : cleanText(value))),
    IsString(),
    MinLength(opts.min ?? 0, { message: opts.message ?? (opts.min === 1 ? ({ property }) => `The ${property} is empty. Use words people can read.` : undefined) }),
    MaxLength(opts.max, { message: opts.message }),
  );
}
