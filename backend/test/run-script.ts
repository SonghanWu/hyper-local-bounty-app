import { execFileSync, spawn } from 'child_process';
import { writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Harness } from './harness';

const BACKEND = join(__dirname, '..');
const PRELOAD = join(tmpdir(), `pingig-scripts-${process.pid}.js`);

/** The compiled script's Stripe, mail and push calls come back to the test's process. */
const STAND_INS = `
const dist = ${JSON.stringify(join(BACKEND, 'dist'))};
const { FakeStripeGateway } = require(dist + '/payments/stripe-gateway');
const { MailService } = require(dist + '/mail/mail.service');
const { NotificationsService } = require(dist + '/notifications/notifications.service');
let last = 0;
const waiting = new Map();
const ask = (what, args) => new Promise((resolve, reject) => {
  waiting.set(++last, { resolve, reject });
  process.send({ id: last, what, args });
});
process.on('message', ({ id, value, error }) => {
  const { resolve, reject } = waiting.get(id);
  if (error) reject(Object.assign(new Error(error.message), error));
  else resolve(value);
});
for (const name of Object.getOwnPropertyNames(FakeStripeGateway.prototype)) {
  if (['constructor', 'constructWebhookEvent', 'once'].includes(name)) continue;
  FakeStripeGateway.prototype[name] = (...args) => ask(name, args);
}
MailService.prototype.send = (to, subject, text) => ask('mail', [to, subject, text]);
NotificationsService.prototype.sendToUser = async () => true;
`;

/** Once before the first runScript(). */
export function compileScripts() {
  execFileSync(join(BACKEND, 'node_modules/.bin/tsc'), ['-p', 'tsconfig.json'], { cwd: BACKEND });
  writeFileSync(PRELOAD, STAND_INS);
}

/** node dist/scripts/<name>.js <args>, on the test's database, Stripe and mailbox. */
export function runScript(h: Harness, name: string, ...args: string[]): Promise<{ code: number | null; out: string }> {
  const child = spawn(process.execPath, ['-r', PRELOAD, `dist/scripts/${name}.js`, ...args], {
    cwd: BACKEND,
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CLAUDE'))),
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let out = '';
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  child.on('message', async ({ id, what, args }: any) => {
    let answer: object;
    try {
      const value =
        what === 'mail' ? void h.mails.push({ to: args[0], subject: args[1], text: args[2] }) : await (h.stripe as any)[what](...args);
      answer = { id, value };
    } catch (error) {
      answer = { id, error: { message: error.message, type: error.type, code: error.code, param: error.param, statusCode: error.statusCode } };
    }
    if (child.connected) child.send(answer, () => undefined);
  });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, out })));
}
