import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { RedisService } from './redis.service';

const MAX_FAILURES = 10;
const MAX_FAILURES_PER_ADDRESS = 100;
const WINDOW_SECONDS = 15 * 60;
const REFUSAL = 'Too many attempts. Try again in 15 minutes.';

/**
 * Slows down password guessing and flooding, counted in 15-minute windows.
 *
 * Failed logins: 10 per account and client address, so an attacker elsewhere
 * can't lock the real owner out, and 100 per address over all accounts.
 * Everything else (sign-ups, reports, ...): see countRequest(). If Redis is
 * down, nothing is refused.
 *
 * Test scripts create hundreds of accounts from one machine, so in
 * development or with RATE_LIMITS=off only the limits per account and on
 * password reset mails apply.
 */
@Injectable()
export class RateLimitService {
  private readonly logger = new Logger(RateLimitService.name);

  constructor(private readonly redis: RedisService) {}

  private key(what: string, who: string): string {
    const id = createHash('sha256').update(`${what.trim().toLowerCase()}|${who}`).digest('hex');
    return `rate_limit:${id}`;
  }

  async assertLoginAllowed(identifier: string, ip: string): Promise<void> {
    try {
      const [account, address] = await this.redis
        .getClient()
        .mGet([this.key(`login:${identifier.trim()}`, ip), this.key('logins', ip)]);
      if (Number(account) < MAX_FAILURES && (this.off || Number(address) < MAX_FAILURES_PER_ADDRESS)) return;
    } catch (error) {
      this.logger.warn(`Rate limits unavailable: ${error.message}`);
      return;
    }
    this.refuse();
  }

  async recordLoginFailure(identifier: string, ip: string): Promise<void> {
    await Promise.all([this.count(`login:${identifier.trim()}`, ip), this.count('logins', ip)]);
  }

  /** Count a request and refuse it over the limit, in one step so a burst can't slip through. */
  async countRequest(what: string, who: string, max: number, { always = false } = {}): Promise<void> {
    if (this.off && !always) return;
    if ((await this.count(what, who)) > max) this.refuse();
  }

  private get off(): boolean {
    return process.env.RATE_LIMITS === 'off' || process.env.NODE_ENV === 'development';
  }

  private refuse(): never {
    throw new HttpException(REFUSAL, HttpStatus.TOO_MANY_REQUESTS);
  }

  /** Returns the count including this one (0 if Redis is down). */
  private async count(what: string, who: string): Promise<number> {
    try {
      const key = this.key(what, who);
      // The window starts with the first request and isn't extended by later ones
      const [, count] = await this.redis
        .getClient()
        .multi()
        .set(key, 0, { EX: WINDOW_SECONDS, NX: true })
        .incr(key)
        .exec();
      return Number(count);
    } catch (error) {
      this.logger.warn(`Rate limits unavailable: ${error.message}`);
      return 0;
    }
  }
}
