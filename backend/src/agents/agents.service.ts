import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomBytes } from 'crypto';
import { DataSource, EntityManager, IsNull, MoreThan, Not, Repository } from 'typeorm';
import { ChatGateway } from '../chat/chat.gateway';
import { ChatService } from '../chat/chat.service';
import { atMost } from '../common/at-most';
import { Turnstile } from '../common/turnstile';
import { Order, OrderPaymentStatus, OrderStatus } from '../orders/order.entity';
import { OrdersService } from '../orders/orders.service';
import { demoGroupOf } from '../orders/review-demo';
import { RedisService } from '../redis/redis.service';
import { User } from '../users/user.entity';
import { UsersService } from '../users/users.service';
import { AgentKey } from './agent-key.entity';
import { AGENT_NOTE, AGENT_PREFIX, assertAgentMayAsk } from './agent-policy';
import { CreateAgentGigDto } from './dto/agent-gig.dto';
import { CreateAgentKeyDto } from './dto/create-agent-key.dto';

const KEY_PREFIX = 'pingig_agent_';
const DEFAULT_MAX_REWARD_USD = 20;
const MAX_KEYS = 5;
/** Per owner, over all their agents. */
export const MAX_WAITING_DRAFTS = 3;
export const MAX_DRAFTS_PER_DAY = 10;
/** An agent never gets tired of asking "are you there yet?", but the helper does. */
export const MAX_UNANSWERED_MESSAGES = 3;
const MAX_MESSAGES_SHOWN = 100;
const MAX_GIGS_SHOWN = 50;

/** Whom the agent was writing with when it last read a gig. */
const readWithKey = (agentId: string, orderId: string) => `agent_read_with:${agentId}:${orderId}`;
const READ_WITH_SECONDS = 30 * 24 * 60 * 60;

const hash = (key: string) => createHash('sha256').update(key).digest('hex');

/** A deleted account or a new password ends its keys, like its logins. */
const isAlive = ({ user, createdAt }: AgentKey) => user.acceptsTokenFrom(Math.floor(createdAt.getTime() / 1000));

export type GigState =
  | 'waiting_for_owner_approval'
  | 'waiting_for_helper'
  | 'in_progress'
  | 'helper_says_done'
  | 'on_hold'
  | 'completed'
  | 'cancelled';

const NEXT: Record<GigState, string> = {
  waiting_for_owner_approval:
    'Nobody sees this gig yet. The owner has to open PinGig, check it under My gigs and pay for it.',
  waiting_for_helper: 'The owner approved and paid. Waiting for someone nearby to accept.',
  in_progress: 'Someone accepted and is working on it. Their answers arrive as messages.',
  helper_says_done:
    'The helper says it is done. Only the owner can confirm it or report a problem, in the app. Without an answer the helper is paid 72 hours after marking it done.',
  on_hold: 'A cancellation, dispute or bank review is open. The owner and PinGig settle it in the app.',
  completed: 'Finished, and the helper was paid.',
  cancelled: 'Cancelled. Anything the owner had paid is refunded.',
};

export function gigState(order: Order): GigState {
  if (order.status === OrderStatus.CANCELLED) return 'cancelled';
  if (order.status === OrderStatus.COMPLETED) return 'completed';
  if (order.status === OrderStatus.PENDING) {
    return order.paymentStatus === OrderPaymentStatus.REQUIRES_PAYMENT
      ? 'waiting_for_owner_approval'
      : 'waiting_for_helper';
  }
  if (order.disputedAt || order.cancelRequestedAt || order.chargebackAt) return 'on_hold';
  return order.doneAt ? 'helper_says_done' : 'in_progress';
}

/**
 * Lets AI agents ask for a real person. An agent only ever writes a draft: the
 * gig stays invisible until its owner pays for it in the app, and only the
 * owner can confirm the work, dispute it or cancel once it is paid. So no key,
 * stolen or confused, can move money.
 */
@Injectable()
export class AgentsService {
  /** Sending holds one database connection and needs more: many at once would leave none for the rest of the app. */
  private readonly sending = new Turnstile(3);

