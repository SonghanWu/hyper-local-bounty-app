/**
 * A backend of a test's own, behind one address, that can be replaced or killed
 * without touching the backend the other files share. Also a way to keep a
 * request waiting inside the server, so it can be caught half way.
 */
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import net, { type AddressInfo, type Socket } from 'net';
import os from 'os';
import path from 'path';
import { database } from './backend';

const BACKEND = path.resolve(__dirname, '../../../backend');
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Instance {
  process: ChildProcess;
  port: number;
  log: string;
}

async function freePort() {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function boot(): Promise<Instance> {
  const port = await freePort();
  const log = path.join(os.tmpdir(), `pingig-flow-deploy-${port}.log`);
  const out = fs.openSync(log, 'w');
  const child = spawn('node', ['-r', path.join(__dirname, 'month-end.js'), path.join(BACKEND, 'dist/main.js')], {
    cwd: BACKEND,
    // No deadline sweeps: the shared backend does those, for every file's gigs
    env: { ...process.env, TZ: 'UTC', PORT: String(port), CANCEL_SWEEP_SECONDS: '86400' },
    stdio: ['ignore', out, out],
  });
  process.on('exit', () => child.kill('SIGKILL'));
  for (let i = 0; i < 120 && child.exitCode === null; i++) {
    const up = await fetch(`http://localhost:${port}/health/deep`).then((r) => r.ok, () => false);
    if (up) return { process: child, port, log };
    await sleep(500);
  }
  child.kill('SIGKILL');
  throw new Error(`The backend did not start:\n${fs.readFileSync(log, 'utf8').slice(-3000)}`);
}

async function end({ process: child }: Instance) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGKILL');
  await gone;
}

/** The load balancer and whatever server is behind it today. */
export class Deployment {
  private current: Instance | null = null;
  private readonly logs: string[] = [];
  private readonly links = new Set<Socket>();
  private readonly server = net.createServer((phone) => this.relay(phone));

  static async start() {
    const deployment = new Deployment();
    await deployment.up();
    await new Promise<void>((resolve) => deployment.server.listen(0, '127.0.0.1', resolve));
    return deployment;
  }

  get url() {
    return `http://localhost:${(this.server.address() as AddressInfo).port}`;
  }

  async up() {
    this.current = await boot();
    this.logs.push(this.current.log);
  }

  /** The server dies, with whatever it was doing, and nothing answers until up(). */
  async down() {
    const old = this.current!;
    this.current = null;
    this.drop();
    await end(old);
  }

  /**
   * A rolling deploy in two steps: the new version starts beside the old one,
   * and whenever the test says, takes over and the old one is stopped.
   */
  async prepare() {
    const next = await boot();
    this.logs.push(next.log);
    return async () => {
      const old = this.current!;
      this.current = next;
      this.drop();
      await end(old);
    };
  }

  async replace() {
    const takeOver = await this.prepare();
    await takeOver();
  }

  /** As the shared backend's teardown: a server error is never fine, except those a test causes itself. */
  async stop(caused?: RegExp) {
    if (this.current) await this.down();
    this.server.close();
    const errors = this.logs
      .flatMap((log) => fs.readFileSync(log, 'utf8').split('\n'))
      .filter((line) => / ERROR /.test(line.replace(/\x1b\[\d+m/g, '')));
    const bad = errors.filter((line) => !caused?.test(line));
    if (bad.length) throw new Error(`The backend logged errors:\n${bad.slice(0, 20).join('\n')}`);
  }

  /** Every phone's connections break, and the server carries on. */
  drop() {
    for (const link of this.links) link.destroy();
  }

  private relay(phone: Socket) {
    if (!this.current) return phone.destroy();
    const backend = net.connect(this.current.port, 'localhost');
    for (const [from, to] of [[phone, backend], [backend, phone]]) {
      this.links.add(from);
      from.on('error', () => undefined);
      from.on('close', () => {
        this.links.delete(from);
        to.destroy();
      });
      from.pipe(to);
    }
  }
}

/**
 * Lock one gig's row from outside, as a slow database would: whatever wants to
 * change the gig, or add a message to it, waits until release().
 */
export async function holdGig(orderId: string) {
  const script = `
    const { Client } = require('pg');
    const client = new Client({ host: process.env.DB_HOST, port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, database: process.env.DB_DATABASE });
    (async () => {
      await client.connect();
      await client.query('BEGIN');
      await client.query('SELECT 1 FROM orders WHERE id = $1 FOR UPDATE', [process.argv[1]]);
      const { rows } = await client.query('SELECT pg_backend_pid() AS pid');
      process.stdout.write(String(rows[0].pid));
      process.stdin.on('end', () => client.query('ROLLBACK').then(() => client.end()));
      process.stdin.resume();
    })();
  `;
  const holder = spawn('node', ['-e', script, orderId], { cwd: BACKEND, stdio: ['pipe', 'pipe', 'inherit'] });
  const pid = await new Promise<number>((resolve) => holder.stdout!.once('data', (data) => resolve(Number(data))));
  return {
    /** Wait until the server is stuck on this gig. */
    async caught() {
      const waiting = 'SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))';
      for (let i = 0; i < 200; i++) {
        if (database(waiting, [pid]).length) return;
        await sleep(50);
      }
      throw new Error('Nothing came to wait for this gig');
    },
    async release() {
      if (holder.exitCode !== null) return;
      const gone = new Promise((resolve) => holder.once('exit', resolve));
      holder.stdin!.end();
      await gone;
    },
  };
}
