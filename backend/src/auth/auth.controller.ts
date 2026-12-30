import { BadRequestException, Controller, Post, Body, Get, UseGuards, Req, HttpCode } from '@nestjs/common';
import { Expo } from 'expo-server-sdk';
import { UsersService } from '../users/users.service';
import { EmailVerificationService } from './email-verification.service';
import { PasswordResetService } from './password-reset.service';
import { RateLimitService } from '../redis/rate-limit.service';
import { clientIp } from '../common/client-ip';
import { ForgotPasswordDto, ResetPasswordDto } from './dto/password-reset.dto';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { JwtAuthGuard } from './guards/jwt-auth.guard';

@Controller('auth')
export class AuthController {
  constructor(
    private authService: AuthService,
    private emailVerification: EmailVerificationService,
    private passwordReset: PasswordResetService,
    private rateLimit: RateLimitService,
    private usersService: UsersService,
  ) {}

  /** POST /auth/forgot-password { email } — same answer whether or not the account exists */
  @Post('forgot-password')
  @HttpCode(200)
  async forgotPassword(@Req() req, @Body() dto: ForgotPasswordDto) {
    // Counted per client address, so nobody can mail-bomb a list of people
    await this.rateLimit.countRequest('password-reset', clientIp(req), 10, { always: true });
    const { devCode } = await this.passwordReset.sendCode(dto.email);
    return {
      success: true,
      message: 'If this email has an account, we sent a code to it.',
      ...(devCode ? { devResetCode: devCode } : {}),
    };
  }

  /** POST /auth/reset-password { email, code, newPassword } */
  @Post('reset-password')
  @HttpCode(200)
  async resetPassword(@Req() req, @Body() dto: ResetPasswordDto) {
    await this.passwordReset.reset(dto.email, dto.code, dto.newPassword, clientIp(req));
    return { success: true, message: 'Password changed. Log in with your new password.' };
  }

  /** POST /auth/verify-email { code } */
  @Post('verify-email')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  async verifyEmail(@Req() req, @Body() body: { code: string }) {
    await this.emailVerification.verify(req.user.id, body?.code);
    return { success: true, emailVerified: true };
  }

  /** POST /auth/resend-verification */
  @Post('resend-verification')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  async resendVerification(@Req() req) {
    const { devCode } = await this.emailVerification.sendCode(req.user);
    return {
      success: true,
      message: 'Verification code sent',
      ...(devCode ? { devVerificationCode: devCode } : {}),
    };
  }

  @Post('register')
  async register(@Req() req, @Body() registerDto: RegisterDto) {
    await this.rateLimit.countRequest('register', clientIp(req), 30);
    return this.authService.register(registerDto);
  }

  @Post('login')
  async login(@Req() req, @Body() loginDto: LoginDto) {
    return this.authService.login(loginDto, clientIp(req));
  }

  /**
   * POST /auth/forget-phone { expoPushToken }: stop notifications to a phone
   * that was logged out without a connection, so it has no login any more.
   */
  @Post('forget-phone')
  @HttpCode(200)
  async forgetPhone(@Req() req, @Body() body: { expoPushToken?: string }) {
    await this.rateLimit.countRequest('forget-phone', clientIp(req), 60);
    if (!Expo.isExpoPushToken(body?.expoPushToken)) {
      throw new BadRequestException('Invalid Expo push token format');
    }
    await this.usersService.forgetPushToken(body.expoPushToken);
    return { success: true };
  }

  @Get('me')
  @UseGuards(JwtAuthGuard)
  async getProfile(@Req() req) {
    return {
      id: req.user.id,
      email: req.user.email,
      phone: req.user.phone,
      name: req.user.name,
      avatar: req.user.avatar,
      rating: req.user.rating,
      emailVerified: !!req.user.emailVerified,
    };
  }
}
