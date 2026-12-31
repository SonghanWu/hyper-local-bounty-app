import { IsOptional, IsString } from 'class-validator';

/** Whose work the requester was asked about when they said yes. */
export class CompleteOrderDto {
  @IsOptional()
  @IsString()
  helperId?: string;
}
