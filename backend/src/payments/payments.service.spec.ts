import { PaymentsService } from './payments.service';
import { Order, OrderPaymentStatus, OrderStatus } from '../orders/order.entity';

/**
 * Situations the fake-gateway integration tests can't produce: Stripe and our
 * database disagreeing because a webhook is late or was lost.
 */
const ORDER_ID = '5f0c9a3e-8a53-4c56-9d0c-0a4d2f7f3b11';

function setup(piStatus: string) {
  const order = {
    id: ORDER_ID,
    requesterId: 'u1',
    status: OrderStatus.PENDING,
    paymentStatus: OrderPaymentStatus.REQUIRES_PAYMENT,
    paymentIntentId: 'pi_1',
    rewardAmount: 10,
  } as Order;
  const gateway = {
    createPaymentIntent: jest.fn(),
    createEphemeralKey: jest.fn().mockResolvedValue('ek'),
    getPaymentIntent: jest
      .fn()
      .mockResolvedValue({ id: 'pi_1', clientSecret: 'secret', status: piStatus, chargeId: 'ch_1' }),
    cancelPaymentIntent: jest.fn().mockImplementation(async () => {
      if (['succeeded', 'processing', 'canceled'].includes(piStatus)) throw new Error(`status ${piStatus}`);
    }),
    refundPaymentIntent: jest.fn().mockResolvedValue('re_1'),
  };
  const query: any = { setLock: () => query, where: () => query, getOne: async () => order };
  const manager = { createQueryBuilder: () => query, save: jest.fn(), find: async () => [], query: async () => [{ id: '1' }] };
  const service = new PaymentsService(
    { get: (key: string) => (key === 'PAYMENTS_MODE' ? 'stripe' : undefined) } as any,
    { manager, transaction: (fn: any) => fn(manager) } as any,
  );
  (service as any).gateway = gateway;
  return { service, gateway, order };
}

const requester = { id: 'u1', stripeCustomerId: 'cus_1' } as any;

describe('PaymentsService when webhooks are late', () => {
  it('refunds when cancelling an order that Stripe already charged', async () => {
    const { service, gateway, order } = setup('succeeded');
    await service.refundOrder(null, order);
    expect(gateway.refundPaymentIntent).toHaveBeenCalledWith('pi_1', ORDER_ID);
    expect(order.paymentStatus).toBe(OrderPaymentStatus.REFUNDED);
  });

  it('refuses to cancel while the payment is processing', async () => {
    const { service, gateway, order } = setup('processing');
    await expect(service.refundOrder(null, order)).rejects.toThrow('still processing');
    expect(gateway.refundPaymentIntent).not.toHaveBeenCalled();
    expect(order.paymentStatus).toBe(OrderPaymentStatus.REQUIRES_PAYMENT);
  });

  it('cancels an unpaid order without a refund', async () => {
    for (const status of ['requires_payment_method', 'canceled']) {
      const { service, gateway, order } = setup(status);
      await service.refundOrder(null, order);
      expect(gateway.refundPaymentIntent).not.toHaveBeenCalled();
      expect(order.paymentStatus).toBe(OrderPaymentStatus.CANCELLED);
    }
  });

  it('reuses the stored PaymentIntent instead of creating a second one', async () => {
    const { service, gateway, order } = setup('requires_payment_method');
    const sheet = await service.preparePayment(order, requester);
    expect(sheet.paymentIntentClientSecret).toBe('secret');
    expect(gateway.createPaymentIntent).not.toHaveBeenCalled();
  });

  it('marks the order paid when Stripe has the money but the webhook was lost', async () => {
    const { service, order } = setup('succeeded');
    await expect(service.preparePayment(order, requester)).rejects.toThrow('already paid');
    expect(order.paymentStatus).toBe(OrderPaymentStatus.PAID);
  });
});
