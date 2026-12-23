import { INestApplication, Logger, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { randomUUID } from 'crypto';
import axios from 'axios';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { ChatMessage } from '../src/chat/chat-message.entity';
import { MailService } from '../src/mail/mail.service';
import { Order } from '../src/orders/order.entity';
import { OrdersService } from '../src/orders/orders.service';
import { FakeStripeGateway } from '../src/payments/stripe-gateway';
import { PaymentsService } from '../src/payments/payments.service';
import { User } from '../src/users/user.entity';

export const HOUR = 60 * 60 * 1000;

/** The real app on a real database; only Stripe, the judge and mail are stand-ins. */
export class Harness {
  readonly mails: Array<{ to: string; subject: string; text: string }> = [];
  orders: OrdersService;
  payments: PaymentsService;
  stripe: FakeStripeGateway;
  db: DataSource;
  private app: INestApplication;
  private url: string;

  static async start(): Promise<Harness> {
    const h = new Harness();
    Logger.overrideLogger(false);
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    h.app = await NestFactory.create(AppModule, { rawBody: true, logger: false });
    await h.app.listen(0);
    h.url = (await h.app.getUrl()).replace('[::1]', 'localhost');
    h.orders = h.app.get(OrdersService);
    h.payments = h.app.get(PaymentsService);
    h.stripe = h.payments.fakeGateway;
    h.db = h.app.get(DataSource);
    jest.spyOn(h.app.get(MailService), 'send').mockImplementation(async (to, subject, text) => {
      h.mails.push({ to, subject, text });
    });
    return h;
  }

  stop() {
    return this.app.close();
  }

  get<T>(service: Type<T>): T {
    return this.app.get(service);
  }

  teamMails(subject: string) {
    return this.mails.filter((m) => m.to === 'team@example.com' && m.subject.includes(subject));
  }

  async user(name: string, payouts = true): Promise<User> {
    const n = randomUUID().slice(0, 8);
    return this.db.getRepository(User).save({
      name,
      email: `${name.toLowerCase()}_${n}@test.com`,
      password: 'not-a-hash',
      emailVerified: true,
      ...(payouts ? { stripeAccountId: `acct_${name}_${n}`, stripePayoutsEnabled: true } : {}),
    });
  }

  /** What Stripe does: POST the event and look only at the status code. */
  async webhook(type: string, object: Record<string, unknown>): Promise<number> {
    const r = await axios.post(
      `${this.url}/payments/webhook`,
      { type, data: { object } },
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
