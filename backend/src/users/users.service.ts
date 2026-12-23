import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { randomBytes } from 'crypto';
import * as bcrypt from 'bcrypt';
import { User } from './user.entity';

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private usersRepository: Repository<User>,
    private dataSource: DataSource,
  ) {}

  async findByEmail(email: string): Promise<User | null> {
    return this.usersRepository.findOne({ where: { email } });
  }

  async findByPhone(phone: string): Promise<User | null> {
    return this.usersRepository.findOne({ where: { phone } });
  }

  async findById(id: string): Promise<User | null> {
    return this.usersRepository.findOne({ where: { id } });
  }

  async create(userData: Partial<User>): Promise<User> {
    const user = this.usersRepository.create(userData);
    return this.usersRepository.save(user);
  }

  async updateUserLocation(
    userId: string,
    locationData: {
      lastLatitude: number;
      lastLongitude: number;
      lastLocationUpdatedAt: Date;
    },
  ): Promise<void> {
    await this.usersRepository.update(userId, locationData);
  }

  async updatePushNotifications(
    userId: string,
    enabled: boolean,
  ): Promise<void> {
    await this.usersRepository.update(userId, {
      pushNotificationsEnabled: enabled,
    });
  }

  async update(userId: string, updateData: Partial<User>): Promise<User> {
    const user = await this.findById(userId);
    Object.assign(user, updateData);
    return this.usersRepository.save(user);
  }

  /**
   * Delete the user's account (App Store guideline 5.1.1(v)).
   *
   * Refused while the user still has open orders, because those hold escrowed
   * rewards that must be settled first. Otherwise personal data is wiped and
   * the login is made unusable; the row itself is kept so orders, chat and
   * wallet transactions of the other party stay consistent.
   */
  async deleteAccount(userId: string): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const user = await manager
        .getRepository(User)
        .createQueryBuilder('u')
        .setLock('pessimistic_write')
        .where('u.id = :userId', { userId })
        .getOne();
      if (!user || user.deletedAt) {
        throw new NotFoundException('User not found');
      }

      const [{ count }] = await manager.query(
        `SELECT COUNT(*)::int AS count FROM orders
         WHERE ("requesterId" = $1 AND status IN ('PENDING', 'ACCEPTED'))
            OR ("helperId" = $1 AND status = 'ACCEPTED')`,
        [userId],
      );
      if (count > 0) {
        throw new BadRequestException(
          `You have ${count} open order(s). Complete or cancel them before deleting your account.`,
        );
      }

      user.email = null;
      user.phone = null;
      user.name = 'Deleted user';
      user.avatar = null;
      user.password = await bcrypt.hash(randomBytes(32).toString('hex'), 10);
      user.lastLatitude = null;
      user.lastLongitude = null;
      user.lastLocationUpdatedAt = null;
      user.expoPushToken = null;
      user.pushNotificationsEnabled = false;
      user.deletedAt = new Date();
      await manager.save(User, user);
    });
  }
}
