import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RateLimitService } from '../redis/rate-limit.service';
import { SafetyService } from './safety.service';
import { CreateReportDto } from './dto/create-report.dto';

@Controller()
@UseGuards(JwtAuthGuard)
export class SafetyController {
  constructor(
    private readonly safetyService: SafetyService,
    private readonly rateLimit: RateLimitService,
  ) {}

  /** POST /reports — report a user, an order or a chat message */
  @Post('reports')
  async report(@Request() req, @Body() dto: CreateReportDto) {
    await this.rateLimit.countRequest('report', req.user.id, 30, {
      refusal: 'You have sent many reports in a short time. Try again in 15 minutes, or write to team@pin-gig.com.',
    });
    const report = await this.safetyService.createReport(req.user.id, dto);
    return {
      success: true,
      message: 'Thanks. Our team will review this report within 24 hours.',
      reportId: report.id,
    };
  }

  /** GET /users/me/blocks — users I have blocked */
  @Get('users/me/blocks')
  async listBlocks(@Request() req) {
    return { success: true, blocks: await this.safetyService.listBlocked(req.user.id) };
  }

  /** POST /users/:id/block */
  @Post('users/:id/block')
  @HttpCode(200)
  async block(@Request() req, @Param('id', ParseUUIDPipe) id: string) {
    await this.safetyService.blockUser(req.user.id, id);
    return { success: true, message: 'User blocked' };
  }

  /** DELETE /users/:id/block */
  @Delete('users/:id/block')
  async unblock(@Request() req, @Param('id', ParseUUIDPipe) id: string) {
    await this.safetyService.unblockUser(req.user.id, id);
    return { success: true, message: 'User unblocked' };
  }
}
