import http from 'http';
import net, { type AddressInfo, type Socket } from 'net';

interface Fault {
  /** Matched against "POST /orders". */
  route: RegExp;
  status?: number;
  /** Do what was asked first, then answer badly: a gateway that gave up too early. */
  afterDoingIt?: boolean;
  /** Answer properly, this much later. */
  delayMs?: number;
  /** Answer properly, but not before this: the request is under way until then. */
  until?: Promise<void>;
  /** The server has worked out its answer. */
  answered?: () => void;
  times: number;
}

/** As a status: the connection is lost instead. */
export const NO_ANSWER = -1;

const PAGES: Record<number, [string, string]> = {
  401: ['application/json', '{"statusCode":401,"message":"Unauthorized"}'],
  404: ['application/json', '{"statusCode":404,"message":"This gig is no longer available","error":"Not Found"}'],
  429: ['application/json', '{"statusCode":429,"message":"Too many attempts. Try again in 15 minutes."}'],
  500: ['application/json', '{"statusCode":500,"message":"Internal server error"}'],
  502: ['text/html', '<html><head><title>502 Bad Gateway</title></head><body>502 Bad Gateway</body></html>'],
};

/** A load balancer in front of the backend, for the days the server has trouble. */
export class ServerTrouble {
  private faults: Fault[] = [];
  private restarting = false;
  /** The phones' address, as the load balancer reports it; limits per address go by it. */
  from?: string;
  private readonly links = new Set<Socket>();
  private readonly server = http.createServer((request, response) => this.handle(request, response));
  /** Faults met so far, so a test knows its trouble really happened. */
  hits = 0;
  /** Changes what the server says, e.g. as a newer or an older version of it would put it. */
  rewrite?: (route: string, body: any) => any;
  /** What the phones asked for, as "GET /orders". */
  readonly asked: string[] = [];

  static async start() {
    const trouble = new ServerTrouble();
    // As the backend says that it does
    trouble.server.keepAliveTimeout = 65_000;
    trouble.server.on('connection', (link) => trouble.track(link));
    trouble.server.on('upgrade', (request, link, head) => trouble.upgrade(request, link as Socket, head));
    await new Promise<void>((resolve) => trouble.server.listen(0, '127.0.0.1', resolve));
    return trouble;
  }

  get url() {
    return `http://localhost:${(this.server.address() as AddressInfo).port}`;
  }

  /** The next request (or `times` requests) to this route goes wrong. */
  on(route: RegExp, fault: Partial<Omit<Fault, 'route'>>) {
    this.faults.push({ route, times: 1, ...fault });
  }

  /**
   * Do what the next request to this route asks, and keep the answer until
   * release(). Once release.answered(), what it says is settled: whatever
   * changes from then on isn't in it.
   */
  hold(route: RegExp) {
    let open!: () => void;
    let settled = false;
    this.on(route, {
      until: new Promise<void>((resolve) => (open = resolve)),
      answered: () => (settled = true),
    });
    return Object.assign(() => open(), { answered: () => settled });
  }

  /** A new version is being rolled out: every connection drops, then only 502s for a while. */
  async restart(ms: number) {
    this.restarting = true;
    for (const link of this.links) link.destroy();
    await new Promise((resolve) => setTimeout(resolve, ms));
    this.restarting = false;
  }

  /** Nothing more goes wrong. */
  calm() {
    this.faults = [];
  }

  stop() {
    for (const link of this.links) link.destroy();
    this.server.close();
  }

  private get port() {
    return Number(new URL(process.env.FLOW_URL!).port);
  }

  private track(link: Socket) {
    this.links.add(link);
    link.on('error', () => undefined);
    link.on('close', () => this.links.delete(link));
  }

  private handle(request: http.IncomingMessage, response: http.ServerResponse) {
    const fail = (status: number) => {
      if (status === NO_ANSWER) return void request.socket.destroy();
      const [type, body] = PAGES[status];
      response.writeHead(status, { 'Content-Type': type }).end(body);
    };
    this.asked.push(`${request.method} ${request.url}`);
    if (this.restarting) return fail(502);
    const fault = this.faults.find((f) => f.times > 0 && f.route.test(`${request.method} ${request.url}`));
    if (fault) {
      fault.times -= 1;
      this.hits += 1;
      if (fault.status && !fault.afterDoingIt) {
        request.resume();
        return void request.on('end', async () => {
          await fault.until;
          fail(fault.status!);
        });
      }
    }
    const headers = { ...request.headers, 'x-forwarded-for': this.from ?? request.socket.remoteAddress };
    const options = { port: this.port, path: request.url, method: request.method, headers };
    const forward = http.request(options, (answer) => {
      if (fault?.status) {
        answer.resume();
        return void answer.on('end', async () => {
          await fault.until;
          fail(fault.status!);
        });
      }
      fault?.answered?.();
      setTimeout(async () => {
        await fault?.until;
        if (response.destroyed) return void answer.resume();
        if (this.rewrite && /json/.test(answer.headers['content-type'] ?? '')) {
          const parts: Buffer[] = [];
          for await (const part of answer) parts.push(part);
          const said = JSON.stringify(this.rewrite(`${request.method} ${request.url}`, JSON.parse(Buffer.concat(parts).toString())));
          const { 'content-length': _, 'content-encoding': __, etag: ___, ...rest } = answer.headers;
          return void response.writeHead(answer.statusCode!, rest).end(said);
        }
        response.writeHead(answer.statusCode!, answer.headers);
        answer.pipe(response);
      }, fault?.delayMs ?? 0);
    });
    forward.on('error', () => response.destroy());
    request.pipe(forward);
  }

  private upgrade(request: http.IncomingMessage, link: Socket, head: Buffer) {
    this.track(link);
    if (this.restarting) return void link.destroy();
    const backend = net.connect(this.port, 'localhost', () => {
      const headers = request.rawHeaders.reduce(
        (all, part, i) => all + part + (i % 2 ? '\r\n' : ': '),
        '',
      );
      backend.write(`${request.method} ${request.url} HTTP/1.1\r\n${headers}\r\n`);
      backend.write(head);
      link.pipe(backend).pipe(link);
    });
    this.track(backend);
    link.on('close', () => backend.destroy());
    backend.on('close', () => link.destroy());
  }
}
