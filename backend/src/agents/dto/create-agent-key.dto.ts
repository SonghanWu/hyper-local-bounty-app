import { IsNumber, IsOptional, Max, Min } from 'class-validator';
import { CleanText } from '../../common/clean-text.decorator';

export class CreateAgentKeyDto {
  @CleanText({ min: 1, max: 50, oneLine: true })
  name: string;

  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(10)
  @Max(200)
  maxRewardUsd?: number;
}
