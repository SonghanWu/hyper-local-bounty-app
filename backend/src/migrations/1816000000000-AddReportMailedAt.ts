import { MigrationInterface, QueryRunner } from 'typeorm';

/** When the team was mailed about a report, so that one from a day without mail is sent again. Nobody knows of the earlier ones, so those go out once more. */
export class AddReportMailedAt1816000000000 implements MigrationInterface {
  name = 'AddReportMailedAt1816000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "reports" ADD COLUMN "mailedAt" TIMESTAMP`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "reports" DROP COLUMN "mailedAt"`);
  }
}
