/** One phone's connection that fails on demand, at exactly the request a test means. */
import http from 'http';
import net, { type AddressInfo, type Socket } from 'net';

/** For the next request that changes something. */
export type Fault =
  | 'lost' // done by the server, but the answer never arrives
  | '502' // a gateway page, nothing done
  | '502 late' // a gateway page after the server did it
  | '503' // the same from a load balancer with nobody to send it to
  | '503 late'
  | '504' // or one that has stopped waiting
  | '504 late'
  | 'slow'; // done and answered, but only after a few seconds

export class Faulty {
  next: Fault | null = null;
  /** While set, every ordinary request gets the load balancer's page instead. */
  sick: 502 | 503 | 504 | null = null;
  /** Requests met by `next`, so a test knows its trouble really happened. */
  hits = 0;
  private down = false;
  private inFlight = 0;
  private lastRequest = 0;
  private live = 0;
  private polls = 0;
  private readonly links = new Set<Socket>();
  private readonly pairs = new Map<Socket, Socket>();
  private readonly server = http.createServer((request, response) => this.handle(request, response));

  static async start() {
    const faulty = new Faulty();
    // As the backend says that it does
    faulty.server.keepAliveTimeout = 65_000;
    faulty.server.on('connection', (link) => faulty.track(link));
    faulty.server.on('upgrade', (request, link, head) => faulty.upgrade(request, link as Socket, head));
    await new Promise<void>((resolve) => faulty.server.listen(0, '127.0.0.1', resolve));
    return faulty;
  }

  get url() {
    return `http://localhost:${(this.server.address() as AddressInfo).port}`;
  }

  cut() {
    this.down = true;
    for (const link of this.links) link.destroy();
  }

  restore() {
    this.down = false;
  }

  /** The live connections still carry what the phone sends, and nothing comes back. */
  deafen() {
    for (const [phone, backend] of this.pairs) backend.unpipe(phone);
  }

  stop() {
    this.cut();
    this.server.close();
  }

  /** Nothing is being asked, and hasn't been for this long. */
  quietFor(ms: number) {
    return this.inFlight === 0 && Date.now() - this.lastRequest >= ms;
  }

  /** The app's live connection is up. */
  get listening() {
    // A websocket that failed once leaves the app on long polling, which works as well
    return this.live > 0 || this.polls > 0;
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
    if (this.down) return void request.socket.destroy();
    if (request.method === 'GET' && /^\/socket\.io\/.*[?&]sid=/.test(request.url!)) {
      this.polls += 1;
      response.on('close', () => (this.polls -= 1));
    }
    // The live connection's long polls stay open for as long as the app does
    if (!request.url!.startsWith('/socket.io')) {
      this.inFlight += 1;
      this.lastRequest = Date.now();
      response.on('close', () => {
        this.inFlight -= 1;
        this.lastRequest = Date.now();
      });
    }
    let fault: Fault | null = null;
    if (this.next && request.method !== 'GET' && !request.url!.startsWith('/socket.io')) {
      fault = this.next;
      this.next = null;
      this.hits += 1;
    }
    const sick = !request.url!.startsWith('/socket.io') && this.sick;
    const status = sick || Number(fault?.slice(0, 3)) || 502;
    const badGateway = () =>
      response
        .writeHead(status, { 'Content-Type': 'text/html' })
        .end(`<html><body>${status} ${{ 502: 'Bad Gateway', 503: 'Service Temporarily Unavailable', 504: 'Gateway Time-out' }[status]}</body></html>`);
    if (sick || fault === '502' || fault === '503' || fault === '504') {
      request.resume();
      return void request.on('end', badGateway);
    }
    const options = { port: this.port, path: request.url, method: request.method, headers: request.headers };
    const forward = http.request(options, (answer) => {
      if (fault === 'slow') {
        return void setTimeout(() => {
          response.writeHead(answer.statusCode!, answer.headers);
          answer.pipe(response);
        }, 2500);
      }
      if (fault) {
        answer.resume();
        return void answer.on('end', () => (fault === 'lost' ? request.socket.destroy() : badGateway()));
      }
      response.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(response);
    });
    forward.on('error', () => response.destroy());
    request.pipe(forward);
  }

  private upgrade(request: http.IncomingMessage, link: Socket, head: Buffer) {
    this.track(link);
    if (this.down) return void link.destroy();
    const backend = net.connect(this.port, 'localhost', () => {
      const headers = request.rawHeaders.reduce((all, part, i) => all + part + (i % 2 ? '\r\n' : ': '), '');
      backend.write(`${request.method} ${request.url} HTTP/1.1\r\n${headers}\r\n`);
      backend.write(head);
      link.pipe(backend).pipe(link);
      this.pairs.set(link, backend);
      link.once('close', () => this.pairs.delete(link));
      this.live += 1;
      link.once('close', () => (this.live -= 1));
    });
    this.track(backend);
    link.on('close', () => backend.destroy());
    backend.on('close', () => link.destroy());
  }
}
