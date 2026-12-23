import { PaymentsService } from './payments.service';
import { StripeGateway } from './stripe-gateway';

/** A wrong setting here would give work away for free or accept forged payments. */
const LIVE = {
  NODE_ENV: 'production',
  PAYMENTS_MODE: 'stripe',
  STRIPE_SECRET_KEY: 'rk_live_x',
  STRIPE_WEBHOOK_SECRET: 'whsec_x',
  STRIPE_PUBLISHABLE_KEY: 'pk_live_x',
};

function start(env: Record<string, string>) {
  const service = new PaymentsService({ get: (key: string) => env[key] } as any, {} as any);
  service.onModuleInit();
  return service;
}

describe('Payment settings', () => {
  it('uses real Stripe in production even if STRIPE_FAKE is set', () => {
    const service = start({ ...LIVE, STRIPE_FAKE: 'true' });
    expect(service.fakeGateway).toBeNull();
    expect((service as any).gateway).toBeInstanceOf(StripeGateway);
  });

  it.each(['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'STRIPE_PUBLISHABLE_KEY'])(
    'refuses to start without %s',
    (name) => {
      expect(() => start({ ...LIVE, [name]: undefined })).toThrow('PAYMENTS_MODE=stripe needs');
    },
  );

  it('refuses unsigned webhooks in production', async () => {
    const forged = { type: 'payment_intent.succeeded', data: { object: { id: 'pi_1' } } };
    await expect(start(LIVE).handleWebhook(Buffer.from(JSON.stringify(forged)), undefined)).rejects.toThrow(
      'signature verification failed',
    );
  });

  it('refuses webhooks when payments are off', async () => {
    await expect(start({}).handleWebhook(Buffer.from('{}'), undefined)).rejects.toThrow('not enabled');
  });

  it('splits every allowed reward into whole cents that add up', () => {
    const service = start(LIVE);
    for (let cents = service.minRewardCents; cents <= service.maxRewardCents; cents++) {
      const fee = service.feeCents(cents);
      if (!Number.isInteger(fee) || Math.abs(fee - cents * 0.15) > 0.5 + 1e-9) {
        throw new Error(`Wrong fee for ${cents} cents: ${fee}`);
      }
    }
  });
});
