import { existsSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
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

  it('starts with exactly the settings of the production task definition', () => {
    const task = require('../../../ecs/task-definition.json').containerDefinitions[0];
    const env: Record<string, string> = {};
    for (const { name, value } of task.environment) env[name] = value;
    // Secrets have no value here: any text stands for it
    for (const { name } of task.secrets) env[name] = 'x';
    const service = start(env);
    expect(service.enabled).toBe(true);
    expect((service as any).gateway).toBeInstanceOf(StripeGateway);
  });

  it('sends helpers back from Stripe to pages that the website has', () => {
    const { onboardingReturnUrl, onboardingRefreshUrl } = start(LIVE) as any;
    expect([onboardingReturnUrl, onboardingRefreshUrl]).toEqual(['https://pin-gig.com/payouts/done', 'https://pin-gig.com/payouts/retry']);
    for (const url of [onboardingReturnUrl, onboardingRefreshUrl]) {
      expect(existsSync(join(__dirname, '../../../website', `${new URL(url).pathname}.html`))).toBe(true);
    }
  });

  it.each(['strpe', 'Stripe', 'stripe ', ''])('refuses PAYMENTS_MODE="%s"', (mode) => {
    expect(() => start({ ...LIVE, PAYMENTS_MODE: mode })).toThrow('PAYMENTS_MODE=');
  });

  it('keeps virtual mode when PAYMENTS_MODE is not set', () => {
    expect(start({ NODE_ENV: 'production' }).enabled).toBe(false);
  });

  it('only warns without STRIPE_CONNECT_WEBHOOK_SECRET', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    expect(start(LIVE).enabled).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('STRIPE_CONNECT_WEBHOOK_SECRET'));
    warn.mockRestore();
  });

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
