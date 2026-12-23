import { MigrationInterface, QueryRunner } from 'typeorm';

/** "My orders" looks orders up by requester or helper; only the requester had an index. */
export class AddOrdersHelperIndex1799000000000 implements MigrationInterface {
  name = 'AddOrdersHelperIndex1799000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS "IDX_orders_helperId" ON "orders" ("helperId")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "IDX_orders_helperId"`);
  }
}
