import { MigrationInterface, QueryRunner } from 'typeorm';

/** When a gig was cancelled, for its timeline. Gigs cancelled before this was noted have none. */
export class AddCancelledAt1829000000000 implements MigrationInterface {
  name = 'AddCancelledAt1829000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" ADD "cancelledAt" TIMESTAMP`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN "cancelledAt"`);
  }
}
