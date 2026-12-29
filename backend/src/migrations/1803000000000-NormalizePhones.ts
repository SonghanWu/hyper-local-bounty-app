import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Phone numbers are now saved as digits with an optional +. Where two accounts
 * have the same number written differently, only the older one is changed.
 */
export class NormalizePhones1803000000000 implements MigrationInterface {
  name = 'NormalizePhones1803000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      UPDATE "users" u SET "phone" = n.phone
      FROM (
        SELECT DISTINCT ON (regexp_replace("phone", '[^0-9+]', '', 'g'))
          "id", regexp_replace("phone", '[^0-9+]', '', 'g') AS phone
        FROM "users" WHERE "phone" IS NOT NULL
        ORDER BY regexp_replace("phone", '[^0-9+]', '', 'g'), "createdAt"
      ) n
      WHERE u."id" = n."id" AND u."phone" <> n.phone AND n.phone <> ''
        AND NOT EXISTS (SELECT 1 FROM "users" o WHERE o."phone" = n.phone)
    `);
  }

  public async down(): Promise<void> {
    // The way each number was typed is not kept
  }
}
