import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsEmail, IsOptional, IsString, MaxLength, MinLength, Matches } from 'class-validator';
import { CleanText, cleanText } from '../../common/clean-text.decorator';

/** The password rules, shared by sign-up and password change. */
export function StrongPassword() {
  return applyDecorators(
    IsString(),
    MinLength(8, { message: 'Password must be at least 8 characters long' }),
    MaxLength(128, { message: 'Password must be at most 128 characters long' }),
    Matches(/^(?=.*\p{Ll})(?=.*\p{Lu})(?=.*\d)/su, {
      message: 'Password must contain at least one uppercase letter, one lowercase letter, and one number',
    }),
  );
}

/** "+1 (212) 555-0100" and "+12125550100" are one number, in Arabic digits too. '' without any digit. */
export const normalizePhone = (value: unknown) => {
  if (typeof value !== 'string') return value;
  const digits = value
    .normalize('NFKC')
    .replace(/[\u0660-\u0669\u06f0-\u06f9\u0e50-\u0e59]/g, (digit) => String(digit.charCodeAt(0) & 15))
    .replace(/[^\d+]/g, '');
  return /\d/.test(digits) ? digits : '';
};

/**
 * The ways one number may have been stored, for looking it up: people leave out their own
 * country's code, which here is +1. The first one is the same for all of them.
 */
export const phoneForms = (phone: string): string[] => {
  const number = normalizePhone(phone) as string;
  const american = number.match(/^(?:\+?1|001)?([2-9]\d{2}[2-9]\d{6})$/)?.[1];
  if (american) return [`+1${american}`, `1${american}`, american, `001${american}`];
  const abroad = number.match(/^(?:\+|00)(\d+)$/)?.[1];
  return abroad ? [`+${abroad}`, `00${abroad}`] : [number];
};

/** What a login's wrong passwords are counted under, however the number was typed. */
export const loginName = (identifier: string): string =>
  (!identifier.includes('@') && phoneForms(identifier)[0]) || identifier;

export class RegisterDto {
  // Email is required: it's how accounts are verified (no SMS costs).
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsEmail({}, { message: 'Check your email address, for example name@example.com.' })
  email: string;

  // '' means "not given"; stored as-is it would collide on the unique index
  @Transform(({ value }) => normalizePhone(cleanText(value)) || undefined)
  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone?: string;

  @StrongPassword()
  password: string;

  @CleanText({ min: 1, max: 50, oneLine: true, message: 'Enter a name of up to 50 characters.' })
  name: string;
}
