import {
  Controller,
  Post,
  Get,
  Put,
  Body,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from '@nestjs/common';
import { CancelAnswer, OrdersService } from './orders.service';
import { OrderStatus } from './order.entity';
import { CreateOrderDto } from './dto/create-order.dto';
import { UpdateOrderDto } from './dto/update-order.dto';
import { AcceptOrderDto } from './dto/accept-order.dto';
import { CompleteOrderDto } from './dto/complete-order.dto';
import { CancelOrderDto } from './dto/cancel-order.dto';
import { NearbyOrdersDto } from './dto/nearby-orders.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { EmailVerifiedGuard } from '../auth/guards/email-verified.guard';
import { RateLimitService } from '../redis/rate-limit.service';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { User } from '../users/user.entity';

@Controller('orders')
@UseGuards(JwtAuthGuard)
export class OrdersController {
  constructor(
    private readonly ordersService: OrdersService,
    private readonly rateLimit: RateLimitService,
  ) {}

  @Post()
  @UseGuards(EmailVerifiedGuard)
  async createOrder(
    @CurrentUser() user: User,
    @Body() createOrderDto: CreateOrderDto,
  ) {
    await this.rateLimit.countRequest('create-order', user.id, 30, {
      refusal: 'You have posted many gigs in a short time. Try again in 15 minutes.',
    });
    const order = await this.ordersService.createOrder(user.id, createOrderDto);
    return {
      success: true,
      order,
    };
  }

  @Get('nearby')
  async findNearbyOrders(
    @Query() nearbyOrdersDto: NearbyOrdersDto,
    @CurrentUser() user: User,
  ) {
    const orders = await this.ordersService.findNearbyOrders(
      nearbyOrdersDto,
      user.id,
    );
    return {
      success: true,
      count: orders.length,
      orders,
    };
  }

  @Get('my-orders')
  async getMyOrders(@CurrentUser() user: User) {
    const orders = await this.ordersService.findOrdersByUser(user.id);
    return {
      success: true,
      count: orders.length,
      orders,
    };
  }

  @Get(':id')
  async getOrderById(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: User) {
    const order = await this.ordersService.findOrderForViewer(id, user.id);
    return {
      success: true,
      order,
    };
  }

  @Post(':id/accept')
  @UseGuards(EmailVerifiedGuard)
  async acceptOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: User,
    @Body() seen: AcceptOrderDto,
  ) {
    const order = await this.ordersService.acceptOrder(id, user.id, seen);
    return {
      success: true,
      message: 'Gig accepted',
      order,
    };
  }

  @Post(':id/complete')
  async completeOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: User,
    @Body() seen: CompleteOrderDto,
  ) {
    const order = await this.ordersService.completeOrder(id, user.id, seen.helperId);
    return {
      success: true,
      message: 'Gig completed',
      order,
    };
  }

  @Post(':id/cancel')
  async cancelOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: User,
    @Body() seen: CancelOrderDto,
  ) {
    const order = await this.ordersService.cancelOrder(id, user.id, { expected: seen.outcome });
    return {
      success: true,
      message:
        order.status === OrderStatus.ACCEPTED
          ? 'Cancellation requested. Your helper has 48 hours to respond.'
          : 'Gig cancelled',
      order,
    };
  }

  /** The helper says the work is done; starts the automatic payment clock. */
  @Post(':id/mark-done')
  async markDone(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: User) {
    return { success: true, order: await this.ordersService.markDone(id, user.id) };
  }

  /** The requester says the work wasn't done; stops the automatic payment. */
  @Post(':id/dispute')
  async dispute(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: User, @Body() seen: CompleteOrderDto) {
    return { success: true, order: await this.ordersService.disputeOrder(id, user.id, seen.helperId) };
  }

  /** The helper agrees to (or refuses) the requester's cancellation. */
  @Post(':id/cancel-request/:answer')
  async answerCancelRequest(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('answer', new ParseEnumPipe(CancelAnswer)) answer: CancelAnswer,
    @CurrentUser() user: User,
  ) {
    const order = await this.ordersService.answerCancelRequest(id, user.id, answer);
    return { success: true, order };
  }

  @Put(':id')
  async updateOrder(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: User,
    @Body() updateOrderDto: UpdateOrderDto,
  ) {
    const order = await this.ordersService.updateOrder(id, user.id, updateOrderDto);
    return {
      success: true,
      message: 'Gig updated',
      order,
    };
  }
}
