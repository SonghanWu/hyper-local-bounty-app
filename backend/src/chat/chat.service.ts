import { Injectable, NotFoundException, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { isUUID } from 'class-validator';
import { ChatMessage } from './chat-message.entity';
import { Order } from '../orders/order.entity';
import { ModerationService } from '../moderation/moderation.service';
import { SafetyService } from '../safety/safety.service';

@Injectable()
export class ChatService {
  constructor(
    @InjectRepository(ChatMessage)
    private chatMessagesRepository: Repository<ChatMessage>,
    @InjectRepository(Order)
    private ordersRepository: Repository<Order>,
    private moderationService: ModerationService,
    private safetyService: SafetyService,
  ) {}

  /**
   * Save a chat message to the database
   */
  async saveMessage(
    orderId: string,
    senderId: string,
    message: string,
  ): Promise<ChatMessage> {
    // Verify order exists
    const order = await this.ordersRepository.findOne({
      where: { id: orderId },
    });

    if (!order) {
      throw new NotFoundException(`Order ${orderId} not found`);
    }

    // Verify sender is either the requester or helper
    if (senderId !== order.requesterId && senderId !== order.helperId) {
      throw new ForbiddenException(
        'You can only send messages in orders you are involved in',
      );
    }

    const otherUserId = senderId === order.requesterId ? order.helperId : order.requesterId;
    if (await this.safetyService.isBlockedEitherWay(senderId, otherUserId)) {
      throw new ForbiddenException('You cannot message this user');
    }

    this.moderationService.assertClean(message);

    const chatMessage = this.chatMessagesRepository.create({
      orderId,
      senderId,
      message,
    });

    return await this.chatMessagesRepository.save(chatMessage);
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
      throw new NotFoundException(`Order ${orderId} not found`);
    }

    // Verify user is either the requester or helper
    if (userId !== order.requesterId && userId !== order.helperId) {
      throw new ForbiddenException(
        'You can only view messages in orders you are involved in',
      );
    }

    const query = this.chatMessagesRepository
      .createQueryBuilder('m')
      .innerJoinAndSelect('m.sender', 'sender')
      .innerJoin('m.order', 'o')
      .where('m.orderId = :orderId', { orderId })
      .orderBy('m.createdAt', 'ASC');
    if (userId !== order.requesterId) {
      // A helper who took over must not read what was said to the previous one
      query.andWhere('m.createdAt >= o.acceptedAt');
    }
    return query.getMany();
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
