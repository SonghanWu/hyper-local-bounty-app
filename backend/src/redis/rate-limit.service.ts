import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { RedisClientType } from 'redis';
import { atMost } from '../common/at-most';
import { RedisService } from './redis.service';

const MAX_FAILURES = 10;
const MAX_FAILURES_PER_ADDRESS = 100;
const WINDOW_SECONDS = 15 * 60;
const REDIS_WAIT_MS = 500;
const REFUSAL = 'Too many attempts. Try again in 15 minutes.';

/**
 * Slows down password guessing and flooding, counted in 15-minute windows.
 *
 * Failed logins: 10 per account and client address, so an attacker elsewhere
 * can't lock the real owner out, and 100 per address over all accounts.
 * Everything else (sign-ups, reports, ...): see countRequest(). If Redis is
 * down or silent, nothing is refused.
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

  /** `account` is the address or phone number they typed, in its one normal form. */
  private loginKey(account: string, ip: string): string {
    return this.key(`login:${account.trim()}`, ip);
  }

  /**
   * Counts a login before `check` looks at the password, and gives the count
   * back unless the password was wrong (`check` found nobody).
   */
  async login<T>(account: string, ip: string, check: () => Promise<T | null>): Promise<T | null> {
    const counted = [this.loginKey(account, ip)];
    if ((await this.count(counted[0])) > MAX_FAILURES) this.refuse();
    if (!this.off) {
      counted.push(this.key('logins', ip));
      if ((await this.count(counted[1])) > MAX_FAILURES_PER_ADDRESS) this.refuse();
    }
    let wrong = false;
    try {
      const found = await check();
      wrong = !found;
      return found;
    } finally {
      if (!wrong) await Promise.all(counted.map((key) => this.count(key, -1)));
    }
  }

  /** They have proved whose account it is: their own wrong tries from here no longer count. */
  async forgetLoginFailures(accounts: string[], ip: string): Promise<void> {
    await this.ask((client) => client.del(accounts.map((account) => this.loginKey(account, ip))));
  }

  /** Count a request and refuse it over the limit, in one step so a burst can't slip through. */
  async countRequest(what: string, who: string, max: number, { always = false } = {}): Promise<void> {
    if (this.off && !always) return;
    if ((await this.count(this.key(what, who))) > max) this.refuse();
  }

  private get off(): boolean {
    return process.env.RATE_LIMITS === 'off' || process.env.NODE_ENV === 'development';
  }

  private refuse(): never {
    throw new HttpException(REFUSAL, HttpStatus.TOO_MANY_REQUESTS);
  }

  /** Returns the count including this one (0 if Redis is down). */
  private async count(key: string, by = 1): Promise<number> {
    // The window starts with the first request and isn't extended by later ones
    const answer = await this.ask((client) => client.multi().set(key, 0, { EX: WINDOW_SECONDS, NX: true }).incrBy(key, by).exec());
    return Number(answer?.[1] ?? 0);
  }

  /** Redis may be gone, or stay silent on an open connection: nobody waits for it long. */
  private async ask<T>(what: (client: RedisClientType) => Promise<T>): Promise<T | undefined> {
    let answer: T | undefined;
    try {
      const late = (error: Error) => this.logger.warn(`Rate limits unavailable: ${error.message}`);
      await atMost(REDIS_WAIT_MS, what(this.redis.getClient()).then((said) => void (answer = said)), late);
    } catch (error) {
      this.logger.warn(`Rate limits unavailable: ${error.message}`);
    }
    return answer;
  }
}
