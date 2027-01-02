/** Time zones, wrong clocks and old records, without waiting for days. */
import { execFileSync } from 'child_process';
import path from 'path';

const RealDate = Date;
const formats = ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'] as const;
const originals = formats.map((name) => RealDate.prototype[name]);

/**
 * The time zone of the phone being looked at. It is one for all phones, so set
 * it before a screen is drawn and read that screen before changing it.
 */
export function phoneZone(zone: string) {
  formats.forEach((name, i) => {
    RealDate.prototype[name] = function (this: Date, locales?: any, options?: any) {
      // A format that names its own zone keeps it, as on a real phone
      return originals[i].call(this, locales, { timeZone: zone, ...options });
    };
  });
}

/** The phones' clock is this many hours off; the server's stays right. */
export function phoneClock(hoursOff: number) {
  const offset = hoursOff * 3_600_000;
  global.Date = class extends RealDate {
    constructor(...args: any[]) {
      if (args.length) super(...(args as [number]));
      else super(RealDate.now() + offset);
    }
    static now() {
      return RealDate.now() + offset;
    }
  } as DateConstructor;
}

afterEach(() => {
  global.Date = RealDate;
  formats.forEach((name, i) => (RealDate.prototype[name] = originals[i] as any));
});

/** Set when something happened to a gig, as if it had been then. */
export function happenedAt(
  orderId: string,
  column: 'createdAt' | 'acceptedAt' | 'doneAt' | 'completedAt' | 'cancelRequestedAt' | 'disputedAt',
  when: Date,
) {
  const script = `
    const { Client } = require('pg');
    const client = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, database: process.env.DB_DATABASE });
    client.connect()
      .then(() => client.query('UPDATE orders SET "${column}" = $1 WHERE id = $2',
        [new Date(process.argv[1]), process.argv[2]]))
      .finally(() => client.end());
  `;
  const cwd = path.resolve(__dirname, '../../../backend');
  execFileSync('node', ['-e', script, when.toISOString(), orderId], { cwd, env: { ...process.env, TZ: 'UTC' } });
}
