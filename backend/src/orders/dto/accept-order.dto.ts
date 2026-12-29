import { IsNumber, IsOptional, IsString } from 'class-validator';

/** What the helper saw when they said yes. */
export class AcceptOrderDto {
  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  description?: string;

  @IsOptional()
  @IsNumber()
  rewardAmount?: number;
}
