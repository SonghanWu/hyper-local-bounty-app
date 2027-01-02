import { allTold } from '../src/common/before-leaving';
import { Logger, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { NestExpressApplication } from '@nestjs/platform-express';
import { randomUUID } from 'crypto';
import axios from 'axios';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { configureApp } from '../src/app.setup';
import { ChatMessage } from '../src/chat/chat-message.entity';
import { MailService } from '../src/mail/mail.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { Order } from '../src/orders/order.entity';
import { OrdersService } from '../src/orders/orders.service';
import { FakeStripeGateway } from '../src/payments/stripe-gateway';
import { PaymentsService } from '../src/payments/payments.service';
import { User } from '../src/users/user.entity';

export const HOUR = 60 * 60 * 1000;

export interface HttpOptions {
  as?: Pick<User, 'id'>;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** The client address the load balancer reports. */
  ip?: string;
}

const randomIp = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 256)).join('.')}`;

/** Never in a response: hashes, reset and verification state, SQL or stack traces. */
const SECRETS =
  /"(password|\w+CodeHash|sessionsValidFrom|\w+Attempts)":|\$2[aby]\$|QueryFailedError|node_modules|select .+ from /i;

/** Words left open in a sentence, outside the quotes that people fill themselves. */
const SLIP = /undefined|\bnull\b|\bNaN\b|\[object|\$\$|\$ |[^.]\.\.(?!\.)|[a-z,.] {2,}[a-z]|\{|\}|[Cc]ancel(ed|ing)\b/;

/** What only the two people are told, in their own words for each other. */
const NOT_FOR_TEAM = /\byour (helper|requester|payment|bank)\b|(^|[.!] )confirm again/im;

/** The real app on a real database; only Stripe, the judge and mail are stand-ins. */
export class Harness {
  readonly mails: Array<{ to: string; subject: string; text: string }> = [];
  /** Mails that no person would write, found by any test. */
  readonly slips: string[] = [];
  orders: OrdersService;
  payments: PaymentsService;
  stripe: FakeStripeGateway;
  db: DataSource;
  private app: NestExpressApplication;
  url: string;

  static async start(): Promise<Harness> {
    const h = new Harness();
    Logger.overrideLogger(false);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    h.app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true, logger: false });
    configureApp(h.app);
    await h.app.listen(0);
    h.url = (await h.app.getUrl()).replace('[::1]', 'localhost');
    h.orders = h.app.get(OrdersService);
    h.payments = h.app.get(PaymentsService);
    h.stripe = h.payments.fakeGateway;
    h.db = h.app.get(DataSource);
    jest.spyOn(h.app.get(MailService), 'send').mockImplementation(async (to, subject, text) => {
      h.mails.push({ to, subject, text });
      // A report repeats what people wrote, whatever it was
      if (subject.startsWith('[PinGig] New report')) return;
      h.listenForSlips('mail', subject, text, to === 'team@example.com');
    });
    const notifications = h.app.get(NotificationsService);
    const send = notifications.sendToUser.bind(notifications);
    notifications.sendToUser = (userId, title, body, data) => {
      h.listenForSlips('push', title, body);
      return send(userId, title, body, data);
    };
    return h;
  }

  private listenForSlips(what: 'mail' | 'push', title: string, text: string, forTeam = false) {
    const said = `${title}\n${text}`.replace(/"[^]*?"/g, '""');
    const slip = SLIP.exec(said) ?? (forTeam ? NOT_FOR_TEAM.exec(said) : null);
    if (slip) this.slips.push(`"${slip[0]}" in the ${what} "${title}": ${text}`);
  }

  async stop() {
    await this.app.close();
    expect(this.slips).toEqual([]);
  }

  get<T>(service: Type<T>): T {
    return this.app.get(service);
  }

  teamMails(subject: string) {
    return this.mails.filter((m) => m.to === 'team@example.com' && m.subject.includes(subject));
  }

  async user(name: string, payouts = true, extra: Partial<User> = {}): Promise<User> {
    // Long enough that thousands of Anns in one run never share an address
    const n = randomUUID().replace(/-/g, '').slice(0, 20);
    return this.db.getRepository(User).save({
      name,
      email: `${name.toLowerCase()}_${n}@test.com`,
      password: 'not-a-hash',
      emailVerified: true,
      ...extra,
      ...(payouts ? { stripeAccountId: `acct_${name}_${n}`, stripePayoutsEnabled: true } : {}),
    });
  }

  /** A login for this user, as the app would hold it. */
  token(user: Pick<User, 'id'>, options = {}): string {
    return this.get(JwtService).sign({ sub: user.id }, options);
  }

  /**
   * One request from the outside, as `as`. Whatever is sent, the server must
   * not break (5xx) or give away a secret, so every call checks that too.
   */
  async http(
    method: string,
    path: string,
    { as, token, body, headers = {}, ip = randomIp() }: HttpOptions = {},
  ): Promise<{ status: number; body: any; headers: any }> {
    const bearer = token ?? (as && this.token(as));
    const r = await axios.request({
      method,
      url: this.url + path,
      data: body,
      headers: {
        ...(body !== undefined && { 'Content-Type': 'application/json' }),
        ...(bearer !== undefined && { Authorization: `Bearer ${bearer}` }),
        'X-Forwarded-For': ip,
        ...headers,
      },
      // Strings are sent as they are, to be able to send broken JSON
      transformRequest: [(data) => (typeof data === 'string' || data === undefined ? data : JSON.stringify(data))],
      validateStatus: () => true,
    });
    if (r.status >= 500) throw new Error(`${method} ${path} broke the server: ${JSON.stringify(r.data)}`);
    const leak = JSON.stringify(r.data ?? '').match(SECRETS);
    if (leak) throw new Error(`${method} ${path} gave away ${leak[0]}`);
    if (r.headers['cache-control'] !== 'no-store' || r.headers.etag) throw new Error(`${method} ${path} may be kept on the phone's disk`);
    return { status: r.status, body: r.data, headers: r.headers };
  }

  /** What Stripe does: POST the event and look only at the status code. `created` (seconds) is for an event that arrives late. */
  async webhook(type: string, object: Record<string, unknown>, created?: number): Promise<number> {
    const r = await axios.post(
      `${this.url}/payments/webhook`,
      { type, created, data: { object } },
      { validateStatus: () => true },
    );
    return r.status;
  }

  async paidOrder(requester: User, reward = 20): Promise<Order> {
    const { id } = await this.orders.createOrder(requester.id, {
      title: 'Carry boxes',
      rewardAmount: reward,
      latitude: 40.8,
      longitude: -73.9,
    });
    await this.payments.preparePayment(await this.order(id), requester);
    const { paymentIntentId } = await this.order(id);
    await this.webhook('payment_intent.succeeded', {
      id: paymentIntentId,
      latest_charge: `ch_${id}`,
      metadata: { orderId: id },
    });
    return this.order(id);
  }

  async acceptedOrder(requester: User, helper: User, reward = 20): Promise<Order> {
    const { id } = await this.paidOrder(requester, reward);
    await this.orders.acceptOrder(id, helper.id);
    // The mail about it, as nobody here has push: it would end up in what a test does next
    await allTold(500);
    return this.order(id);
  }

  async completedOrder(requester: User, helper: User, reward = 20): Promise<Order> {
    const { id } = await this.acceptedOrder(requester, helper, reward);
    await this.orders.completeOrder(id, requester.id);
    return this.order(id);
  }

  /** Work marked done and disputed `hours` ago. */
  async disputedOrder(requester: User, helper: User, hours = 25): Promise<Order> {
    const { id } = await this.acceptedOrder(requester, helper);
    await this.orders.markDone(id, helper.id);
    await this.orders.disputeOrder(id, requester.id);
    await this.set(id, { disputedAt: new Date(Date.now() - hours * HOUR) });
    return this.order(id);
  }

  say(order: Order, sender: User, message: string) {
    return this.db.getRepository(ChatMessage).save({ orderId: order.id, senderId: sender.id, message });
  }

  order(id: string): Promise<Order> {
    return this.db.getRepository(Order).findOneByOrFail({ id });
  }

  async set(id: string, columns: Partial<Order>) {
    await this.db.getRepository(Order).update(id, columns);
  }

  transfersFor(order: Order) {
    return this.stripe.transfers.filter((t) => t.orderId === order.id);
  }

  refundsFor(order: Order) {
    return this.stripe.refunds.filter((r) => r.orderId === order.id);
  }
}

export const stripeError = (type: string, message = type) => Object.assign(new Error(message), { type });
