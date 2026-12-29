import { ServiceUnavailableException } from '@nestjs/common';

/**
 * Lets only so many pieces of work run at once. Work that waits for Stripe
 * holds a database connection meanwhile; when Stripe is slow, the rest of the
 * app must keep enough of them.
 */
export class Turnstile {
  private free: number;
  private readonly queue: Array<() => void> = [];

  constructor(places: number, private readonly maxWaitMs = 10_000) {
    this.free = places;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    await this.enter();
    try {
      return await work();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.free += 1;
    }
  }

  private enter(): Promise<void> {
    if (this.free > 0) {
      this.free -= 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const enter = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.queue.splice(this.queue.indexOf(enter), 1);
        reject(new ServiceUnavailableException('PinGig is busy right now. Try again in a minute.'));
      }, this.maxWaitMs);
      this.queue.push(enter);
    });
  }
}
