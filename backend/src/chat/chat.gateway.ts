import {
  WebSocketGateway,
  WebSocketServer,
  SubscribeMessage,
  OnGatewayConnection,
  OnGatewayInit,
  OnGatewayDisconnect,
  ConnectedSocket,
  MessageBody,
} from '@nestjs/websockets';
import { HttpException } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { JwtService } from '@nestjs/jwt';
import { admitSocket } from '../auth/socket-login';
import { isUUID } from 'class-validator';
import { ChatMessage } from './chat-message.entity';
import { ChatService, RecipientGone } from './chat.service';
import { UsersService } from '../users/users.service';
import { RateLimitService } from '../redis/rate-limit.service';
import { cleanText } from '../common/clean-text.decorator';

const MESSAGE_MAX = 2000;

interface JoinChatPayload {
  orderId: string;
}

interface SendMessagePayload {
  /** Chosen by the app, so a message sent again after a lost connection is kept once. */
  id?: string;
  orderId: string;
  message: string;
  /** Whom it was written to. Older apps don't send it. */
  to?: string;
}

interface TypingPayload {
  orderId: string;
  isTyping: boolean;
}

@WebSocketGateway({
  cors: {
    origin: true,
    credentials: true,
  },
  namespace: '/chat', // Separate namespace for chat
  pingTimeout: 60000,
  pingInterval: 25000,
})
export class ChatGateway implements OnGatewayInit, OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  constructor(
    private jwtService: JwtService,
    private chatService: ChatService,
    private usersService: UsersService,
    private rateLimit: RateLimitService,
  ) {}

  afterInit() {
    this.usersService.sessionsEnded.subscribe((userId) => {
      this.server.in(`user:${userId}`).disconnectSockets();
      // The line above needs Redis, also for people on this server
      this.server.local.in(`user:${userId}`).disconnectSockets();
    });
  }

  async handleConnection(client: Socket) {
    await admitSocket(client, this.jwtService, this.usersService, (userId) => `user:${userId}`);
  }

  async handleDisconnect(client: Socket) {
    const userId = client.data.userId;
    if (userId) {
      console.log(`❌ User ${userId} disconnected from chat namespace`);
    }
  }

  /** Everyone has a room of their own per gig, so a helper who dropped out no longer hears anything. */
  private room(orderId: string, userId: string) {
    return `chat:${orderId}:${userId}`;
  }

  /** On whichever server they are. */
  private emitToParticipants(
    orderId: string,
    participants: string[],
    event: string,
    payload: unknown,
    exceptSocketId?: string,
  ) {
    const rooms = participants.filter(Boolean).map((userId) => this.room(orderId, userId));
    // No room at all would be everybody
    if (!rooms.length) return;
    this.server
      .to(rooms)
      .except(exceptSocketId ?? [])
      .emit(event, payload);
  }

  /**
   * Join a chat room (one room per order)
   */
  @SubscribeMessage('join_chat')
  async handleJoinChat(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: JoinChatPayload,
  ) {
    const userId = client.data.userId;

    if (!userId) {
      return { error: 'Unauthorized' };
    }

    const { orderId } = data ?? ({} as any);

    try {
      // Verify user has access to this chat
      const hasAccess = !!(await this.chatService.getParticipants(orderId, userId));

      if (!hasAccess) {
        return {
          error: 'You do not have access to this chat',
        };
      }

      // Join the room
      client.join(this.room(orderId, userId));
      console.log(`💬 User ${userId} joined chat room ${orderId}`);

      return {
        success: true,
        message: 'Joined chat successfully',
      };
    } catch (error) {
      console.error('Failed to join chat:', error.message);
      return { error: 'Failed to join chat' };
    }
  }

  /**
   * Leave a chat room
   */
  @SubscribeMessage('leave_chat')
  async handleLeaveChat(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: JoinChatPayload,
  ) {
    const userId = client.data.userId;

    if (!userId) {
      return { error: 'Unauthorized' };
    }

    const { orderId } = data ?? ({} as any);

    try {
      client.leave(this.room(orderId, userId));
      console.log(`👋 User ${userId} left chat room ${orderId}`);

      return {
        success: true,
        message: 'Left chat successfully',
      };
    } catch (error) {
      console.error('Failed to leave chat:', error.message);
      return { error: 'Failed to leave chat' };
    }
  }

  /**
   * Send a message in a chat room
   */
  @SubscribeMessage('send_message')
  handleSendMessage(@ConnectedSocket() client: Socket, @MessageBody() data: SendMessagePayload) {
    // One after the other: a phone that was offline sends several at once
    const sent = (client.data.lastMessage ?? Promise.resolve()).then(() => this.saveAndSend(client, data));
    client.data.lastMessage = sent.catch(() => undefined);
    return sent;
  }

  private async saveAndSend(client: Socket, data: SendMessagePayload) {
    const userId = client.data.userId;

    if (!userId) {
      return { error: 'Unauthorized' };
    }

    const { id, orderId, message, to } = data ?? ({} as any);

    // Validate message
    if (!isUUID(orderId)) {
      return { error: 'Invalid order' };
    }
    if ((id !== undefined && !isUUID(id)) || (to !== undefined && !isUUID(to))) {
      return { error: 'Invalid message' };
    }
    const text = cleanText(message);
    if (typeof text !== 'string' || !text) {
      return { error: 'Message cannot be empty' };
    }
    if (text.length > MESSAGE_MAX) {
      return { error: `Messages can be at most ${MESSAGE_MAX} characters` };
    }

    try {
      try {
        await this.rateLimit.countRequest('chat', userId, 300, {
          refusal: 'You have sent too many messages. Try again in 15 minutes.',
        });
      } catch (refused) {
        // Sent again after a lost answer: it is in the chat, so "not sent" would get it written twice
        const earlier = id && (await this.chatService.findSent(id, orderId, userId));
        if (!earlier) throw refused;
        return { success: true, message: 'Message sent successfully', data: earlier };
      }
      const savedMessage = await this.post(orderId, userId, text, id, to);

      console.log(`💬 Message sent in room ${orderId} by user ${userId}`);

      return {
        success: true,
        message: 'Message sent successfully',
        data: savedMessage,
      };
    } catch (error) {
      console.error('Failed to send message:', error.message);
      // What we refused says why; anything else is our trouble, not words for a phone
      return {
        error: error instanceof HttpException ? error.message : 'PinGig could not send your message. Try again in a moment.',
        ...(error instanceof RecipientGone ? { gone: true } : {}),
      };
    }
  }

  /** Saves a message and shows it to whoever has the chat open. */
  async post(orderId: string, userId: string, text: string, id?: string, to?: string): Promise<ChatMessage> {
    const savedMessage = await this.chatService.saveMessage(orderId, userId, text, id, to);
    // It is in the chat now: failing to show it live must not say it was not sent, or it gets written twice
    try {
      const readers = await this.chatService.getReaders(savedMessage);
      const sender = await this.usersService.findById(userId);
      this.emitToParticipants(orderId, readers, 'new_message', {
        id: savedMessage.id,
        orderId: savedMessage.orderId,
        senderId: savedMessage.senderId,
        senderName: sender?.name,
        message: savedMessage.message,
        createdAt: savedMessage.createdAt,
      });
    } catch (error) {
      console.error('Could not show a saved message live:', error.message);
    }
    return savedMessage;
  }

  /**
   * Handle typing indicator
   */
  @SubscribeMessage('typing')
  async handleTyping(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: TypingPayload,
  ) {
    const userId = client.data.userId;

    if (!userId) {
      return { error: 'Unauthorized' };
    }

    const { orderId, isTyping } = data ?? ({} as any);

    try {
      const participants = await this.chatService.getParticipants(orderId, userId);
      if (!participants) {
        return { error: 'You do not have access to this chat' };
      }
      if (await this.chatService.isBlocked(participants)) return { success: true };
      this.emitToParticipants(
        orderId,
        participants,
        'user_typing',
        { userId, isTyping: !!isTyping },
        client.id,
      );

      return { success: true };
    } catch (error) {
      console.error('Failed to handle typing:', error.message);
      return { error: 'Failed to handle typing' };
    }
  }
}
