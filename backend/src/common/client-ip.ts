import type { Request } from 'express';

/** The load balancer appends the real client address as the last entry. */
export function clientIp(req: Request): string {
  const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').pop().trim();
  return forwarded || req.ip;
}
