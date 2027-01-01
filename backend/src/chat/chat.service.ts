import { beforeLeaving } from '../common/before-leaving';
import { Injectable, NotFoundException, ForbiddenException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { isUUID } from 'class-validator';
import { ChatMessage } from './chat-message.entity';
import { Order, OrderStatus } from '../orders/order.entity';
import { User } from '../users/user.entity';
import { ModerationService } from '../moderation/moderation.service';
import { NotificationsService } from '../notifications/notifications.service';
import { SafetyService } from '../safety/safety.service';

/** Messages sent to the app when a chat opens. */
const MAX_HISTORY = 2000;

/** The person a message was written to is not in the gig any more. */
export class RecipientGone extends BadRequestException {
  constructor() {
    super('The person you wrote this to is no longer in this gig, so it was not sent.');
  }
}

@Injectable()
export class ChatService {
  constructor(
    @InjectRepository(ChatMessage)
    private chatMessagesRepository: Repository<ChatMessage>,
    @InjectRepository(Order)
    private ordersRepository: Repository<Order>,
    private moderationService: ModerationService,
    private safetyService: SafetyService,
    private notificationsService: NotificationsService,
  ) {}

  findSent(id: string, orderId: string, senderId: string): Promise<ChatMessage | null> {
    return this.chatMessagesRepository.findOneBy({ id, orderId, senderId });
  }

  /**
   * Save a chat message to the database
   */
  async saveMessage(
    orderId: string,
    senderId: string,
    message: string,
    id?: string,
    to?: string,
  ): Promise<ChatMessage> {
    // Sent again because our answer got lost: it is in the chat, whatever happened to the gig since
    const earlier = id && (await this.findSent(id, orderId, senderId));
    if (earlier) return earlier;

    // Verify order exists
    const order = await this.ordersRepository.findOne({
      where: { id: orderId },
    });

    if (!order) {
      throw new NotFoundException('This gig was not found.');
    }

    // Verify sender is either the requester or helper
    if (senderId !== order.requesterId && senderId !== order.helperId) {
      throw new ForbiddenException(
        'You can only send messages in gigs you are involved in',
      );
    }

    const otherUserId = senderId === order.requesterId ? order.helperId : order.requesterId;
    if (!otherUserId) {
      throw new BadRequestException('Nobody is helping with this gig right now, so there is no one to read this.');
    }
    if (to && to !== otherUserId) throw new RecipientGone();
    if (await this.safetyService.isBlockedEitherWay(senderId, otherUserId)) {
      throw new ForbiddenException('You cannot message this user');
    }
    const { manager } = this.ordersRepository;
    // On a connection from before
    if (await manager.existsBy(User, { id: senderId, suspendedAt: Not(IsNull()) })) {
      throw new ForbiddenException('This account is suspended. Questions: team@pin-gig.com.');
    }
    if (await manager.existsBy(User, { id: otherUserId, deletedAt: Not(IsNull()) })) {
      throw new BadRequestException("They deleted their account, so they can't get messages any more.");
    }

    if (order.status === OrderStatus.CANCELLED) {
      throw new BadRequestException('This gig was cancelled, so its chat is closed.');
    }

    this.moderationService.assertClean(message);

    try {
      const chatMessage = await manager.transaction(async (tx) => {
        // All of this may have changed since we looked: hold it still while saving. The sender before the gig, as whoever changes both does
        await this.safetyService.holdBlocks(tx, senderId, otherUserId);
        const sender = await tx.findOne(User, { where: { id: senderId }, lock: { mode: 'for_key_share' } });
        const now = await tx.findOne(Order, { where: { id: orderId }, lock: { mode: 'pessimistic_read' } });
        if (now.helperId !== order.helperId) {
          if (senderId === order.requesterId) throw new RecipientGone();
          throw new ForbiddenException('You can only send messages in gigs you are involved in');
        }
        if (now.status === OrderStatus.CANCELLED) {
          throw new BadRequestException('This gig was cancelled, so its chat is closed.');
        }
        if (await this.safetyService.isBlockedEitherWay(senderId, otherUserId, tx)) {
          throw new ForbiddenException('You cannot message this user');
        }
        if (sender.suspendedAt) {
          throw new ForbiddenException('This account is suspended. Questions: team@pin-gig.com.');
        }
        // After the gig: paying out locks the gig first, then the helper
        const reader = await tx.findOne(User, { where: { id: otherUserId }, lock: { mode: 'for_key_share' } });
        if (reader.deletedAt) {
          throw new BadRequestException("They deleted their account, so they can't get messages any more.");
        }
        if (reader.suspendedAt) {
          throw new BadRequestException("They can't use PinGig right now, so they would not see this message.");
        }
        // An id of null would be written as such
        const created = tx.create(ChatMessage, { id: id ?? undefined, orderId, senderId, message });
        // Not save(), which would overwrite a message that has this id
        await tx.insert(ChatMessage, created);
        return created;
      });
      void beforeLeaving(this.tellReader(order, senderId, otherUserId));
      return chatMessage;
    } catch (error) {
      if (error.code !== '23505') throw error;
      const earlier = await this.chatMessagesRepository.findOneBy({ id, orderId, senderId });
      if (!earlier) throw new BadRequestException('Invalid message');
      return earlier;
    }
  }

  /**
   * Whether they have the chat open is for the app to know: a phone that was
   * just put away still looks connected here. Without the words, which would
   * show on a locked screen.
   */
  private async tellReader(order: Order, senderId: string, readerId: string): Promise<void> {
    try {
      const sender = await this.ordersRepository.manager.findOneBy(User, { id: senderId });
      await this.notificationsService.sendToUser(
        readerId,
        'New message',
        `${sender.name} sent you a message about "${order.title}"`,
        { type: 'CHAT_MESSAGE', orderId: order.id },
      );
    } catch (error) {
      console.error('Could not announce a message:', error.message);
    }
  }

  /**
   * Get message history for an order
   */
  async getMessages(orderId: string, userId: string): Promise<ChatMessage[]> {
    // Verify order exists and user has access
    const order = await this.ordersRepository.findOne({
      where: { id: orderId },
    });

    if (!order) {
      throw new NotFoundException('This gig was not found.');
    }

    // Verify user is either the requester or helper
    if (userId !== order.requesterId && userId !== order.helperId) {
      throw new ForbiddenException(
        'You can only view messages in gigs you are involved in',
      );
    }

    const query = this.chatMessagesRepository
      .createQueryBuilder('m')
      .innerJoinAndSelect('m.sender', 'sender')
      .innerJoin('m.order', 'o')
      .where('m.orderId = :orderId', { orderId })
      .orderBy('m.createdAt', 'DESC')
      .limit(MAX_HISTORY);
    if (userId !== order.requesterId) {
      // A helper who took over must not read what was said to the previous one, also if they did since we looked
      query.andWhere(order.chatSince ? 'm.createdAt >= o.acceptedAt' : 'o.helperId = :userId', { userId });
    }
    return (await query.getMany()).reverse();
  }

  /** Why the two can't write to each other any more, or null if they can. */
  async whyClosed(orderId: string, userId: string): Promise<string | null> {
    const order = await this.ordersRepository.findOneByOrFail({ id: orderId });
    const otherUserId = userId === order.requesterId ? order.helperId : order.requesterId;
    if (!otherUserId) return null;
    if (await this.ordersRepository.manager.existsBy(User, { id: otherUserId, deletedAt: Not(IsNull()) })) {
      return 'They deleted their account, so no message can be sent.';
    }
    if (await this.ordersRepository.manager.existsBy(User, { id: otherUserId, suspendedAt: Not(IsNull()) })) {
      return "They can't use PinGig right now, so no message can be sent.";
    }
    // Without saying who blocked whom
    if (await this.safetyService.isBlockedEitherWay(userId, otherUserId)) {
      const explains = order.status === OrderStatus.ACCEPTED && (order.disputedAt || order.cancelDeclinedAt);
      return `No message can be sent in this chat.${explains ? ' Email team@pin-gig.com what happened with this gig.' : ''}`;
    }
    return null;
  }

  /**
   * Who is shown this message live: not a helper who took over after it was written. Nobody, if
   * one who has left sends it again: the chat would turn to them, away from who is here now.
   */
  async getReaders({ orderId, senderId, createdAt }: ChatMessage): Promise<string[]> {
    const order = await this.ordersRepository.findOneByOrFail({ id: orderId });
    if (senderId !== order.requesterId && senderId !== order.helperId) return [];
    const isForHelper = order.helperId && order.acceptedAt && (!order.chatSince || createdAt >= order.chatSince);
    return isForHelper ? [order.requesterId, order.helperId] : [order.requesterId];
  }

  /**
   * The people in this chat, or null if the user isn't one of them.
   */
  async getParticipants(orderId: string, userId: string): Promise<string[] | null> {
    if (!isUUID(orderId)) return null;
    const order = await this.ordersRepository.findOne({ where: { id: orderId } });
    if (!order || (userId !== order.requesterId && userId !== order.helperId)) return null;
    return [order.requesterId, order.helperId].filter(Boolean);
  }

  /** Whether one of the two people in a chat blocked the other. */
  async isBlocked([one, other]: string[]): Promise<boolean> {
    return !!other && this.safetyService.isBlockedEitherWay(one, other);
  }
}
