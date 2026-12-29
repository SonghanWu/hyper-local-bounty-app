import { Transform } from 'class-transformer';
import { IsEmail, Matches } from 'class-validator';
import { StrongPassword } from './register.dto';

export class ForgotPasswordDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  @IsEmail({}, { message: 'Check your email address, for example name@example.com.' })
  email: string;
}

export class ResetPasswordDto extends ForgotPasswordDto {
  @Matches(/^\d{8}$/, { message: 'The code is 8 digits' })
  code: string;

  @StrongPassword()
  newPassword: string;
}
