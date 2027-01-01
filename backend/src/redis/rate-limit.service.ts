import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { RedisClientType } from 'redis';
import { atMost } from '../common/at-most';
import { RedisService } from './redis.service';

const MAX_FAILURES = 10;
const MAX_FAILURES_PER_ADDRESS = 100;
const MAX_FAILURES_PER_ACCOUNT = 100;
const DAY_SECONDS = 24 * 60 * 60;
const KNOWN_SECONDS = 90 * DAY_SECONDS;
const WINDOW_SECONDS = 15 * 60;
const REDIS_WAIT_MS = 500;
const REFUSAL = 'Too many attempts. Try again in 15 minutes.';

/**
 * Slows down password guessing and flooding, counted in 15-minute windows.
 *
 * Failed logins: 10 per account and client address, so an attacker elsewhere
 * can't lock the real owner out, and 100 per address over all accounts. After
 * 100 for one account from everywhere, only addresses that logged in to it in
 * the last 90 days may still try; the owner can also reset the password.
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
    const counted = [this.loginKey(account, ip), this.key(`guesses:${account.trim()}`, '')];
    if ((await this.count(counted[0])) > MAX_FAILURES) this.refuse();
    if ((await this.count(counted[1])) > MAX_FAILURES_PER_ACCOUNT && !(await this.isKnown(account, ip))) this.refuse();
    if (!this.off) {
      counted.push(this.key('logins', ip));
      if ((await this.count(counted[2])) > MAX_FAILURES_PER_ADDRESS) this.refuse();
    }
    let wrong = false;
    try {
      const found = await check();
      wrong = !found;
      if (found) await this.remember(account, ip);
      return found;
    } finally {
      if (!wrong) await Promise.all(counted.map((key) => this.count(key, -1)));
    }
  }

  /** They have proved whose account it is: their own wrong tries from here no longer count. */
  async forgetLoginFailures(accounts: string[], ip: string): Promise<void> {
    await this.ask((client) => client.del(accounts.map((account) => this.loginKey(account, ip))));
    await Promise.all(accounts.map((account) => this.remember(account, ip)));
  }

  private knownKey(account: string, ip: string): string {
    return this.key(`known:${account.trim()}`, ip);
  }

  private async remember(account: string, ip: string): Promise<void> {
    await this.ask((client) => client.set(this.knownKey(account, ip), 1, { EX: KNOWN_SECONDS }));
  }

  /** Whether the owner of this account logged in from this address lately. */
  async isKnown(account: string, ip: string): Promise<boolean> {
    return !!(await this.ask((client) => client.get(this.knownKey(account, ip))));
  }

  /** At most `max` a day. Says whether this one may go ahead, and leaves the words to the caller. */
  async withinDay(what: string, who: string, max: number): Promise<boolean> {
    if ((await this.count(this.key(what, who), 1, DAY_SECONDS)) <= max) return true;
    await this.giveBack(what, who);
    return false;
  }

  /** What withinDay() counted did not happen after all. */
  async giveBack(what: string, who: string): Promise<void> {
    await this.count(this.key(what, who), -1, DAY_SECONDS);
  }

  /** Count a request and refuse it over the limit, in one step so a burst can't slip through. */
  async countRequest(what: string, who: string, max: number, { always = false, refusal = REFUSAL } = {}): Promise<void> {
    if (this.off && !always) return;
    if ((await this.count(this.key(what, who))) > max) this.refuse(refusal);
  }

  private get off(): boolean {
    return process.env.RATE_LIMITS === 'off' || process.env.NODE_ENV === 'development';
  }

  private refuse(words = REFUSAL): never {
    throw new HttpException(words, HttpStatus.TOO_MANY_REQUESTS);
  }

  /** Returns the count including this one (0 if Redis is down). */
  private async count(key: string, by = 1, seconds = WINDOW_SECONDS): Promise<number> {
    // The window starts with the first request and isn't extended by later ones
    const answer = await this.ask((client) => client.multi().set(key, 0, { EX: seconds, NX: true }).incrBy(key, by).exec());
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
