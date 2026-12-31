import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { RedisService } from './redis/redis.service';

/** The watchdog waits 10 s for the whole answer. */
const CHECK_WAIT_MS = 3000;

/** A connection can be open with nobody at the other end. */
function inTime(check: Promise<unknown>): Promise<unknown> {
  let timer: NodeJS.Timeout;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${CHECK_WAIT_MS} ms`)), CHECK_WAIT_MS);
  });
  return Promise.race([check, late]).finally(() => clearTimeout(timer));
}

export interface DeepHealthResult {
  healthy: boolean;
  body: object;
}

@Injectable()
export class AppService {
  private readonly logger = new Logger(AppService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly redisService: RedisService,
  ) {}

  getHello(): object {
    return {
      message: 'Welcome to Hyper-local Bounty App API',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Shallow liveness check. Deliberately touches no dependency: it answers
   * "is the process up", nothing more. Used by the ALB target group, so a
   * database blip does not take every task out of service at once.
   */
  getHealth(): object {
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
    };
  }

  /**
   * Deep readiness check: actually talks to PostgreSQL and Redis.
   *
   * This exists because a shallow /health hid a two-week production outage.
   * The RDS master secret rotates every 7 days and ECS only injects secrets at
   * container start, so a long-running task kept a stale password and every
   * database-backed endpoint returned 500 while /health stayed green. Anything
   * monitoring this service should watch THIS endpoint, not /health.
   */
  async getDeepHealth(): Promise<DeepHealthResult> {
    const checks: Record<string, { status: string }> = {};

    try {
      await inTime(this.dataSource.query('SELECT 1'));
      checks.database = { status: 'ok' };
    } catch (error) {
      this.logger.error(`Deep health check: database: ${error.message}`);
      checks.database = { status: 'error' };
    }

    try {
      await inTime(this.redisService.getClient().ping());
      checks.redis = { status: 'ok' };
    } catch (error) {
      this.logger.error(`Deep health check: redis: ${error.message}`);
      checks.redis = { status: 'error' };
    }

    const healthy = Object.values(checks).every((c) => c.status === 'ok');

    return {
      healthy,
      body: {
        status: healthy ? 'ok' : 'error',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        checks,
      },
    };
  }
}
