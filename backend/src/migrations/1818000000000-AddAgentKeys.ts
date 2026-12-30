import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddAgentKeys1818000000000 implements MigrationInterface {
  name = 'AddAgentKeys1818000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "agent_keys" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "userId" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "name" character varying(50) NOT NULL,
        "keyHash" character varying(64) NOT NULL UNIQUE,
        "lastFour" character varying(4) NOT NULL,
        "maxRewardUsd" numeric(10,2) NOT NULL,
        "createdAt" TIMESTAMP NOT NULL,
        "revokedAt" TIMESTAMP
      )`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_agent_keys_user" ON "agent_keys" ("userId")`);
    await queryRunner.query(`ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "agentKeyId" uuid`);
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_orders_agent_key" ON "orders" ("agentKeyId") WHERE "agentKeyId" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "orders" DROP COLUMN IF EXISTS "agentKeyId"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "agent_keys"`);
  }
}
