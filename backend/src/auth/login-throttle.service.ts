import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { RedisService } from '../redis/redis.service';

const MAX_FAILURES = 10;
const WINDOW_SECONDS = 15 * 60;

/**
 * Slows down password guessing: 10 failed logins per account and client
 * address in 15 minutes. Keyed on both, so an attacker elsewhere can't lock
 * the real owner out. If Redis is down, logins still work. Password reset
 * requests are counted the same way.
 */
@Injectable()
export class LoginThrottleService {
  private readonly logger = new Logger(LoginThrottleService.name);

  constructor(private readonly redis: RedisService) {}

  private key(identifier: string, ip: string): string {
    const id = createHash('sha256').update(`${identifier.trim().toLowerCase()}|${ip}`).digest('hex');
    return `login_failures:${id}`;
  }

  async assertAllowed(identifier: string, ip: string): Promise<void> {
    let failures = 0;
    try {
      failures = Number(await this.redis.getClient().get(this.key(identifier, ip)));
    } catch (error) {
      this.logger.warn(`Login throttle unavailable: ${error.message}`);
    }
    if (failures >= MAX_FAILURES) {
      throw new HttpException(
        'Too many attempts. Try again in 15 minutes.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  async recordFailure(identifier: string, ip: string): Promise<void> {
    try {
      const key = this.key(identifier, ip);
      await this.redis.getClient().multi().incr(key).expire(key, WINDOW_SECONDS).exec();
    } catch (error) {
      this.logger.warn(`Login throttle unavailable: ${error.message}`);
    }
  }
}
