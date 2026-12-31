import { IsOptional, IsUUID } from 'class-validator';
import { CreateOrderDto, DESCRIPTION_MAX } from '../../orders/dto/create-order.dto';
import { CleanText } from '../../common/clean-text.decorator';
import { AGENT_NOTE } from '../agent-policy';

export const AGENT_DESCRIPTION_MAX = DESCRIPTION_MAX - AGENT_NOTE.length;
export const AGENT_MESSAGE_MAX = 1000;

/** Unlike in the app, the description is required: the helper has nobody else to ask what is meant. */
export class CreateAgentGigDto extends CreateOrderDto {
  @CleanText({ min: 20, max: AGENT_DESCRIPTION_MAX })
  description: string;
}

export class AgentMessageDto {
  @CleanText({ min: 1, max: AGENT_MESSAGE_MAX })
  message: string;

  /** Sent again with the same id, it is written once. */
  @IsOptional()
  @IsUUID()
  id?: string;
}