  constructor(
    @InjectRepository(AgentKey) private readonly keys: Repository<AgentKey>,
    @InjectRepository(Order) private readonly gigs: Repository<Order>,
    private readonly dataSource: DataSource,
    private readonly orders: OrdersService,
    private readonly chat: ChatService,
    private readonly chatGateway: ChatGateway,
    private readonly users: UsersService,
    private readonly redisService: RedisService,
  ) {}

  /** The only time the key itself is known. */
  async createKey(user: User, { name, maxRewardUsd }: CreateAgentKeyDto): Promise<{ key: string; agent: AgentKey }> {
    if (demoGroupOf(user.email)) throw new ForbiddenException('Demo accounts cannot connect an AI agent');
    // The validator counts "❤️" as one, the column as two
    if ([...name].length > 50) throw new BadRequestException('Please use a shorter name.');
    const key = KEY_PREFIX + randomBytes(32).toString('base64url');
    const agent = await this.dataSource.transaction(async (manager) => {
      await this.users.lockActiveUser(manager, user.id);
      if ((await this.livingKeys(user.id, manager)).length >= MAX_KEYS) {
        throw new BadRequestException(`You can connect at most ${MAX_KEYS} agents. Remove one first.`);
      }
      return manager.save(
        AgentKey,
        manager.create(AgentKey, {
          userId: user.id,
          name,
          keyHash: hash(key),
          lastFour: key.slice(-4),
          maxRewardUsd: maxRewardUsd ?? DEFAULT_MAX_REWARD_USD,
          createdAt: new Date(),
        }),
      );
    });
    return { key, agent };
  }

  listKeys(userId: string): Promise<AgentKey[]> {
    return this.livingKeys(userId, this.dataSource.manager);
  }

  /** Newest first, without those that a new password has ended. */
  private async livingKeys(userId: string, manager: EntityManager): Promise<AgentKey[]> {
    const keys = await manager.find(AgentKey, {
      where: { userId, revokedAt: IsNull() },
      relations: ['user'],
      order: { createdAt: 'DESC' },
    });
    return keys.filter(isAlive);
  }

  async revokeKey(userId: string, id: string): Promise<void> {
    const { affected } = await this.keys.update({ id, userId, revokedAt: IsNull() }, { revokedAt: new Date() });
    if (!affected) throw new NotFoundException('Agent not found');
  }

  /** Whose key this is. */
  async findByKey(key: string | undefined): Promise<AgentKey | null> {
    if (!key?.startsWith(KEY_PREFIX)) return null;
    const agent = await this.keys.findOne({
      where: { keyHash: hash(key), revokedAt: IsNull() },
      relations: ['user'],
    });
    if (!agent?.user.emailVerified) return null;
    return isAlive(agent) ? agent : null;
  }

  async draftGig(agent: AgentKey, dto: CreateAgentGigDto) {
    // Optional for the app, and a field that is left out isn't checked
    if (!dto.description) throw new BadRequestException('description must be at least 20 characters: the helper has nobody else to ask.');
    assertAgentMayAsk(dto.title, dto.description);
    if (dto.rewardAmount > Number(agent.maxRewardUsd)) {
      throw new BadRequestException(
        `The owner lets you offer at most $${Number(agent.maxRewardUsd)} per gig. They can connect you again with a higher limit.`,
      );
    }
    const order = await this.orders.createOrder(
      agent.userId,
      { ...dto, description: dto.description + AGENT_NOTE },
      { keyId: agent.id, name: agent.name, assertAllowed: async (manager) => {
        // Locked, so that a revoke waits until the draft is saved
        await this.assertStillAlive(manager, agent, true);
        await this.assertMayDraft(manager, agent.userId);
      } },
    );
    // An id that was used before, but not by this agent
    if (order.agentKeyId !== agent.id) throw new ConflictException('This id is already used. Pick another one.');
    // Their owner may have reworded it, so this is no error, but the agent must not think that its changes are in
    const isSame =
      order.title === dto.title &&
      order.description === dto.description + AGENT_NOTE &&
      Number(order.rewardAmount) === dto.rewardAmount &&
      // A move too small to matter to a helper, e.g. by how the number is stored
      Math.abs(Number(order.latitude) - dto.latitude) < 1e-5 &&
      Math.abs(Number(order.longitude) - dto.longitude) < 1e-5;
    return {
      ...this.describe(order),
      ...(!isSame && {
        note: 'You used this request_id before. This is that gig as it is now, not what you just sent. For another gig, choose a new request_id.',
      }),
    };
  }

