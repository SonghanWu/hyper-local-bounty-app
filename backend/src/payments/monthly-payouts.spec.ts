import { PaymentsService } from './payments.service';
import { FakeStripeGateway } from './stripe-gateway';
import { Order, OrderPaymentStatus, OrderStatus } from '../orders/order.entity';

const ORDER_ID = '7d7c1f4e-2b1a-4c2e-9a51-3f0f6d9c2a10';

function setup(helpers: Array<{ id: string; stripeAccountId: string }>, env: Record<string, string> = {}) {
  const gateway = new FakeStripeGateway();
  const query: any = {
    where: () => query,
    andWhere: () => query,
    getMany: async () => helpers.map((h) => ({ ...h, stripePayoutsEnabled: true })),
  };
  const repo = {
    createQueryBuilder: () => query,
    findOne: async ({ where }) => helpers.find((h) => h.id === where.id),
  };
  const config = { PAYMENTS_MODE: 'stripe', ...env };
  const service = new PaymentsService(
    { get: (key: string) => config[key] } as any,
    { getRepository: () => repo } as any,
  );
  (service as any).gateway = gateway;
  const manager = { getRepository: () => repo } as any;
  return { service, gateway, manager };
}

describe('Monthly helper payouts', () => {
  it('pays out balances of at least $25 and rolls smaller ones over', async () => {
    const { service, gateway } = setup([
      { id: 'h1', stripeAccountId: 'acct_big' },
      { id: 'h2', stripeAccountId: 'acct_small' },
    ]);
    gateway.balances.set('acct_big', 6300);
    gateway.balances.set('acct_small', 2499);

    expect(await service.payOutHelpers(new Date('2027-01-01T05:00:00Z'))).toEqual({ paid: 1, failed: 0, errors: [] });
    expect(gateway.payouts).toMatchObject([{ accountId: 'acct_big', amount: 6300 }]);
    expect(gateway.balances.get('acct_small')).toBe(2499);
  });

  it('pays each helper once per month even if the sweep runs again', async () => {
    const { service, gateway } = setup([{ id: 'h1', stripeAccountId: 'acct_1' }]);
    gateway.balances.set('acct_1', 8000);
    const day = new Date('2027-02-01T00:10:00Z');
    await service.payOutHelpers(day);
    await service.payOutHelpers(day);
    expect(gateway.payouts).toHaveLength(1);
  });

  it('honours MIN_PAYOUT_USD', async () => {
    const { service, gateway } = setup([{ id: 'h1', stripeAccountId: 'acct_1' }], { MIN_PAYOUT_USD: '20' });
    gateway.balances.set('acct_1', 2500);
    expect((await service.payOutHelpers()).paid).toBe(1);
  });
});

describe('Reward limits', () => {
  it('accepts $10 to $200 only', () => {
    const { service } = setup([]);
    expect(() => service.assertRewardAllowed(9.99)).toThrow('minimum reward is $10.00');
    expect(() => service.assertRewardAllowed(200.01)).toThrow('maximum reward is $200.00');
    expect(() => service.assertRewardAllowed(10)).not.toThrow();
    expect(() => service.assertRewardAllowed(200)).not.toThrow();
  });
});

describe('Chargebacks after the helper was paid', () => {
  const paidOutOrder = () =>
    ({
      id: ORDER_ID,
      helperId: 'h1',
      status: OrderStatus.COMPLETED,
      paymentStatus: OrderPaymentStatus.PAID_OUT,
      stripeTransferId: 'tr_1',
      stripeTransferReversalId: null,
      rewardAmount: 20,
    }) as Order;

  it('takes the transfer back once, then pays again with a new idempotency key', async () => {
    const { service, gateway, manager } = setup([{ id: 'h1', stripeAccountId: 'acct_1' }]);
    const order = paidOutOrder();

    expect(await service.reverseHelperTransfer(order)).toBe(true);
    expect(await service.reverseHelperTransfer(order)).toBe(false);
    expect(gateway.reversals).toMatchObject([{ transferId: 'tr_1', orderId: ORDER_ID }]);

    await service.repayHelperAfterReversal(manager, order);
    expect(order.stripeTransferReversalId).toBeNull();
    expect(order.stripeTransferId).not.toBe('tr_1');
    expect(gateway.transfers).toMatchObject([{ amount: 1700, destination: 'acct_1', orderId: ORDER_ID }]);
  });

  it('reports failure instead of throwing when Stripe refuses the reversal', async () => {
    const { service, gateway } = setup([]);
    jest
      .spyOn(gateway, 'reverseTransfer')
      .mockRejectedValue(Object.assign(new Error('insufficient funds'), { type: 'StripeInvalidRequestError' }));
    const order = paidOutOrder();
    expect(await service.reverseHelperTransfer(order)).toBe(false);
    expect(order.stripeTransferReversalId).toBeNull();
  });

  it('throws on a temporary Stripe error so the webhook is retried', async () => {
    const { service, gateway } = setup([]);
    jest
      .spyOn(gateway, 'reverseTransfer')
      .mockRejectedValue(Object.assign(new Error('timeout'), { type: 'StripeConnectionError' }));
    await expect(service.reverseHelperTransfer(paidOutOrder())).rejects.toThrow('timeout');
  });
});
