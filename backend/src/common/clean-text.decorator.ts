import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsString, MaxLength, MinLength } from 'class-validator';

/** Trims and drops NUL bytes, which Postgres text columns reject. */
export const cleanText = (value: unknown) =>
  typeof value === 'string' ? value.replace(/\u0000/g, '').trim() : value;

/** User-entered text: cleaned first, then length-checked. */
export function CleanText(opts: { min?: number; max: number }) {
  return applyDecorators(
    Transform(({ value }) => cleanText(value)),
    IsString(),
    MinLength(opts.min ?? 0),
    MaxLength(opts.max),
  );
}
