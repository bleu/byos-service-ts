import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { createTestDb } from "../../../test/setup.js";
import { debitOperations } from "../../db/schema.js";
import * as store from "../storage.js";

it("migration 0018 preserves historical liability and signed bytes without inventing collection", async () => {
	const ctx = await createTestDb();
	try {
		await ctx.db.execute(
			sql`ALTER TABLE debit_operations DROP COLUMN collected_amount, DROP COLUMN shortfall`,
		);
		await ctx.db.execute(sql`INSERT INTO debit_operations (source_kind, source_id, sub_solver, amount, reason, status, raw_transaction, transaction_hash, attempt_count)
 VALUES ('revert', 'proposal:legacy', 'sub-solver', '100', 'reason', 'completed', '0xab', '0xcd', 3),
 ('buffer', 'batch:pending', 'sub-solver', '200', 'reason', 'broadcasting', '0xef', '0xff', 1)`);
		const migration = readFileSync(
			new URL("../../../drizzle/0018_debit_collections.sql", import.meta.url),
			"utf8",
		);
		for (const statement of migration.split("--> statement-breakpoint"))
			await ctx.db.execute(sql.raw(statement));
		const rows = await ctx.db.select().from(debitOperations).orderBy(debitOperations.id);
		expect(rows).toMatchObject([
			{
				amount: "100",
				status: "completed",
				rawTransaction: "0xab",
				transactionHash: "0xcd",
				attemptCount: 3,
				collectedAmount: null,
				shortfall: null,
			},
			{
				amount: "200",
				status: "broadcasting",
				rawTransaction: "0xef",
				transactionHash: "0xff",
				attemptCount: 1,
				collectedAmount: null,
				shortfall: null,
			},
		]);
		const pending = rows[1]!;
		await store.claimDebitOperation(ctx.db, pending.id, "worker", 60);
		expect(
			await store.recordDebitCollection(ctx.db, pending.id, "other-worker", {
				collectedAmount: 50n,
				shortfall: 150n,
			}),
		).toBe(false);
		expect(
			await store.recordDebitCollection(ctx.db, pending.id, "worker", {
				collectedAmount: 50n,
				shortfall: 150n,
			}),
		).toBe(true);
		expect(await store.completeDebitOperation(ctx.db, pending.id, "worker")).toBe(true);
		const [operation] = await store.openDebitOperations(ctx.db, "buffer");
		expect(operation).toBeUndefined();
		const after = await ctx.db.select().from(debitOperations).orderBy(debitOperations.id);
		expect(after[0]).toEqual(rows[0]);
		expect(after[1]).toMatchObject({
			amount: "200",
			collectedAmount: "50",
			shortfall: "150",
			status: "completed",
			rawTransaction: "0xef",
		});
	} finally {
		await ctx.cleanup();
	}
});
