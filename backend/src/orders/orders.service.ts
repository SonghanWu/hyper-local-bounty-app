import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager } from 'typeorm';
import { Order, OrderPaymentStatus, OrderStatus } from './order.entity';
import { CreateOrderDto } from './dto/create-order.dto';
import { UpdateOrderDto } from './dto/update-order.dto';
import { NearbyOrdersDto } from './dto/nearby-orders.dto';
import { LocationGateway } from '../location/location.gateway';
import {
  WalletService,
  DEFAULT_PLATFORM_FEE_PERCENTAGE,
  toCents,
} from '../wallet/wallet.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ModerationService } from '../moderation/moderation.service';
import { SafetyService, BLOCKED_USER_IDS_SQL } from '../safety/safety.service';
import { UsersService } from '../users/users.service';
import { PaymentsService } from '../payments/payments.service';

@Injectable()
export class OrdersService {
  constructor(
    @InjectRepository(Order)
    private ordersRepository: Repository<Order>,
    private dataSource: DataSource,
    private locationGateway: LocationGateway,
    private walletService: WalletService,
    private notificationsService: NotificationsService,
    private moderationService: ModerationService,
    private safetyService: SafetyService,
    private paymentsService: PaymentsService,
    private usersService: UsersService,
  ) {
    // A Stripe-paid order becomes visible only once the payment succeeds,
    // so that is when nearby helpers get notified.
    this.paymentsService.onOrderPaid = (order) => this.notifyNearbyHelpers(order);
  }

  private async notifyNearbyHelpers(order: Order): Promise<void> {
    await this.notificationsService.sendNewOrderNotification(
      order.id,
      order.title,
      order.rewardAmount,
      { latitude: order.latitude, longitude: order.longitude },
      order.requesterId, // Don't notify the requester
    );
  }

  async createOrder(
    userId: string,
    createOrderDto: CreateOrderDto,
  ): Promise<Order> {
    this.moderationService.assertClean(createOrderDto.title, createOrderDto.description);

    if (this.paymentsService.enabled) {
      // Real money: the order waits for the requester's card payment and is
      // hidden from helpers until Stripe confirms it (see PaymentsService).
      this.paymentsService.assertRewardAllowed(createOrderDto.rewardAmount);
      return this.dataSource.transaction(async (manager) => {
        await this.usersService.lockActiveUser(manager, userId);
        return manager.save(
          Order,
          manager.create(Order, {
            ...createOrderDto,
            requesterId: userId,
            status: OrderStatus.PENDING,
            escrowedAmount: 0,
            paymentStatus: OrderPaymentStatus.REQUIRES_PAYMENT,
          }),
        );
      });
    }

    // Create the order and hold its reward in escrow atomically, so a
    // requester can never post more rewards than they can actually pay.
    const savedOrder = await this.dataSource.transaction(async (manager) => {
      await this.usersService.lockActiveUser(manager, userId);
      const order = await manager.save(
        Order,
        manager.create(Order, {
          ...createOrderDto,
          requesterId: userId,
          status: OrderStatus.PENDING,
          escrowedAmount: 0,
        }),
      );

      try {
        await this.walletService.holdEscrow(
          manager,
          userId,
          createOrderDto.rewardAmount,
          order.id,
        );
      } catch (error) {
        if (error instanceof BadRequestException && /Insufficient balance/.test(error.message)) {
          throw new BadRequestException(
            `Insufficient balance to post this order. ${error.message.replace('Insufficient balance. ', '')}`,
          );
        }
        throw error;
      }

      order.escrowedAmount = createOrderDto.rewardAmount;
      return manager.save(Order, order);
    });

    // Send push notifications to nearby users (async, non-blocking)
    this.notifyNearbyHelpers(savedOrder)
      .catch((error) => {
        console.error('Failed to send new order notifications:', error);
        // Don't throw error - notification failure shouldn't block order creation
      });

    return savedOrder;
  }

