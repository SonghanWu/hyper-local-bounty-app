import { Controller, Post, Body, Get, UseGuards, Req, HttpCode } from '@nestjs/common';
import { EmailVerificationService } from './email-verification.service';
import { AuthService } from './auth.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { JwtAuthGuard } from './guards/jwt-auth.guard';

/** The load balancer appends the real client address as the last entry. */
function clientIp(req): string {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').pop().trim();
  return forwarded || req.ip;
}

@Controller('auth')
export class AuthController {
  constructor(
    private authService: AuthService,
    private emailVerification: EmailVerificationService,
  ) {}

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
  async register(@Body() registerDto: RegisterDto) {
    return this.authService.register(registerDto);
  }

  @Post('login')
  async login(@Req() req, @Body() loginDto: LoginDto) {
    return this.authService.login(loginDto, clientIp(req));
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
