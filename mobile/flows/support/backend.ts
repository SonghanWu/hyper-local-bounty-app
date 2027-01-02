import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

/** What Stripe does: POST an event to our webhook. */
export async function stripeEvent(type: string, object: Record<string, unknown>) {
  const response = await fetch(`${process.env.FLOW_URL}/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type, data: { object } }),
  });
  if (!response.ok) throw new Error(`The webhook answered ${response.status}`);
}

/** What the backend really sent to the helper's Stripe account for this gig. */
export async function sentToHelper(orderId: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const log = fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8');
    const amount = log.match(new RegExp(`Stripe payout for order ${orderId}: (\\$[\\d.]+) to helper`))?.[1];
    if (amount) return amount;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Nothing was paid out for ${orderId}`);
}

/** The newest code mailed to this address: 6 digits, or 8 to reset a password. */
export async function mailedCode(email: string, digits = 6): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const log = fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8');
    // Other mails may have come after it
    const code = log
      .split('[MAIL:log] ')
      .filter((m) => m.startsWith(`to=${email} `))
      .map((m) => m.match(new RegExp(`\\b\\d{${digits}}\\b`))?.[0])
      .filter(Boolean)
      .pop();
    if (code) return code;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`No code was mailed to ${email}`);
}

/** How many mails this address has had. */
export function mailsTo(email: string): number {
  const log = fs.readFileSync(process.env.FLOW_BACKEND_LOG!, 'utf8');
  return log.split('[MAIL:log] ').filter((m) => m.startsWith(`to=${email} `)).length;
}

/** One statement on the test database, e.g. to let a day go by for a mailed code. */
export function database(query: string, values: unknown[] = []): Array<Record<string, any>> {
  const script = `
    const { Client } = require('pg');
    const client = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, database: process.env.DB_DATABASE });
    client.connect()
      .then(() => client.query(process.argv[1], JSON.parse(process.argv[2])))
      .then(({ rows }) => process.stdout.write(JSON.stringify(rows)))
      .finally(() => client.end());
  `;
  const cwd = path.resolve(__dirname, '../../../backend');
  return JSON.parse(execFileSync('node', ['-e', script, query, JSON.stringify(values)], { cwd, encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } }));
}

/**
 * Whose notifications go to this push address right now, read from the test
 * database: the server would call Expo itself to send one, so none are sent.
 */
export function pushedTo(token: string): string[] {
  const query = 'SELECT name FROM users WHERE "expoPushToken" = $1 AND "pushNotificationsEnabled"';
  return database(query, [token]).map((row) => row.name);
}
