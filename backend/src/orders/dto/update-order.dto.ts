import { IsBoolean, IsNumber, IsOptional, Max, Min, ValidateIf } from 'class-validator';
import { CleanText } from '../../common/clean-text.decorator';
import { DESCRIPTION_MAX, REWARD_MAX_USD, TITLE_MAX } from './create-order.dto';

export class UpdateOrderDto {
  // Not @IsOptional(): that also lets null through, and the column is NOT NULL.
  @ValidateIf((_, value) => value !== undefined)
  @CleanText({ min: 1, max: TITLE_MAX, oneLine: true })
  title?: string;

  @IsOptional()
  @CleanText({ max: DESCRIPTION_MAX })
  description?: string;

  @ValidateIf((_, value) => value !== undefined)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(REWARD_MAX_USD, { message: `The most you can offer is $${REWARD_MAX_USD.toLocaleString('en-US')}.` })
  rewardAmount?: number;

  /** Whether the person was told that saving opens a cancelled gig again. */
  @IsOptional()
  @IsBoolean()
  reopens?: boolean;
}
