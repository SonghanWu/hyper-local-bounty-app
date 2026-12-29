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
    Matches(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)/, {
      message: 'Password must contain at least one uppercase letter, one lowercase letter, and one number',
    }),
  );
}

/** "+1 (212) 555-0100" and "+12125550100" are one number. */
export const normalizePhone = (value: unknown) =>
  typeof value === 'string' ? value.normalize('NFKC').replace(/[^\d+]/g, '') : value;

export class RegisterDto {
  // Email is required: it's how accounts are verified (no SMS costs).
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsEmail()
  email: string;

  // '' means "not given"; stored as-is it would collide on the unique index
  @Transform(({ value }) => normalizePhone(cleanText(value)) || undefined)
  @IsOptional()
  @IsString()
  @MaxLength(32)
  phone?: string;

  @StrongPassword()
  password: string;

  @CleanText({ min: 2, max: 50 })
  name: string;
}