  /** The key was looked at when the call came in, and may have ended since. */
  private async assertStillAlive(manager: EntityManager, { id, userId }: AgentKey, lock = false): Promise<void> {
    const key = await manager.findOne(AgentKey, {
      where: { id, revokedAt: IsNull() },
      ...(lock && { lock: { mode: 'pessimistic_read' as const } }),
    });
    const user = await manager.findOneBy(User, { id: userId });
    if (!key || !user || !isAlive(Object.assign(key, { user }))) {
      throw new UnauthorizedException('Unknown or revoked agent key');
    }
  }

  /** Called with the owner's row locked, so several requests at once can't get past the limits. */
  private async assertMayDraft(manager: EntityManager, userId: string): Promise<void> {
    const byAgents = { requesterId: userId, agentKeyId: Not(IsNull()) };
    const waiting = await manager.countBy(Order, {
      ...byAgents,
      status: OrderStatus.PENDING,
      paymentStatus: OrderPaymentStatus.REQUIRES_PAYMENT,
    });
    if (waiting >= MAX_WAITING_DRAFTS) {
      throw new BadRequestException(
        `${waiting} gigs already wait for the owner's approval. Ask the owner to look at them, or withdraw one you drafted.`,
      );
    }
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    if ((await manager.countBy(Order, { ...byAgents, createdAt: MoreThan(dayAgo) })) >= MAX_DRAFTS_PER_DAY) {
      throw new BadRequestException(`Agents can draft at most ${MAX_DRAFTS_PER_DAY} gigs a day for one owner.`);
    }
  }

  async listGigs(agent: AgentKey) {
    const orders = await this.gigs.find({
      where: { agentKeyId: agent.id },
      order: { createdAt: 'DESC' },
      take: MAX_GIGS_SHOWN,
    });
    return orders.map((order) => this.describe(order));
  }

  async getGig(agent: AgentKey, id: string) {
    const order = await this.findOwn(agent, id);
    const messages = await this.chat.getMessages(id, agent.userId);
    if (order.helperId) await this.fromRedis((redis) => redis.set(readWithKey(agent.id, id), order.helperId, { EX: READ_WITH_SECONDS }));
    return {
      ...this.describe(order),
      messages: messages.slice(-MAX_MESSAGES_SHOWN).map(({ senderId, message, createdAt }) => ({
        from:
          senderId !== agent.userId
            ? senderId === order.helperId ? 'helper' : 'earlier helper'
            : message.startsWith(AGENT_PREFIX) ? 'agent' : 'owner',
        // What the one before was told, the one helping now has not read
        ...(senderId === agent.userId && !(order.helperId && createdAt >= order.acceptedAt) && { to: 'earlier helper' }),
        text: message,
        at: createdAt,
      })),
    };
  }

