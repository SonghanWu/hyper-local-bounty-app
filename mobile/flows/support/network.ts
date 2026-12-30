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
  private online = true;
  /** Its own, since the server counts some requests per address. Only Linux has these without setting them up. */
  private readonly address =
    process.platform === 'linux' ? `127.${[0, 0, 0].map(() => 1 + Math.floor(Math.random() * 250)).join('.')}` : undefined;
  private readonly links = new Set<Socket>();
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

  stop() {
    this.cut();
    this.server.close();
  }

  private relay(phone: Socket) {
    if (!this.online || Math.random() < this.loss) return phone.destroy();
    const backend = net.connect({
      port: Number(new URL(process.env.FLOW_URL!).port),
      host: '127.0.0.1',
      localAddress: this.address,
    });
    for (const [from, to] of [[phone, backend], [backend, phone]]) {
      this.links.add(from);
      from.on('data', (data) => {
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
