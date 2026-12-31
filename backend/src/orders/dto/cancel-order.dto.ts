import { IsIn, IsOptional } from 'class-validator';

/** What the person was told that cancelling would do, when they said yes. */
export const CANCEL_OUTCOMES = ['CANCELLED', 'ASKED', 'REOPENED'] as const;
export type CancelOutcome = (typeof CANCEL_OUTCOMES)[number];

export class CancelOrderDto {
  @IsOptional()
  @IsIn(CANCEL_OUTCOMES)
  outcome?: CancelOutcome;
}