  async sendMessage(agent: AgentKey, id: string, message: string, messageId?: string) {
    assertAgentMayAsk(message);
    // The database writes ids in small letters, whatever the agent used
    messageId = messageId?.toLowerCase();
    const order = await this.findOwn(agent, id);
    // Sent again after a lost answer: it is in the chat, whatever happened since
    const sent = messageId && (await this.chat.getMessages(id, agent.userId)).find((m) => m.id === messageId);
    if (sent) {
      // Or it would look sent, and the helper never reads it
      if (sent.message.trim() !== (AGENT_PREFIX + message).trim()) {
        throw new ConflictException('You used this request_id for another message. Choose a new one.');
      }
      return this.getGig(agent, id);
    }
    if (order.status !== OrderStatus.ACCEPTED) {
      throw new BadRequestException('You can only write to the helper while they work on the gig.');
    }
    // An answer to one helper must not reach the next. The ids stay here, as the agent has no use for who they are
    const readWith = await this.fromRedis((redis) => redis.get(readWithKey(agent.id, id)));
    if (readWith && readWith !== order.helperId) {
      throw new ConflictException('Someone else is the helper now. Read the gig again, then write to them.');
    }
    await this.sending.run(() => this.dataSource.transaction(async (manager) => {
      // One at a time, so that several at once can't get past the limit
      const [{ mine }] = await manager.query(
        `SELECT pg_try_advisory_xact_lock(hashtext('agent-message'), hashtext($1)) AS mine`,
        [id],
      );
      if (!mine) throw new ConflictException('Your last message is still being sent. Try again in a moment.');
      // In a dispute the chat decides who gets the money, so it has to come from the owner. None can start until this is sent
      const [free] = await manager.query(
        `SELECT id FROM orders WHERE id = $1 AND status = 'ACCEPTED'
         AND "disputedAt" IS NULL AND "cancelDeclinedAt" IS NULL AND "chargebackAt" IS NULL FOR SHARE`,
        [id],
      );
      if (!free) {
        throw new BadRequestException('This gig is being settled. Only the owner can write to the helper now, in the app.');
      }
      const history = (await this.chat.getMessages(id, agent.userId)).filter((m) => m.createdAt >= order.acceptedAt);
      const lastReply = history.map((m) => m.senderId !== agent.userId).lastIndexOf(true);
      const unanswered = history.slice(lastReply + 1).filter((m) => m.message.startsWith(AGENT_PREFIX));
      if (unanswered.length >= MAX_UNANSWERED_MESSAGES) {
        throw new BadRequestException(
          `You sent ${MAX_UNANSWERED_MESSAGES} messages without an answer. The helper is busy: wait until they reply.`,
        );
      }
      // Not locked: deleting the account would wait for the key while the message waits for the account
      await this.assertStillAlive(manager, agent);
      await this.chatGateway.post(id, agent.userId, AGENT_PREFIX + message, messageId, order.helperId);
    }));
    return this.getGig(agent, id);
  }

  /** Without Redis, agents read and write all the same. */
  private async fromRedis<T>(ask: (redis: ReturnType<RedisService['getClient']>) => Promise<T>): Promise<T | undefined> {
    let answer: T | undefined;
    try {
      await atMost(1000, ask(this.redisService.getClient()).then((a) => void (answer = a)), () => undefined);
    } catch {
      // As above
    }
    return answer;
  }

  async withdrawGig(agent: AgentKey, id: string) {
    const order = await this.findOwn(agent, id);
    // Sent again after a lost answer, or the owner was quicker
    if (order.status === OrderStatus.CANCELLED) return this.describe(order);
    if (gigState(order) !== 'waiting_for_owner_approval') {
      throw new BadRequestException('Only a gig the owner has not paid for can be withdrawn. After that, only they can cancel it.');
    }
    try {
      return this.describe(await this.orders.cancelOrder(id, agent.userId, { onlyUnpaid: true }));
    } catch (error) {
      // The owner cancelled it in between: not the "paid in the meantime" that the refusal may say
      const now = await this.findOwn(agent, id);
      if (now.status !== OrderStatus.CANCELLED) throw error;
      return this.describe(now);
    }
  }

  private async findOwn(agent: AgentKey, id: string): Promise<Order> {
    const order = await this.gigs.findOneBy({ id, agentKeyId: agent.id });
    if (!order) throw new NotFoundException('Gig not found');
    return order;
  }

  /** Without anything about the helper: the agent has no use for who they are. */
  private describe(order: Order) {
    const state = gigState(order);
    return {
      id: order.id,
      state,
      next:
        state === 'cancelled' && (order.refundFailedAt || order.paymentStatus === OrderPaymentStatus.PAID)
          ? 'Cancelled. The owner does not have the money back yet: PinGig arranges that with them.'
          : NEXT[state],
      title: order.title,
      description: order.description,
      rewardUsd: Number(order.rewardAmount),
      createdAt: order.createdAt,
      acceptedAt: order.acceptedAt ?? null,
      doneAt: order.doneAt ?? null,
      completedAt: order.completedAt ?? null,
    };
  }
}