  async findNearbyOrders(
    nearbyOrdersDto: NearbyOrdersDto,
    userId: string,
  ): Promise<Array<Order & { distance: number }>> {
    const { latitude, longitude, radius = 1000 } = nearbyOrdersDto;

    // Use PostGIS to calculate distance
    // ST_Distance calculates distance in meters when using geography type
    // ST_MakePoint(longitude, latitude) - note the order!
    const orders = await this.ordersRepository
      .createQueryBuilder('order')
      .select([
        'order.id',
        'order.title',
        'order.description',
        'order.rewardAmount',
        'order.status',
        'order.latitude',
        'order.longitude',
        'order.createdAt',
        'order.requesterId',
      ])
      .addSelect(
        `ST_Distance(
          ST_MakePoint(order.longitude, order.latitude)::geography,
          ST_MakePoint(:longitude, :latitude)::geography
        )`,
        'distance',
      )
      .where('order.status = :status', { status: OrderStatus.PENDING })
      .andWhere('order.paymentStatus IN (:...visiblePaymentStatuses)', {
        visiblePaymentStatuses: [OrderPaymentStatus.NOT_REQUIRED, OrderPaymentStatus.PAID],
      })
      .andWhere('order.requesterId != :userId', { userId })
      .andWhere(`order.requesterId NOT IN ${BLOCKED_USER_IDS_SQL}`, { blockUserId: userId })
      .andWhere(
        `ST_DWithin(
          ST_MakePoint(order.longitude, order.latitude)::geography,
          ST_MakePoint(:longitude, :latitude)::geography,
          :radius
        )`,
      )
      .setParameters({ latitude, longitude, radius })
      .orderBy('distance', 'ASC')
      .getRawAndEntities();

    // Combine raw distance data with entities
    return orders.entities.map((order, index) => ({
      ...order,
      distance: parseFloat(orders.raw[index].distance),
    }));
  }

  async findOrderById(orderId: string): Promise<Order> {
    const order = await this.ordersRepository.findOne({
      where: { id: orderId },
      relations: ['requester', 'helper'],
    });

    if (!order) {
      throw new NotFoundException(`Order with ID ${orderId} not found`);
    }

    return order;
  }

  /**
   * An order as seen by one user. The two people involved always see it.
   * Anyone else sees it only while it is up for grabs, matching what
   * findNearbyOrders lists; otherwise it looks like it doesn't exist.
   */
  async findOrderForViewer(orderId: string, viewerId: string): Promise<Order> {
    const order = await this.findOrderById(orderId);
    if (order.requesterId === viewerId || order.helperId === viewerId) return order;

    const isOpen =
      order.status === OrderStatus.PENDING &&
      (order.paymentStatus === OrderPaymentStatus.NOT_REQUIRED ||
        order.paymentStatus === OrderPaymentStatus.PAID);
    if (!isOpen || (await this.safetyService.isBlockedEitherWay(order.requesterId, viewerId))) {
      throw new NotFoundException('This order is no longer available');
    }
    return order;
  }

  async findOrdersByUser(userId: string): Promise<Order[]> {
    return await this.ordersRepository.find({
      where: [{ requesterId: userId }, { helperId: userId }],
      relations: ['requester', 'helper'],
      order: { createdAt: 'DESC' },
    });
  }

