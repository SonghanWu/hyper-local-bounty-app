import {
  Injectable,
  BadRequestException,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager } from 'typeorm';
import { User } from '../users/user.entity';
import { Transaction, TransactionType, TransactionStatus } from './transaction.entity';

export const DEFAULT_PLATFORM_FEE_PERCENTAGE = 10;

/**
 * Money helpers. All arithmetic is done in integer cents so that
 * NUMERIC(10,2) columns never drift because of floating point errors.
 * TypeORM returns decimal columns as strings, so every input goes through
 * toCents() before being compared or added.
 */
export function toCents(value: number | string): number {
  const n = typeof value === 'string' ? parseFloat(value) : value;
  if (n === null || n === undefined || !Number.isFinite(n)) {
    return NaN;
  }
  return Math.round(n * 100);
}

export function fromCents(cents: number): number {
  return cents / 100;
}

function formatCents(cents: number): string {
  return `$${fromCents(cents).toFixed(2)}`;
}

@Injectable()
export class WalletService {
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
    @InjectRepository(Transaction)
    private readonly transactionRepository: Repository<Transaction>,
    private readonly dataSource: DataSource,
  ) {}

  /**
   * Get user's current balance
   */
  async getBalance(userId: string): Promise<number> {
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return parseFloat(user.balance.toString());
  }

  /**
   * Get user's transaction history
   */
  async getTransactions(
    userId: string,
    limit: number = 50,
  ): Promise<Transaction[]> {
    return this.transactionRepository.find({
      where: [{ fromUserId: userId }, { toUserId: userId }],
      relations: ['fromUser', 'toUser', 'order'],
      order: { createdAt: 'DESC' },
      take: limit,
    });
  }

  // ---------------------------------------------------------------------------
  // Escrow API (used by OrdersService inside its own DB transaction)
  // ---------------------------------------------------------------------------

  /**
   * Take `amount` out of the requester's balance and hold it for an order.
   * Must be called inside a DB transaction (pass its EntityManager) so the
   * hold and the order write commit or roll back together.
   */
  async holdEscrow(
    manager: EntityManager,
    userId: string,
    amount: number | string,
    orderId: string,
  ): Promise<void> {
    const cents = this.assertPositiveCents(amount, 'Escrow amount');

    const user = await this.lockUser(manager, userId, 'User not found');
    const balanceCents = toCents(user.balance);
    if (balanceCents < cents) {
      throw new BadRequestException(
        `Insufficient balance. Required: ${formatCents(cents)}, Available: ${formatCents(balanceCents)}`,
      );
    }

    user.balance = fromCents(balanceCents - cents) as any;
    await manager.save(User, user);

    await manager.save(
      Transaction,
      manager.create(Transaction, {
        fromUserId: userId,
        toUserId: null, // Held by the platform until the order ends
        amount: fromCents(cents),
        type: TransactionType.ESCROW_HOLD,
        status: TransactionStatus.COMPLETED,
        orderId,
        description: `Reward held for order: ${formatCents(cents)}`,
      }),
    );
  }

  /**
   * Pay out a held reward to the helper, minus the platform fee.
   */
  async releaseEscrow(
    manager: EntityManager,
    helperId: string,
    amount: number | string,
    orderId: string,
    platformFeePercentage: number = DEFAULT_PLATFORM_FEE_PERCENTAGE,
  ): Promise<{ transactionId: string; netAmount: number }> {
    const cents = this.assertPositiveCents(amount, 'Escrow amount');
    const { feeCents, netCents } = this.splitFee(cents, platformFeePercentage);

    const helper = await this.lockUser(manager, helperId, 'Helper not found');
    helper.balance = fromCents(toCents(helper.balance) + netCents) as any;
    await manager.save(User, helper);

    const payout = await manager.save(
      Transaction,
      manager.create(Transaction, {
        fromUserId: null, // Paid out of escrow, not from the requester's balance again
        toUserId: helperId,
        amount: fromCents(netCents),
        type: TransactionType.ESCROW_RELEASE,
        status: TransactionStatus.COMPLETED,
        orderId,
        description: `Reward paid: ${formatCents(cents)} (Platform fee: ${formatCents(feeCents)}, Net: ${formatCents(netCents)})`,
      }),
    );

    if (feeCents > 0) {
      await manager.save(
        Transaction,
        manager.create(Transaction, {
          fromUserId: null,
          toUserId: null,
          amount: fromCents(feeCents),
          type: TransactionType.PLATFORM_FEE,
          status: TransactionStatus.COMPLETED,
          orderId,
          description: `Platform fee (${platformFeePercentage}%) from order`,
        }),
      );
    }

    return { transactionId: payout.id, netAmount: fromCents(netCents) };
  }

  /**
   * Return a held reward to the requester (order cancelled or reward lowered).
   */
  async refundEscrow(
    manager: EntityManager,
    userId: string,
    amount: number | string,
    orderId: string,
    reason: string,
  ): Promise<void> {
    const cents = this.assertPositiveCents(amount, 'Refund amount');

    const user = await this.lockUser(manager, userId, 'User not found');
    user.balance = fromCents(toCents(user.balance) + cents) as any;
    await manager.save(User, user);

    await manager.save(
      Transaction,
      manager.create(Transaction, {
        fromUserId: null,
        toUserId: userId,
        amount: fromCents(cents),
        type: TransactionType.REFUND,
        status: TransactionStatus.COMPLETED,
        orderId,
        description: reason,
      }),
    );
  }

  /**
   * Direct balance-to-balance transfer inside an existing DB transaction.
   * Only used for legacy orders that were created before escrow existed.
   */
  async transferWithManager(
    manager: EntityManager,
    fromUserId: string,
    toUserId: string,
    amount: number | string,
    orderId: string | null,
    platformFeePercentage: number = DEFAULT_PLATFORM_FEE_PERCENTAGE,
  ): Promise<{ transactionId: string; netAmount: number }> {
    const cents = this.assertPositiveCents(amount, 'Transfer amount');
    const { feeCents, netCents } = this.splitFee(cents, platformFeePercentage);

    if (fromUserId === toUserId) {
      throw new BadRequestException('Cannot transfer to yourself');
    }

    // Always lock users in the same (id) order to avoid deadlocks when
    // A->B and B->A transfers run at the same time.
    const [firstId, secondId] = [fromUserId, toUserId].sort();
    const first = await this.lockUser(manager, firstId, 'User not found');
    const second = await this.lockUser(manager, secondId, 'User not found');
    const sender = first.id === fromUserId ? first : second;
    const receiver = first.id === fromUserId ? second : first;

    const senderBalanceCents = toCents(sender.balance);
    if (senderBalanceCents < cents) {
      throw new BadRequestException(
        `Insufficient balance. Required: ${formatCents(cents)}, Available: ${formatCents(senderBalanceCents)}`,
      );
    }

    sender.balance = fromCents(senderBalanceCents - cents) as any;
    receiver.balance = fromCents(toCents(receiver.balance) + netCents) as any;
    await manager.save(User, sender);
    await manager.save(User, receiver);

    const description = feeCents > 0
      ? `Transfer: ${formatCents(cents)} (Platform fee: ${formatCents(feeCents)}, Net: ${formatCents(netCents)})`
      : `Transfer: ${formatCents(netCents)}`;

    const transaction = await manager.save(
      Transaction,
      manager.create(Transaction, {
        fromUserId,
        toUserId,
        amount: fromCents(netCents),
        type: TransactionType.TRANSFER,
        status: TransactionStatus.COMPLETED,
        orderId,
        description,
      }),
    );

    if (feeCents > 0) {
      await manager.save(
        Transaction,
        manager.create(Transaction, {
          fromUserId,
          toUserId: null,
          amount: fromCents(feeCents),
          type: TransactionType.PLATFORM_FEE,
          status: TransactionStatus.COMPLETED,
          orderId,
          description: `Platform fee (${platformFeePercentage}%) from order`,
        }),
      );
    }

    return { transactionId: transaction.id, netAmount: fromCents(netCents) };
  }

  /**
   * Standalone transfer (opens its own DB transaction). Used by the
   * dev-only /wallet/transfer endpoint.
   */
  async transfer(
    fromUserId: string,
    toUserId: string,
    amount: number | string,
    orderId?: string,
    platformFeePercentage: number = DEFAULT_PLATFORM_FEE_PERCENTAGE,
  ): Promise<{ success: boolean; transactionId: string; netAmount: number }> {
    try {
      const result = await this.dataSource.transaction((manager) =>
        this.transferWithManager(
          manager,
          fromUserId,
          toUserId,
          amount,
          orderId ?? null,
          platformFeePercentage,
        ),
      );
      return { success: true, ...result };
    } catch (error) {
      await this.logFailedTransfer(fromUserId, toUserId, amount, orderId, error);
      throw error;
    }
  }

  /**
   * Standalone refund (opens its own DB transaction).
   */
  async refund(
    toUserId: string,
    amount: number | string,
    orderId: string,
    reason: string,
  ): Promise<{ success: boolean }> {
    await this.dataSource.transaction((manager) =>
      this.refundEscrow(manager, toUserId, amount, orderId, reason),
    );
    return { success: true };
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private assertPositiveCents(amount: number | string, label: string): number {
    const cents = toCents(amount);
    if (isNaN(cents) || cents <= 0) {
      throw new BadRequestException(`${label} must be a positive number`);
    }
    return cents;
  }

  private splitFee(
    cents: number,
    platformFeePercentage: number,
  ): { feeCents: number; netCents: number } {
    if (
      !Number.isFinite(platformFeePercentage) ||
      platformFeePercentage < 0 ||
      platformFeePercentage > 100
    ) {
      throw new BadRequestException('Platform fee must be between 0 and 100');
    }
    const feeCents = Math.round((cents * platformFeePercentage) / 100);
    return { feeCents, netCents: cents - feeCents };
  }

  private async lockUser(
    manager: EntityManager,
    userId: string,
    notFoundMessage: string,
  ): Promise<User> {
    const user = await manager.findOne(User, {
      where: { id: userId },
      // Not FOR UPDATE: a chat message holds the key of its sender while it waits for the gig, which a payout holds
      lock: { mode: 'for_no_key_update' },
    });
    if (!user) {
      throw new NotFoundException(notFoundMessage);
    }
    return user;
  }

  private async logFailedTransfer(
    fromUserId: string,
    toUserId: string,
    amount: number | string,
    orderId: string | undefined,
    error: any,
  ): Promise<void> {
    console.error('❌ Transfer failed:', error?.message);
    const cents = toCents(amount);
    if (isNaN(cents) || cents <= 0) {
      return; // Nothing meaningful to record (and NOT NULL amount would fail)
    }
    try {
      await this.transactionRepository.manager.transaction(async (manager) => {
        // In the order of a transfer, so the two can't wait for each other
        await manager.query('SELECT id FROM users WHERE id IN ($1, $2) ORDER BY id FOR KEY SHARE', [fromUserId, toUserId]);
        await manager.save(
          manager.create(Transaction, {
            fromUserId,
            toUserId,
            amount: fromCents(cents),
            type: TransactionType.TRANSFER,
            status: TransactionStatus.FAILED,
            orderId,
            failureReason: error?.message,
          }),
        );
      });
    } catch (logError) {
      console.error('❌ Failed to log failed transaction:', logError);
    }
  }
}
