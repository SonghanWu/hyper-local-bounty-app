import {
  CanActivate,
  createParamDecorator,
  ExecutionContext,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { RateLimitService } from '../redis/rate-limit.service';
import { AgentsService } from './agents.service';

/** Off unless AGENT_API=on, and then it looks as if it didn't exist. */
@Injectable()
export class AgentApiOnGuard implements CanActivate {
  canActivate(): boolean {
    if (process.env.AGENT_API !== 'on') throw new NotFoundException();
    return true;
  }
}

/** Authorization: Bearer pingig_agent_... */
@Injectable()
export class AgentKeyGuard implements CanActivate {
  constructor(
    private readonly agents: AgentsService,
    private readonly rateLimit: RateLimitService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const key = /^Bearer (\S+)$/i.exec(request.headers.authorization ?? '')?.[1];
    request.agent = await this.agents.findByKey(key);
    if (!request.agent) throw new UnauthorizedException('Unknown or revoked agent key');
    await this.rateLimit.countRequest('agent', request.agent.id, 600);
    return true;
  }
}

export const CurrentAgent = createParamDecorator((_: unknown, context: ExecutionContext) => context.switchToHttp().getRequest().agent);
