import {
  Controller,
  Get,
  Patch,
  Delete,
  Post,
  Body,
  UseGuards,
  Request,
  Query,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { UsersService } from './users.service';
import { User } from './user.entity';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { ModerationService } from '../moderation/moderation.service';
import { RateLimitService } from '../redis/rate-limit.service';
import { MailService } from '../mail/mail.service';
import { JwtService } from '@nestjs/jwt';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import * as bcrypt from 'bcrypt';
import { Expo } from 'expo-server-sdk';
import { demoGroupOf, isTesterDemoEmail } from '../orders/review-demo';

/** Several people share one demo account, so none of them may lock the others out. */
const SHARED_PASSWORD = 'This is a shared test account, so its password can’t be changed.';
const SHARED_ACCOUNT = 'This is a shared test account, so it can’t be deleted.';

@Controller('users')
@UseGuards(JwtAuthGuard)
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly moderationService: ModerationService,
    private readonly rateLimit: RateLimitService,
    private readonly jwtService: JwtService,
    private readonly mailService: MailService,
  ) {}

  /**
   * Get current user profile
   * GET /users/me
   */
  @Get('me')
  async getCurrentUser(@Request() req) {
    const user = await this.usersService.findById(req.user.id);
    return {
      success: true,
      user: user.toOwnProfile(),
    };
  }

  /**
   * Stamps for finished gigs. Only ever the caller's own.
   * GET /users/me/stamps
   */
  @Get('me/stamps')
  async getStamps(@Request() req) {
    return { success: true, stamps: await this.usersService.getStamps(req.user.id) };
  }

  /**
   * Update current user profile
   * PATCH /users/me
   */
  @Patch('me')
  async updateCurrentUser(@Request() req, @Body() dto: UpdateProfileDto) {
    const userId = req.user.id;
    // Only the changed columns are written, so this can't undo a concurrent
    // email verification or payout setup.
    const changes: Partial<User> = {};

    if (dto.name !== undefined) {
      this.moderationService.assertCleanName(dto.name);
      changes.name = dto.name;
    }
    if (dto.notificationRadius !== undefined) {
      changes.notificationRadius = dto.notificationRadius;
    }
    if (dto.newPassword !== undefined) {
      if (demoGroupOf(req.user.email)) throw new ForbiddenException(SHARED_PASSWORD);
      await this.rateLimit.countRequest('change-password', userId, 10);
      if (
        !dto.currentPassword ||
        !(await bcrypt.compare(dto.currentPassword, req.user.password))
      ) {
        throw new BadRequestException('Current password is incorrect');
      }
      changes.password = await bcrypt.hash(dto.newPassword, 10);
      // Logs out every other phone; this one goes on with the new token below
      changes.sessionsValidFrom = User.nextSession(req.user.sessionsValidFrom);
      changes.expoPushToken = null;
      changes.passwordResetCodeHash = null;
      changes.passwordResetSentAt = null;
    }

    // Against what was read above
    const user = await this.usersService.update(userId, changes, changes.password ? { password: req.user.password } : {});
    if (!user) throw new BadRequestException('Current password is incorrect');
    if (changes.password) {
      this.usersService.sessionsEnded.next(userId);
      this.mailService.passwordChanged(user);
    }

    return {
      success: true,
      message: 'Profile updated successfully',
      user: user.toOwnProfile(),
      ...(changes.password ? { token: this.jwtService.sign(user.tokenPayload()) } : {}),
    };
  }

  /**
   * Delete the current user's account
   * DELETE /users/me
   */
  @Delete('me')
  async deleteCurrentUser(@Request() req, @Query('unverifiedOnly') unverifiedOnly?: string) {
    if (isTesterDemoEmail(req.user.email)) throw new ForbiddenException(SHARED_ACCOUNT);
    await this.usersService.deleteAccount(req.user.id, unverifiedOnly === 'true');
    return { success: true, message: 'Your account has been deleted' };
  }

  /**
   * Save Expo push token for notifications
   * POST /users/push-token
   */
  @Post('push-token')
  async savePushToken(
    @Request() req,
    @Body() body: { expoPushToken: string },
  ) {
    const userId = req.user.id;
    const { expoPushToken } = body;

    // Validate token format
    // Real ones have about 40 characters; the index on them takes 2700 bytes
    if (!expoPushToken || !Expo.isExpoPushToken(expoPushToken) || expoPushToken.length > 200) {
      throw new BadRequestException('Invalid Expo push token format');
    }

    await this.usersService.savePushToken(userId, expoPushToken, req.user);

    console.log(`Push token saved for user ${userId}`);

    return {
      success: true,
      message: 'Push token saved successfully',
    };
  }

  /**
   * Notifications were turned off in the phone's settings. Nobody else tells us: pushes to it
   * seem to arrive. Not for another phone that has this account's notifications by now.
   * DELETE /users/push-token
   */
  @Delete('push-token')
  async dropPushToken(@Request() req, @Body('expoPushToken') expoPushToken: unknown) {
    if (!Expo.isExpoPushToken(expoPushToken)) throw new BadRequestException('Invalid Expo push token format');
    await this.usersService.dropPushToken(req.user.id, expoPushToken as string);
    return { success: true };
  }
}
