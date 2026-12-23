import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAiDisputeReview1798000000000 implements MigrationInterface {
  name = 'AddAiDisputeReview1798000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "aiReviewedAt" TIMESTAMP NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "aiReviewedAt"`);
  }
}
