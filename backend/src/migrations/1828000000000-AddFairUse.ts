import { MigrationInterface, QueryRunner } from 'typeorm';

/** For the limits on gigs that nobody takes and on paying and cancelling (see orders/fair-use.ts). */
export class AddFairUse1828000000000 implements MigrationInterface {
  name = 'AddFairUse1828000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" ADD "reopenedAt" TIMESTAMP, ADD "paidCancelAt" TIMESTAMP`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN "paidCancelAt", DROP COLUMN "reopenedAt"`);
  }
}
