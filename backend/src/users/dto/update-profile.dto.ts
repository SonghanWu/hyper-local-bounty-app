import { IsIn, IsString, ValidateIf } from 'class-validator';
import { CleanText } from '../../common/clean-text.decorator';
import { StrongPassword } from '../../auth/dto/register.dto';

const provided = (_: unknown, value: unknown) => value !== undefined;

export class UpdateProfileDto {
  @ValidateIf(provided)
  @CleanText({ min: 1, max: 50, oneLine: true, message: 'Enter a name of up to 50 characters.' })
  name?: string;

  @ValidateIf(provided)
  @IsString()
  currentPassword?: string;

  @ValidateIf(provided)
  @StrongPassword()
  newPassword?: string;

  @ValidateIf(provided)
  @IsIn([500, 1000, 2000, 5000], {
    message: 'Invalid notification radius. Must be one of: 500, 1000, 2000, 5000',
  })
  notificationRadius?: number;
}
