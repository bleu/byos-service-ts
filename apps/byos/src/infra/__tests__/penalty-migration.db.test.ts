import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { createTestDb } from "../../../test/setup.js";
import { debitOperations, settlementAttempts } from "../../db/schema.js";

it("migration 0016 parks unfinished legacy charges without erasing signed bytes or backfilling liability", async () => {
	const ctx = await createTestDb();
	try {
		// Restore the table layout immediately before 0016, then apply the actual SQL.
		await ctx.db.execute(
			sql`DROP TABLE penalty_entries, settlement_notifications, settlement_attempt_members, settlement_attempts`,
		);
		const base = {
			sourceKind: "non-settlement",
			subSolver: `0x${"11".repeat(20)}`,
			amount: "1000",
			reason: `0x${"22".repeat(32)}`,
		};
		await ctx.db.insert(debitOperations).values([
			{ ...base, sourceId: "penalty:1", status: "pending" },
			{
				...base,
				sourceId: "penalty:2",
				status: "broadcasting",
				rawTransaction: "0xab",
				transactionHash: `0x${"33".repeat(32)}`,
				leaseOwner: "old-worker",
				leaseExpiresAt: new Date(Date.now() + 60000),
			},
			{ ...base, sourceId: "penalty:3", status: "completed", rawTransaction: "0xcd" },
			{ ...base, sourceKind: "revert", sourceId: "proposal:4", status: "pending" },
		]);
		const migration = readFileSync(
			new URL("../../../drizzle/0016_evidence_backed_penalties.sql", import.meta.url),
			"utf8",
		);
		for (const statement of migration.split("--> statement-breakpoint"))
			await ctx.db.execute(sql.raw(statement));
		const rows = await ctx.db.select().from(debitOperations).orderBy(debitOperations.id);
		expect(rows.map((row) => row.status)).toEqual([
			"needs_reconciliation",
			"needs_reconciliation",
			"completed",
			"pending",
		]);
		expect(rows[1]?.rawTransaction).toBe("0xab");
		expect(rows[1]?.transactionHash).toBe(`0x${"33".repeat(32)}`);
		expect(rows[1]?.leaseOwner).toBeNull();
		expect(rows[1]?.leaseExpiresAt).toBeNull();
		expect(
			await ctx.db.select({ id: settlementAttempts.id }).from(settlementAttempts),
		).toHaveLength(0);
	} finally {
		await ctx.cleanup();
	}
});

it("migration 0017 preserves frozen attempts and signed debits and enforces the cancellation allowance", async () => {
	const ctx = await createTestDb();
	try {
		// Restore the pre-0017 financial constraint and layout.
		await ctx.db.execute(
			sql.raw(`
			ALTER TABLE settlement_attempts DROP CONSTRAINT settlement_attempt_eligibility;
			ALTER TABLE settlement_attempts DROP COLUMN auction_gas_price;
			ALTER TABLE settlement_attempts ADD CONSTRAINT settlement_attempt_eligibility CHECK (
				status <> 'eligible' OR (started_at IS NOT NULL AND abandoned_at IS NOT NULL
				AND abandonment_kind IS NOT NULL AND abandonment_kind IN ('cancelled', 'expired', 'fail')
				AND amount IS NOT NULL AND penalty_cap IS NOT NULL AND outcome IS NULL
				AND amount::numeric > 0 AND amount::numeric = trunc(penalty_cap::numeric / 10))
			);
			INSERT INTO settlement_attempts
				(attempt_key, auction_id, sub_solver, proposal_id, order_uid, penalty_cap,
				amount, policy_version, started_at, abandoned_at, abandonment_kind, status)
			VALUES ('existing', 1, 'sub-solver', 1, 'uid', '10000', '1000',
				'confirmed-abandonment-v1', now(), now(), 'cancelled', 'eligible');
		`),
		);
		const [operation] = await ctx.db
			.insert(debitOperations)
			.values({
				sourceKind: "non-settlement",
				sourceId: "attempt:1",
				subSolver: "sub-solver",
				amount: "1000",
				reason: "reason",
				status: "broadcasting",
				rawTransaction: "0xab",
				transactionHash: `0x${"33".repeat(32)}`,
			})
			.returning();
		const migration = readFileSync(
			new URL("../../../drizzle/0017_non_settlement_gas_allowance.sql", import.meta.url),
			"utf8",
		);
		for (const statement of migration.split("--> statement-breakpoint"))
			await ctx.db.execute(sql.raw(statement));
		expect(await ctx.db.select().from(debitOperations)).toEqual([operation]);
		expect((await ctx.db.select().from(settlementAttempts))[0]).toMatchObject({
			status: "eligible",
			policyVersion: "confirmed-abandonment-v1",
			amount: "1000",
			auctionGasPrice: null,
		});

		const base = {
			auctionId: 2,
			subSolver: "sub-solver",
			proposalId: 2,
			orderUid: "uid",
			penaltyCap: "10000",
			auctionGasPrice: "2",
			amount: "60000",
			policyVersion: "confirmed-abandonment-v2",
			startedAt: new Date(),
			abandonedAt: new Date(),
			abandonmentKind: "cancelled",
			status: "eligible",
		};
		await ctx.db.insert(settlementAttempts).values({ ...base, attemptKey: "valid-v2" });
		await ctx.db.insert(settlementAttempts).values({
			...base,
			attemptKey: "valid-zero-cap",
			penaltyCap: "0",
			amount: "50000",
		});
		const invalid = [
			{ amount: "1000" },
			{ auctionGasPrice: null },
			{ auctionGasPrice: "-1" },
			{ auctionGasPrice: "invalid" },
			{ penaltyCap: "-1" },
			{ policyVersion: "unknown" },
			{ startedAt: null },
			{ abandonedAt: null },
			{ abandonmentKind: "solverOutbid" },
			{ outcome: "success" },
			{ outcome: "revert" },
			{ penaltyCap: null },
			{ amount: null },
		];
		for (const [index, overrides] of invalid.entries()) {
			await expect(
				ctx.db.insert(settlementAttempts).values({
					...base,
					...overrides,
					attemptKey: `invalid-${index}`,
				}),
			).rejects.toThrow();
		}
	} finally {
		await ctx.cleanup();
	}
});
