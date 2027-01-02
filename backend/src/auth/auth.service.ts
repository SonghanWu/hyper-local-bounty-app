import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { User } from '../users/user.entity';
import { UsersService } from '../users/users.service';
import { loginName, normalizePhone, phoneForms, RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'crypto';
import { ModerationService } from '../moderation/moderation.service';
import { RateLimitService } from '../redis/rate-limit.service';
import { EmailVerificationService } from './email-verification.service';
import { demoGroupOf } from '../orders/review-demo';
import { atMost } from '../common/at-most';

const NOBODYS_PASSWORD = bcrypt.hashSync(randomUUID(), 10);

/** How long a repeated sign-up counts as the same one */
const SAME_SIGN_UP_MS = 15 * 60 * 1000;

/** Two sign-ups at once both pass the checks; the index decides. */
const takenMeanwhile = (error: any): never => {
  if (error?.code === '23505') throw new ConflictException('Email or phone already registered');
  throw error;
};

@Injectable()
export class AuthService {
  constructor(
    private usersService: UsersService,
    private jwtService: JwtService,
    private emailVerification: EmailVerificationService,
    private moderationService: ModerationService,
    private rateLimit: RateLimitService,
  ) {}

  async register(registerDto: RegisterDto, ip = '') {
    const { email, phone, password, name } = registerDto;

    this.moderationService.assertCleanName(name);

    if (!email) {
      throw new BadRequestException('Email is required');
    }

    // Check if user already exists
    if (email) {
      if (await this.usersService.isEmailTaken(email)) {
        const earlier = await this.sameSignUp(email, password, ip);
        if (earlier) {
          this.assertNotSuspended(earlier);
          // With what they corrected on the form meanwhile
          await this.assertPhoneIsFree(phone, earlier.id);
          const corrected = { name, phone: phone || null };
          await this.usersService.update(earlier.id, corrected).catch(takenMeanwhile);
          Object.assign(earlier, corrected);
          return {
            user: this.publicUser(earlier),
            token: this.jwtService.sign(earlier.tokenPayload()),
            // Cleared when the mail failed
            ...(earlier.emailVerificationSentAt ? {} : { codeSent: false }),
          };
        }
        throw new ConflictException('Email already registered. Log in instead, or reset your password if you forgot it.');
      }
    }

    await this.assertPhoneIsFree(phone);

    // Hash password
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create user
    const user = await this.usersService
      .create({ email, phone, password: hashedPassword, name })
      .catch(takenMeanwhile);

    // Send the verification code. The app gives up after 15 seconds, so slow mail goes on without it.
    let devCode: string | undefined;
    let failed: boolean | undefined;
    await atMost(
      3000,
      this.emailVerification.onRegistered(user).then((sent) => {
        ({ devCode, failed } = sent);
      }),
    );

    // Generate JWT token
    const token = this.jwtService.sign(user.tokenPayload());

    return {
      user: this.publicUser(user),
      token,
      ...(devCode ? { devVerificationCode: devCode } : {}),
      ...(failed ? { codeSent: false } : {}),
    };
  }

  private async assertPhoneIsFree(phone?: string, except?: string): Promise<void> {
    const owners = phone ? await this.usersService.findAllByPhone(phoneForms(phone)) : [];
    if (owners.some(({ id }) => id !== except)) {
      throw new ConflictException('Phone number already registered. Log in with it instead, or leave it out here.');
    }
  }

  /** The account they made a moment ago, when the answer to that never reached their phone. */
  private async sameSignUp(email: string, password: string, ip: string): Promise<User | null> {
    const [account] = await this.usersService.findAllByEmail(email);
    if (!account || account.emailVerified || Date.now() - account.createdAt.getTime() > SAME_SIGN_UP_MS) return null;
    // Counted like a login
    return this.rateLimit.login(email, ip, async () =>
      (await bcrypt.compare(password, account.password)) ? account : null,
    );
  }

  async login(loginDto: LoginDto, ip: string) {
    // Before the password is read, so that a change of it meanwhile ends this login too
    const askedAt = Date.now();
    const { identifier, password } = loginDto;
    const account = loginName(identifier);
    const user = await this.rateLimit.login(account, ip, () => this.findByPassword(identifier, password));
    if (!user) throw new UnauthorizedException('Wrong email, phone number or password.');
    this.assertNotSuspended(user);

    // Generate JWT token
    const token = this.jwtService.sign(user.tokenPayload(askedAt));

    return {
      user: this.publicUser(user),
      token,
    };
  }

  private assertNotSuspended(user: User): void {
    if (user.suspendedAt) throw new ForbiddenException('This account is suspended. Questions: team@pin-gig.com.');
  }

  private async findByPassword(identifier: string, password: string): Promise<User | null> {
    // Older accounts kept the capitals of their address, and may have a twin
    // without them: the password tells which one is meant
    const accounts = identifier.includes('@')
      ? await this.usersService.findAllByEmail(identifier.trim())
      : await this.usersService.findAllByPhone([identifier.trim(), normalizePhone(identifier) as string, ...phoneForms(identifier)]);
    for (const account of accounts) {
      if (account && (await bcrypt.compare(password, account.password))) return account;
    }
    // As much work as for an account, so the time it takes doesn't tell which there are
    if (!accounts.length) await bcrypt.compare(password, NOBODYS_PASSWORD);
    return null;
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
      demo: demoGroupOf(user.email) !== null,
    };
  }

  async validateUser(userId: string) {
    return this.usersService.findById(userId);
  }
}
