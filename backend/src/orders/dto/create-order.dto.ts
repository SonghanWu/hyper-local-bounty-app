import { IsNumber, IsOptional, IsUUID, Min, Max, ValidateIf } from 'class-validator';
import { CleanText } from '../../common/clean-text.decorator';

export const TITLE_MAX = 100;
export const DESCRIPTION_MAX = 1000;
export const REWARD_MAX_USD = 10000;

export class CreateOrderDto {
  // Picked by the app, so trying again doesn't post a second gig
  @ValidateIf((_, value) => value !== undefined)
  @IsUUID()
  id?: string;

  @CleanText({ min: 1, max: TITLE_MAX, oneLine: true })
  title: string;

  @IsOptional()
  @CleanText({ max: DESCRIPTION_MAX })
  description?: string;

  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0.01)
  @Max(REWARD_MAX_USD, { message: `The most you can offer is $${REWARD_MAX_USD.toLocaleString('en-US')}.` })
  rewardAmount: number;

  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude: number;
}
