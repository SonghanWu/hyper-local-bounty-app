import {
  Controller,
  Get,
  Headers,
  HttpCode,
  NotFoundException,
  ForbiddenException,
  Param,
  ParseUUIDPipe,
  Post,
  RawBodyRequest,
  Req,
  Request,
  UseGuards,
} from '@nestjs/common';
import { Request as ExpressRequest } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { PaymentsService } from './payments.service';
import { DataSource } from 'typeorm';
import { Order } from '../orders/order.entity';
import { demoGroupOf } from '../orders/review-demo';

// Demo accounts (App Review and shared testers) never earn real money, so they
// have no Stripe account. Their wallet shows payouts as ready, as a real
// helper's would, and setting up payouts explains why it isn't possible.
const DEMO_PAYOUTS = 'This is a demo account, so it isn’t connected to real payouts. Real accounts set up payouts with Stripe.';

@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly dataSource: DataSource,
  ) {}

  /** GET /payments/config — what the app needs to show the right UI */
  @Get('config')
  config() {
    return {
      enabled: this.payments.enabled,
      publishableKey: this.payments.enabled ? this.payments.publishableKey ?? null : null,
      platformFeePercentage: this.payments.feePercentage,
      minRewardUsd: this.payments.minRewardCents / 100,
      maxRewardUsd: this.payments.maxRewardCents / 100,
      minPayoutUsd: this.payments.minPayoutCents / 100,
    };
  }

  /** POST /payments/orders/:id/payment-sheet — PaymentSheet params for an unpaid order */
  @Post('orders/:id/payment-sheet')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  async paymentSheet(@Request() req, @Param('id', ParseUUIDPipe) id: string) {
    const order = await this.dataSource.getRepository(Order).findOne({ where: { id } });
    if (!order || order.requesterId !== req.user.id) throw new NotFoundException('This gig is no longer available');
    return { success: true, ...(await this.payments.preparePayment(order, req.user)) };
  }

  /** POST /payments/connect/onboard — Stripe Express onboarding link */
  @Post('connect/onboard')
  @HttpCode(200)
  @UseGuards(JwtAuthGuard)
  async onboard(@Request() req) {
    if (demoGroupOf(req.user.email)) throw new ForbiddenException(DEMO_PAYOUTS);
    return { success: true, url: await this.payments.startOnboarding(req.user) };
  }

  /** GET /payments/connect/status */
  @Get('connect/status')
  @UseGuards(JwtAuthGuard)
  async status(@Request() req) {
    if (demoGroupOf(req.user.email)) {
      return { success: true, connected: true, payoutsEnabled: true, detailsSubmitted: true, demo: true };
    }
    return { success: true, ...(await this.payments.refreshPayoutStatus(req.user)) };
  }

  /** POST /payments/webhook — Stripe events (signature-verified) */
  @Post('webhook')
  @HttpCode(200)
  async webhook(
    @Req() req: RawBodyRequest<ExpressRequest>,
    @Headers('stripe-signature') signature: string,
  ) {
    const raw = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
    return this.payments.handleWebhook(raw, signature);
  }
}
