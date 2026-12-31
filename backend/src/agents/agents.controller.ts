import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { EmailVerifiedGuard } from '../auth/guards/email-verified.guard';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { User } from '../users/user.entity';
import { AgentKey } from './agent-key.entity';
import { AgentApiOnGuard, AgentKeyGuard, CurrentAgent } from './agent.guards';
import { AgentsService } from './agents.service';
import { AgentMessageDto, CreateAgentGigDto } from './dto/agent-gig.dto';
import { CreateAgentKeyDto } from './dto/create-agent-key.dto';

/** For the owner, with their own login. */
@Controller('agent-keys')
@UseGuards(AgentApiOnGuard, JwtAuthGuard)
export class AgentKeysController {
  constructor(private readonly agents: AgentsService) {}

  @Post()
  @UseGuards(EmailVerifiedGuard)
  async create(@CurrentUser() user: User, @Body() dto: CreateAgentKeyDto) {
    return { success: true, ...(await this.agents.createKey(user, dto)) };
  }

  @Get()
  async list(@CurrentUser() user: User) {
    return { success: true, agents: await this.agents.listKeys(user.id) };
  }

  @Delete(':id')
  async revoke(@CurrentUser() user: User, @Param('id', ParseUUIDPipe) id: string) {
    await this.agents.revokeKey(user.id, id);
    return { success: true };
  }
}

/** For the agent, with its key. The same as the MCP tools (mcp.controller.ts). */
@Controller('agent/gigs')
@UseGuards(AgentApiOnGuard, AgentKeyGuard)
export class AgentGigsController {
  constructor(private readonly agents: AgentsService) {}

  @Post()
  async draft(@CurrentAgent() agent: AgentKey, @Body() dto: CreateAgentGigDto) {
    return { success: true, gig: await this.agents.draftGig(agent, dto) };
  }

  @Get()
  async list(@CurrentAgent() agent: AgentKey) {
    return { success: true, gigs: await this.agents.listGigs(agent) };
  }

  @Get(':id')
  async get(@CurrentAgent() agent: AgentKey, @Param('id', ParseUUIDPipe) id: string) {
    return { success: true, gig: await this.agents.getGig(agent, id) };
  }

  @Post(':id/messages')
  @HttpCode(200)
  async message(
    @CurrentAgent() agent: AgentKey,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() { message, id: messageId }: AgentMessageDto,
  ) {
    return { success: true, gig: await this.agents.sendMessage(agent, id, message, messageId) };
  }

  @Delete(':id')
  async withdraw(@CurrentAgent() agent: AgentKey, @Param('id', ParseUUIDPipe) id: string) {
    return { success: true, gig: await this.agents.withdrawGig(agent, id) };
  }
}