  async acceptOrder(orderId: string, helperId: string): Promise<Order> {
    // Use transaction with SELECT FOR UPDATE to prevent race condition
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      // Lock the row for update (other transactions will wait)
      const order = await queryRunner.manager
        .createQueryBuilder(Order, 'order')
        .setLock('pessimistic_write') // SELECT FOR UPDATE
        .where('order.id = :orderId', { orderId })
        .getOne();

      if (!order) {
        throw new NotFoundException(`Order with ID ${orderId} not found`);
      }

      // Validate order status
      if (order.status !== OrderStatus.PENDING) {
        throw new BadRequestException(
          `Order is already ${order.status.toLowerCase()}. Only PENDING orders can be accepted.`,
        );
      }

      // Validate user is not accepting their own order
      if (order.requesterId === helperId) {
        throw new BadRequestException('You cannot accept your own order');
      }

      if (await this.safetyService.isBlockedEitherWay(order.requesterId, helperId, queryRunner.manager)) {
        throw new BadRequestException('You cannot accept this order');
      }

      await this.usersService.lockActiveUser(queryRunner.manager, helperId);

      // Check if user already has the order
      if (order.helperId === helperId) {
        throw new BadRequestException('You have already accepted this order');
      }

      if (order.paymentStatus === OrderPaymentStatus.PAID) {
        await this.paymentsService.assertCanReceivePayouts(helperId, queryRunner.manager);
      } else if (order.paymentStatus !== OrderPaymentStatus.NOT_REQUIRED) {
        throw new BadRequestException('This order has not been paid yet');
      }

      // Update order status
      order.status = OrderStatus.ACCEPTED;
      order.helperId = helperId;
      // Database time, so it compares correctly with chat_messages.createdAt
      order.acceptedAt = (() => 'CURRENT_TIMESTAMP') as any;

      await queryRunner.manager.save(order);
      await queryRunner.commitTransaction();

      // Load relations for response
      const updatedOrder = await this.ordersRepository.findOne({
        where: { id: orderId },
        relations: ['requester', 'helper'],
      });

      // Send WebSocket notification to requester
      this.locationGateway.sendOrderAcceptedNotification(order.requesterId, {
        orderId: updatedOrder.id,
        title: updatedOrder.title,
        helperName: updatedOrder.helper.name,
        helperId: updatedOrder.helperId,
        message: `Your order "${updatedOrder.title}" has been accepted!`,
      });

      return updatedOrder;
    } catch (error) {
      await queryRunner.rollbackTransaction();
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async completeOrder(orderId: string, userId: string): Promise<Order> {
    // Lock the order row so two concurrent "complete" requests cannot both
    // pay the helper, and do the payment and the status change in ONE DB
    // transaction so money never moves without the order being COMPLETED.
    await this.dataSource.transaction(async (manager) => {
      const order = await this.lockOrder(manager, orderId);

      // Only requester can mark order as completed
      if (order.requesterId !== userId) {
        throw new BadRequestException('Only the requester can mark this order as completed');
      }

      // Order must be ACCEPTED to be completed
      if (order.status !== OrderStatus.ACCEPTED) {
        throw new BadRequestException(
          `Order must be ACCEPTED to be completed. Current status: ${order.status}`,
        );
      }

      if (order.paymentStatus === OrderPaymentStatus.PAID) {
        // Real money: transfer reward minus fee to the helper's Stripe account.
        const { netCents } = await this.paymentsService.payoutOrder(manager, order);
        console.log(`💸 Stripe payout for order ${orderId}: $${(netCents / 100).toFixed(2)} to helper`);
      } else try {
        const escrowCents = toCents(order.escrowedAmount ?? 0);
        const result = escrowCents > 0
          ? await this.walletService.releaseEscrow(
              manager,
              order.helperId,
              order.escrowedAmount,
              order.id,
              DEFAULT_PLATFORM_FEE_PERCENTAGE,
            )
          : // Legacy order posted before escrow existed: pay from balance
            await this.walletService.transferWithManager(
              manager,
              order.requesterId,
              order.helperId,
              order.rewardAmount,
              order.id,
              DEFAULT_PLATFORM_FEE_PERCENTAGE,
            );

        console.log(
          `💰 Payment completed for order ${orderId}: ${order.rewardAmount} (${result.netAmount} after fee)`,
        );
      } catch (error) {
        throw new BadRequestException(
          `Payment failed: ${error.message}. Order cannot be completed.`,
        );
      }

      order.status = OrderStatus.COMPLETED;
      order.completedAt = new Date();
      order.escrowedAmount = 0;
      await manager.save(Order, order);
    });

    const order = await this.findOrderById(orderId);

    // Send WebSocket notification to helper
    this.locationGateway.sendOrderAcceptedNotification(order.helperId, {
      orderId: order.id,
      title: order.title,
      status: 'COMPLETED',
      message: `Order "${order.title}" has been marked as completed!`,
    });

    return order;
  }

  async updateOrder(
    orderId: string,
    userId: string,
    updateOrderDto: UpdateOrderDto,
  ): Promise<Order> {
    this.moderationService.assertClean(updateOrderDto.title, updateOrderDto.description);

    await this.dataSource.transaction(async (manager) => {
      const order = await this.lockOrder(manager, orderId);

      // Only requester can edit order
      if (order.requesterId !== userId) {
        throw new BadRequestException('Only the requester can edit this order');
      }

      // Only PENDING or CANCELLED orders can be edited
      if (order.status !== OrderStatus.PENDING && order.status !== OrderStatus.CANCELLED) {
        throw new BadRequestException(
          `Cannot edit order with status ${order.status}. Only PENDING or CANCELLED orders can be edited.`,
        );
      }

      const wasCancelled = order.status === OrderStatus.CANCELLED;

      if (order.paymentStatus !== OrderPaymentStatus.NOT_REQUIRED) {
        // A card payment is fixed: the reward can't change and a cancelled
        // (refunded) order can't be reopened. Post a new order instead.
        if (wasCancelled) {
          throw new BadRequestException('A cancelled paid order cannot be reopened. Post a new order instead.');
        }
        if (
          updateOrderDto.rewardAmount !== undefined &&
          toCents(updateOrderDto.rewardAmount) !== toCents(order.rewardAmount)
        ) {
          throw new BadRequestException('The reward of a paid order cannot be changed');
        }
        if (updateOrderDto.title !== undefined) order.title = updateOrderDto.title;
        if (updateOrderDto.description !== undefined) order.description = updateOrderDto.description;
        await manager.save(Order, order);
        return;
      }
      const newReward = updateOrderDto.rewardAmount !== undefined
        ? updateOrderDto.rewardAmount
        : order.rewardAmount;

      if (toCents(newReward) <= 0) {
        throw new BadRequestException('Reward amount must be greater than 0');
      }

      // Keep the escrow equal to the reward. A cancelled order has been
      // refunded, so reactivating it holds the full reward again.
      // Legacy PENDING orders (escrow 0) start being escrowed here too.
      const heldCents = wasCancelled ? 0 : toCents(order.escrowedAmount ?? 0);
      const diffCents = toCents(newReward) - heldCents;

      if (diffCents > 0) {
        await this.walletService.holdEscrow(manager, userId, diffCents / 100, order.id);
      } else if (diffCents < 0) {
        await this.walletService.refundEscrow(
          manager,
          userId,
          -diffCents / 100,
          order.id,
          `Reward lowered for order "${order.title}"`,
        );
      }

      if (wasCancelled) {
        order.status = OrderStatus.PENDING;
      }
      if (updateOrderDto.title !== undefined) {
        order.title = updateOrderDto.title;
      }
      if (updateOrderDto.description !== undefined) {
        order.description = updateOrderDto.description;
      }
      order.rewardAmount = newReward;
      order.escrowedAmount = newReward;

      await manager.save(Order, order);
    });

    return this.findOrderById(orderId);
  }

  async cancelOrder(orderId: string, userId: string): Promise<Order> {
    let notify: { to: string; payload: any } | null = null;

    await this.dataSource.transaction(async (manager) => {
      const order = await this.lockOrder(manager, orderId);

      // Both requester and helper can cancel
      if (order.requesterId !== userId && order.helperId !== userId) {
        throw new BadRequestException('Only the requester or helper can cancel this order');
      }

      // Cannot cancel completed orders
      if (order.status === OrderStatus.COMPLETED) {
        throw new BadRequestException('Cannot cancel a completed order');
      }

      // Already cancelled by requester
      if (order.status === OrderStatus.CANCELLED) {
        throw new BadRequestException('Order is already cancelled');
      }

      const isRequester = order.requesterId === userId;

      if (isRequester) {
        // Requester cancel: refund the held reward, mark as CANCELLED
        const escrowCents = toCents(order.escrowedAmount ?? 0);
        if (order.paymentStatus !== OrderPaymentStatus.NOT_REQUIRED) {
          await this.paymentsService.refundOrder(manager, order);
        } else if (escrowCents > 0) {
          await this.walletService.refundEscrow(
            manager,
            order.requesterId,
            order.escrowedAmount,
            order.id,
            `Refund for cancelled order "${order.title}"`,
          );
        }
        const previousHelperId = order.helperId;
        order.status = OrderStatus.CANCELLED;
        order.escrowedAmount = 0;
        await manager.save(Order, order);

        if (previousHelperId) {
          notify = {
            to: previousHelperId,
            payload: {
              orderId: order.id,
              title: order.title,
              status: 'CANCELLED',
              message: `Order "${order.title}" has been cancelled by requester`,
            },
          };
        }
      } else {
        // Helper cancel: return to PENDING (escrow stays held)
        if (order.status === OrderStatus.PENDING) {
          throw new BadRequestException('Order is not accepted yet');
        }

        order.status = OrderStatus.PENDING;
        order.helperId = null;
        order.acceptedAt = null;
        await manager.save(Order, order);

        notify = {
          to: order.requesterId,
          payload: {
            orderId: order.id,
            title: order.title,
            status: 'PENDING',
            message: `Helper has withdrawn from order "${order.title}". Order is now available again.`,
          },
        };
      }
    });

    if (notify) {
      this.locationGateway.sendOrderAcceptedNotification(notify.to, notify.payload);
    }

    return this.findOrderById(orderId);
  }

  /**
   * SELECT ... FOR UPDATE on an order inside the given transaction.
   */
  private async lockOrder(manager: EntityManager, orderId: string): Promise<Order> {
    const order = await manager
      .createQueryBuilder(Order, 'order')
      .setLock('pessimistic_write')
      .where('order.id = :orderId', { orderId })
      .getOne();

    if (!order) {
      throw new NotFoundException(`Order with ID ${orderId} not found`);
    }
    return order;
  }

}
