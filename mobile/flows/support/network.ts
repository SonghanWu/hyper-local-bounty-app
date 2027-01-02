import net, { type AddressInfo, type Socket } from 'net';

/**
 * One phone's connection to the backend, which can be slow, lossy or gone.
 * A plain TCP relay, so requests and live connections suffer alike.
 */
export class Network {
  /** Extra time for everything in each direction. */
  delayMs = 0;
  /** The share of new connections that break right away, from 0 to 1. */
  loss = 0;
  /** Some offices and schools only let ordinary requests through. */
  blocksWebSockets = false;
  /** Connections look fine, but nothing gets through: from the phone ('up') or to it ('down'). */
  swallows: 'up' | 'down' | null = null;
  private online = true;
  get isOnline() {
    return this.online;
  }
  private readonly links = new Set<Socket>();
  private readonly dead = new WeakSet<Socket>();
  private readonly server = net.createServer((phone) => this.relay(phone));

  static async start() {
    const network = new Network();
    await new Promise<void>((resolve) => network.server.listen(0, '127.0.0.1', resolve));
    return network;
  }

  get url() {
    return `http://localhost:${(this.server.address() as AddressInfo).port}`;
  }

  /** In a tunnel, or switching from Wi-Fi to mobile data: open connections break. */
  cut() {
    this.online = false;
    for (const link of this.links) link.destroy();
  }

  restore() {
    this.online = true;
  }

  /** The far end of what is open now is gone, and the phone doesn't find out. New connections work. */
  forget() {
    for (const link of this.links) this.dead.add(link);
  }

  stop() {
    this.cut();
    this.server.close();
  }

  private relay(phone: Socket) {
    if (!this.online || Math.random() < this.loss) return phone.destroy();
    const backend = net.connect({
      port: Number(new URL(process.env.FLOW_URL!).port),
      host: '127.0.0.1',
    });
    for (const [from, to] of [[phone, backend], [backend, phone]]) {
      this.links.add(from);
      from.on('data', (data) => {
        if (this.dead.has(from)) return;
        if (this.swallows === (from === phone ? 'up' : 'down')) return;
        if (this.blocksWebSockets && /^upgrade: websocket/im.test(data.toString('latin1'))) return from.destroy();
        setTimeout(() => !to.destroyed && to.write(data), this.delayMs);
      });
      from.on('error', () => undefined);
      from.on('close', () => {
        this.links.delete(from);
        setTimeout(() => to.destroy(), this.delayMs);
      });
    }
  }
}
