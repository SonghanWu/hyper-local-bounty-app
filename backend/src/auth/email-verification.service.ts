import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createHash, randomInt, timingSafeEqual } from 'crypto';
import { User } from '../users/user.entity';
import { MailService } from '../mail/mail.service';
import { RateLimitService } from '../redis/rate-limit.service';

const CODE_TTL_MS = 15 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
const MAX_ATTEMPTS = 5;
/** Codes one address is mailed in a day: anyone can sign up with somebody else's */
const MAX_MAILS_A_DAY = 10;

/**
 * 6-digit email verification codes. Only a hash of the code is stored; a code
 * expires after 15 minutes and is invalidated after 5 wrong attempts.
 */
@Injectable()
export class EmailVerificationService {
  private readonly logger = new Logger(EmailVerificationService.name);
  private readonly autoVerifyDomain?: string;
  private readonly exposeCodes: boolean;

  constructor(
    @InjectRepository(User) private usersRepository: Repository<User>,
    private mailService: MailService,
    private rateLimit: RateLimitService,
    config: ConfigService,
  ) {
    const isProd = config.get<string>('NODE_ENV') === 'production';
    // Test-only conveniences. Both are ignored in production.
    this.autoVerifyDomain = isProd ? undefined : config.get<string>('TEST_AUTO_VERIFY_DOMAIN');
    this.exposeCodes = !isProd && mailService.isLogDriver;
  }

  private hash(userId: string, code: string): string {
    return createHash('sha256').update(`${userId}:${code}`).digest('hex');
  }

  /** Called right after registration. Never throws: a mail failure must not block sign-up. */
  async onRegistered(user: User): Promise<{ devCode?: string; failed?: boolean }> {
    if (
      this.autoVerifyDomain &&
      user.email?.toLowerCase().endsWith(`@${this.autoVerifyDomain.toLowerCase()}`)
    ) {
      await this.usersRepository.update(user.id, { emailVerified: true });
      user.emailVerified = true;
      return {};
    }
    try {
      return await this.sendCode(user, { ignoreCooldown: true });
    } catch (error) {
      this.logger.error(`Failed to send verification email to user ${user.id}: ${error.message}`);
      return { failed: true };
    }
  }

  async sendCode(user: User, opts: { ignoreCooldown?: boolean } = {}): Promise<{ devCode?: string }> {
    if (user.emailVerified) {
      throw new BadRequestException('Email is already verified');
    }
    if (!user.email) {
      throw new BadRequestException('No email address on this account');
    }
    // Before the new code replaces the one they were mailed last
    const address = user.email.toLowerCase();
    if (!(await this.rateLimit.withinDay('verification-mail', address, MAX_MAILS_A_DAY))) {
      throw new HttpException(
        'We already sent many codes to this address today. The newest one works for 15 minutes. After that, try again tomorrow.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    let sent = false;
    try {
      const code = await this.mailCode(user, opts);
      sent = true;
      return this.exposeCodes ? { devCode: code } : {};
    } finally {
      if (!sent) await this.rateLimit.giveBack('verification-mail', address);
    }
  }

  private async mailCode(user: User, opts: { ignoreCooldown?: boolean }): Promise<string> {
    const now = Date.now();
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const codeHash = this.hash(user.id, code);
    // The cooldown check and the write are one statement, so parallel
    // requests can't send several emails.
    const claim = this.usersRepository
      .createQueryBuilder()
      .update(User)
      .set({
        emailVerificationCodeHash: codeHash,
        emailVerificationExpiresAt: new Date(now + CODE_TTL_MS),
        emailVerificationAttempts: 0,
        emailVerificationSentAt: new Date(now),
      })
      .where('id = :id', { id: user.id });
    if (!opts.ignoreCooldown) {
      claim.andWhere(
        '("emailVerificationSentAt" IS NULL OR "emailVerificationSentAt" <= :cutoff)',
        { cutoff: new Date(now - RESEND_COOLDOWN_MS) },
      );
    }
    if (!(await claim.execute()).affected) {
      throw new HttpException(
        'Please wait a minute before requesting another code',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    try {
      await this.mailService.send(
        user.email,
        `${code} is your PinGig verification code`,
        `Hi,\n\nYour PinGig verification code is ${code}.\n` +
          `It expires in 15 minutes.\n\nIf you didn't sign up for PinGig, you can ignore this email.`,
      );
    } catch (error) {
      // The code mailed before is still the newest one they have. With none, there is nothing to wait for.
      await this.usersRepository.update(
        { id: user.id, emailVerificationCodeHash: codeHash },
        {
          emailVerificationCodeHash: user.emailVerificationCodeHash ?? null,
          emailVerificationExpiresAt: user.emailVerificationExpiresAt ?? null,
          emailVerificationAttempts: user.emailVerificationAttempts ?? 0,
          emailVerificationSentAt: user.emailVerificationSentAt ?? null,
        },
      );
      throw error;
    }

    return code;
  }

  async verify(userId: string, code: string): Promise<void> {
    const user = await this.usersRepository.findOne({ where: { id: userId } });
    if (!user) throw new BadRequestException('User not found');
    if (user.emailVerified) return;

    if (!user.emailVerificationCodeHash || !user.emailVerificationExpiresAt) {
      throw new BadRequestException('No verification code was sent. Request a new one.');
    }
    if (new Date(user.emailVerificationExpiresAt).getTime() < Date.now()) {
      throw new BadRequestException('This code has expired. Request a new one.');
    }
    // Count the attempt before checking the code, in one statement: otherwise
    // parallel guesses all read the old count and slip past the limit.
    const attempt = await this.usersRepository
      .createQueryBuilder()
      .update(User)
      .set({ emailVerificationAttempts: () => '"emailVerificationAttempts" + 1' })
      .where('id = :id AND "emailVerificationCodeHash" = :hash', {
        id: user.id,
        hash: user.emailVerificationCodeHash,
      })
      .andWhere('"emailVerificationAttempts" < :max', { max: MAX_ATTEMPTS })
      .execute();
    if (!attempt.affected) {
      throw new BadRequestException('Too many wrong attempts. Request a new code.');
    }

    const expected = Buffer.from(user.emailVerificationCodeHash, 'hex');
    const actual = Buffer.from(this.hash(user.id, String(code ?? '').trim()), 'hex');
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
      throw new BadRequestException('That code is wrong. Check that it is from the newest email.');
    }

    await this.usersRepository.update(user.id, {
      emailVerified: true,
      emailVerificationCodeHash: null,
      emailVerificationExpiresAt: null,
      emailVerificationAttempts: 0,
    });
  }
}
