import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { User } from '../users/user.entity';
import { UsersService } from '../users/users.service';
import { normalizePhone, RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import * as bcrypt from 'bcrypt';
import { ModerationService } from '../moderation/moderation.service';
import { RateLimitService } from '../redis/rate-limit.service';
import { EmailVerificationService } from './email-verification.service';

@Injectable()
export class AuthService {
  constructor(
    private usersService: UsersService,
    private jwtService: JwtService,
    private emailVerification: EmailVerificationService,
    private moderationService: ModerationService,
    private rateLimit: RateLimitService,
  ) {}

  async register(registerDto: RegisterDto) {
    const { email, phone, password, name } = registerDto;

    this.moderationService.assertClean(name);

    if (!email) {
      throw new BadRequestException('Email is required');
    }

    // Check if user already exists
    if (email) {
      if (await this.usersService.isEmailTaken(email)) {
        throw new ConflictException('Email already registered');
      }
    }

    if (phone) {
      const existingUser = await this.usersService.findByPhone(phone);
      if (existingUser) {
        throw new ConflictException('Phone already registered');
      }
    }

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create user
    const user = await this.usersService
      .create({ email, phone, password: hashedPassword, name })
      .catch((error) => {
        // Two sign-ups at once both pass the checks above; the index decides
        if (error?.code === '23505') {
          throw new ConflictException('Email or phone already registered');
        }
        throw error;
      });

    // Send the verification code (never blocks sign-up)
    const { devCode } = await this.emailVerification.onRegistered(user);

    // Generate JWT token
    const token = this.jwtService.sign(user.tokenPayload());

    return {
      user: this.publicUser(user),
      token,
      ...(devCode ? { devVerificationCode: devCode } : {}),
    };
  }

  async login(loginDto: LoginDto, ip: string) {
    const { identifier, password } = loginDto;
    await this.rateLimit.assertLoginAllowed(identifier, ip);

    // Older accounts kept the capitals of their address, and may have a twin
    // without them: the password tells which one is meant
    const accounts = identifier.includes('@')
      ? await this.usersService.findAllByEmail(identifier.trim())
      : [
          await this.usersService.findByPhone(identifier.trim()),
          await this.usersService.findByPhone(normalizePhone(identifier) as string),
        ];
    let user: User | null = null;
    for (const account of accounts) {
      if (!user && account && (await bcrypt.compare(password, account.password))) user = account;
    }
    if (!user) {
      await this.rateLimit.recordLoginFailure(identifier, ip);
      throw new UnauthorizedException('Invalid credentials');
    }

    // Generate JWT token
    const token = this.jwtService.sign(user.tokenPayload());

    return {
      user: this.publicUser(user),
      token,
    };
  }

  publicUser(user: any) {
    return {
      id: user.id,
      email: user.email,
      phone: user.phone,
      name: user.name,
      avatar: user.avatar,
      rating: user.rating,
      emailVerified: !!user.emailVerified,
    };
  }

  async validateUser(userId: string) {
    return this.usersService.findById(userId);
  }
}
