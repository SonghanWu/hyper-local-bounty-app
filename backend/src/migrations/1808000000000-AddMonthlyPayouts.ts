import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddMonthlyPayouts1808000000000 implements MigrationInterface {
  name = 'AddMonthlyPayouts1808000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE IF NOT EXISTS "monthly_payouts" ("month" character varying(7) PRIMARY KEY, "createdAt" TIMESTAMP NOT NULL DEFAULT now())`,
    );
    // This month was paid by the version before, or its 1st was before anyone
    // could earn. Except on the 1st itself, when the payouts may still be going on.
    await queryRunner.query(
      `INSERT INTO "monthly_payouts" ("month") SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM')
       WHERE extract(day FROM now() AT TIME ZONE 'UTC') > 1 ON CONFLICT DO NOTHING`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "monthly_payouts"`);
  }
}
