import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { createHash, randomInt, timingSafeEqual } from 'crypto';
import * as bcrypt from 'bcrypt';
import { User } from '../users/user.entity';
import { UsersService } from '../users/users.service';
import { RateLimitService } from '../redis/rate-limit.service';
import { loginName } from './dto/register.dto';
import { MailService } from '../mail/mail.service';
import { demoGroupOf } from '../orders/review-demo';

const CODE_TTL_MS = 15 * 60 * 1000;
const RESEND_COOLDOWN_MS = 60 * 1000;
/** Guesses at one code: from one client address, and from all of them together */
const MAX_ATTEMPTS_PER_PLACE = 5;
const MAX_ATTEMPTS = 20;
/** Codes one address is mailed in a day at the pace above; after that one an hour */
const MAX_MAILS_A_DAY = 10;
const SLOW_COOLDOWN_MS = 60 * 60 * 1000;
const WRONG_CODE =
  'This code is wrong or has expired. Check that it is from the newest email. If it still fails, request a new one.';

/**
 * Forgotten passwords: an emailed 8-digit code. Responses never say whether
 * an address has an account. Anyone can ask for codes for any address, so the
 * code is longer than the sign-up one to make guessing hopeless.
 */
@Injectable()
export class PasswordResetService {
  private readonly logger = new Logger(PasswordResetService.name);
  private readonly exposeCodes: boolean;

  constructor(
    @InjectRepository(User) private usersRepository: Repository<User>,
    private mailService: MailService,
    private usersService: UsersService,
    private rateLimit: RateLimitService,
    config: ConfigService,
  ) {
    this.exposeCodes = config.get<string>('NODE_ENV') !== 'production' && mailService.isLogDriver;
  }

  private hash(userId: string, code: string): string {
    return createHash('sha256').update(`reset:${userId}:${code}`).digest('hex');
  }

  private findUser(email: string): Promise<User | null> {
    // Older accounts may have capitals in their address
    return this.usersRepository
      .createQueryBuilder('u')
      .where('LOWER(u.email) = :email AND u.deletedAt IS NULL', { email })
      .orderBy('u.createdAt', 'ASC')
      .getOne();
  }

  async sendCode(email: string, ip: string): Promise<{ devCode?: string }> {
    const user = await this.findUser(email);
    // A shared demo account's password stays as it is (see review-demo.ts).
    if (!user || demoGroupOf(user.email)) return {};

    const code = randomInt(0, 100_000_000).toString().padStart(8, '0');
    const codeHash = this.hash(user.id, code);
    const now = Date.now();
    const address = user.email.toLowerCase();
    const counted = await this.rateLimit.withinDay('reset-mail', address, MAX_MAILS_A_DAY);
    // Where they logged in before, the owner never has to wait longer
    const usual = counted || (await this.isUsualPlace(user, ip));
    // Cooldown check and write in one statement, so parallel requests send one email
    const claim = await this.usersRepository
      .createQueryBuilder()
      .update(User)
      .set({
        passwordResetCodeHash: codeHash,
        passwordResetSentAt: new Date(now),
        passwordResetAttempts: 0,
      })
      .where('id = :id', { id: user.id })
      .andWhere('("passwordResetSentAt" IS NULL OR "passwordResetSentAt" <= :cutoff)', {
        cutoff: new Date(now - (usual ? RESEND_COOLDOWN_MS : SLOW_COOLDOWN_MS)),
      })
      .execute();
    if (!claim.affected) {
      if (counted) await this.rateLimit.giveBack('reset-mail', address);
      return {};
    }

    // Not awaited: a slower response would reveal that the account exists
    this.mailService
      .send(
        user.email,
        'Reset your PinGig password',
        `${user.emailVerified ? `Hi ${user.name}` : 'Hi'},\n\nYour PinGig password reset code is ${code}.\n` +
          `It expires in 15 minutes.\n\nIf you didn't ask for this, you can ignore this email. Your password has not changed.`,
      )
      .catch(async (error) => {
        this.logger.error(`Failed to send password reset to user ${user.id}: ${error.message}`);
        // Mails that never left don't use the day up
        if (counted) await this.rateLimit.giveBack('reset-mail', address);
        // The code mailed before is still the newest one they have. With none, there is nothing to wait for.
        await this.usersRepository.update(
          { id: user.id, passwordResetCodeHash: codeHash },
          {
            passwordResetCodeHash: user.passwordResetCodeHash,
            passwordResetSentAt: user.passwordResetSentAt,
            passwordResetAttempts: user.passwordResetAttempts,
          },
        );
      })
      // Nobody waits for this: unheard, it would end the whole server
      .catch((error) => this.logger.error(`Could not take back the reset code of user ${user.id}: ${error.message}`));
    return this.exposeCodes ? { devCode: code } : {};
  }

  private async isUsualPlace(user: User, ip: string): Promise<boolean> {
    return (
      (await this.rateLimit.isKnown(user.email, ip)) ||
      (!!user.phone && (await this.rateLimit.isKnown(loginName(user.phone), ip)))
    );
  }

  /** Sets the new password; logins from before it stop working. */
  async reset(email: string, code: string, newPassword: string, ip: string): Promise<void> {
    const user = await this.findUser(email);
    if (
      !user?.passwordResetCodeHash ||
      demoGroupOf(user.email) ||
      Date.now() - new Date(user.passwordResetSentAt).getTime() > CODE_TTL_MS
    ) {
      throw new BadRequestException(WRONG_CODE);
    }
    // Counted before the comparison, so parallel guesses can't slip past the limits.
    // Per place first: a stranger's guesses mustn't use up what the owner has left.
    const here = `${user.passwordResetCodeHash}|${ip}`;
    if (!(await this.rateLimit.withinDay('reset-guess', here, MAX_ATTEMPTS_PER_PLACE))) {
      throw new BadRequestException(WRONG_CODE);
    }
    const attempt = await this.usersRepository
      .createQueryBuilder()
      .update(User)
      .set({ passwordResetAttempts: () => '"passwordResetAttempts" + 1' })
      .where('id = :id AND "passwordResetCodeHash" = :hash', {
        id: user.id,
        hash: user.passwordResetCodeHash,
      })
      .andWhere('"passwordResetAttempts" < :max', { max: MAX_ATTEMPTS })
      .execute();
    const expected = Buffer.from(user.passwordResetCodeHash, 'hex');
    const actual = Buffer.from(this.hash(user.id, code), 'hex');
    if (!attempt.affected || !timingSafeEqual(expected, actual)) {
      throw new BadRequestException(WRONG_CODE);
    }

    // Conditional on the hash, so a code works once
    const done = await this.usersRepository.update(
      { id: user.id, passwordResetCodeHash: user.passwordResetCodeHash },
      {
        password: await bcrypt.hash(newPassword, 10),
        passwordResetCodeHash: null,
        // The code mailed is spent, so there is nothing to wait for
        passwordResetSentAt: null,
        sessionsValidFrom: User.nextSession(user.sessionsValidFrom),
        expoPushToken: null,
        // The code proves they own the address
        emailVerified: true,
        emailVerificationCodeHash: null,
      },
    );
    if (!done.affected) throw new BadRequestException(WRONG_CODE);
    this.usersService.sessionsEnded.next(user.id);
    this.mailService.passwordChanged(user);
    // Trying until told to stop is why many come here
    await this.rateLimit.forgetLoginFailures([user.email, ...(user.phone ? [loginName(user.phone)] : [])], ip);
  }
}
