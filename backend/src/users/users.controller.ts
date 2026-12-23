import {
  Controller,
  Get,
  Patch,
  Delete,
  Post,
  Body,
  UseGuards,
  Request,
  BadRequestException,
} from '@nestjs/common';
import { UsersService } from './users.service';
import { User } from './user.entity';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { ModerationService } from '../moderation/moderation.service';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import * as bcrypt from 'bcrypt';
import { Expo } from 'expo-server-sdk';

@Controller('users')
@UseGuards(JwtAuthGuard)
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly moderationService: ModerationService,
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
      this.moderationService.assertClean(dto.name);
      changes.name = dto.name;
    }
    if (dto.notificationRadius !== undefined) {
      changes.notificationRadius = dto.notificationRadius;
    }
    if (dto.newPassword !== undefined) {
      if (
        !dto.currentPassword ||
        !(await bcrypt.compare(dto.currentPassword, req.user.password))
      ) {
        throw new BadRequestException('Current password is incorrect');
      }
      changes.password = await bcrypt.hash(dto.newPassword, 10);
    }

    const user = await this.usersService.update(userId, changes);

    return {
      success: true,
      message: 'Profile updated successfully',
      user: user.toOwnProfile(),
    };
  }

  /**
   * Delete the current user's account
   * DELETE /users/me
   */
  @Delete('me')
  async deleteCurrentUser(@Request() req) {
    await this.usersService.deleteAccount(req.user.id);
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
    if (!expoPushToken || !Expo.isExpoPushToken(expoPushToken)) {
      throw new BadRequestException('Invalid Expo push token format');
    }

    await this.usersService.savePushToken(userId, expoPushToken);

    console.log(`Push token saved for user ${userId}`);

    return {
      success: true,
      message: 'Push token saved successfully',
    };
  }
}
