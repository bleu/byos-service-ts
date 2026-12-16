import { readFileSync } from "node:fs";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestContext } from "../../../test/setup.js";
import { bufferEntries, debitOperations, proposals } from "../../db/schema.js";
import * as store from "../storage.js";

let ctx: TestContext;
beforeAll(async () => {
	ctx = await createTestDb();
	await ctx.db.insert(proposals).values(
		[1, 2, 3, 4].map((id) => ({
			id,
			subSolver: id === 1 ? subSolver : isolated,
			orderUid: `0x${id.toString(16).padStart(112, "0")}`,
			orderUidHash: `0x${"33".repeat(32)}`,
			sellAmount: "1",
			minBuyAmount: "1",
			quoteBuyAmount: "1",
			sellToken: "0x1111111111111111111111111111111111111111",
			buyToken: "0x2222222222222222222222222222222222222222",
			interactions: [],
			interactionsHash: `0x${"44".repeat(32)}`,
			validUntil: "9999999999",
			nonce: String(id),
			signature: "0xab",
			status: "settled",
		})),
	);
});
afterAll(async () => {
	await ctx.cleanup();
});
const subSolver = "0x1111111111111111111111111111111111111111" as const;
const isolated = "0x2222222222222222222222222222222222222222" as const;
const reason = `0x${"22".repeat(32)}` as const;
function entry(
	proposalId: number,
	amount: bigint,
	owner = proposalId === 1 ? subSolver : isolated,
) {
	return {
		subSolver: owner,
		proposalId,
		orderUid: `0x${"33".repeat(56)}`,
		buyToken: subSolver,
		delta: "1",
		gap: "1",
		nativeTokenAmount: amount.toString(),
	};
}

describe("replica accounting", () => {
	it("concurrent insertion records one canonical delivery entry", async () => {
		const ids = await Promise.all(
			Array.from({ length: 8 }, () => store.insertBufferEntry(ctx.db, entry(1, 15n))),
		);
		expect(new Set(ids).size).toBe(1);
		const rows = await ctx.db.select().from(bufferEntries).where(eq(bufferEntries.proposalId, 1));
		expect(rows).toHaveLength(1);
	});
	it("overlapping selectors reserve disjoint exact batches and preserve admission exposure", async () => {
		await store.insertBufferEntry(ctx.db, entry(2, 15n));
		await store.insertBufferEntry(ctx.db, entry(3, 20n));
		const batches = await Promise.all(
			Array.from({ length: 4 }, () => store.reserveBufferBatch(ctx.db, isolated, 10n)),
		);
		const reserved = batches.filter((batch) => batch !== null);
		expect(reserved).toHaveLength(1);
		expect(reserved[0]?.amount).toBe(35n);
		expect(await store.outstandingBufferBalance(ctx.db, isolated)).toBe(0n);
		await store.insertBufferEntry(ctx.db, entry(4, -200n));
		expect(await store.outstandingBufferBalance(ctx.db, isolated)).toBe(-200n);
		expect((await store.fetchInflightDataBySubSolver(ctx.db, isolated)).bufferBalance).toBe(35n);
	});
	it.each(["buffer", "penalty-batch"])(
		"deduplicates large %s source keys without losing membership",
		async (sourceKind) => {
			const ids = Array.from({ length: 2000 }, (_, i) => 10_000 + i).join(",");
			const sourceId =
				sourceKind === "buffer" ? `subsolver:${subSolver}:entries:${ids}` : `entries:${ids}`;
			const input = { sourceKind, sourceId, subSolver, amount: 2000n, reason };
			const [first, retry] = await Promise.all([
				store.createDebitOperation(ctx.db, input),
				store.createDebitOperation(ctx.db, input),
			]);
			expect(retry.id).toBe(first.id);
			expect(retry.sourceId).toBe(sourceId);
		},
	);
	it("different operations reserve different nonces despite the same RPC pending nonce", async () => {
		const ops = await Promise.all(
			[1, 2].map((id) =>
				store.createDebitOperation(ctx.db, {
					sourceKind: "revert",
					sourceId: `nonce:${id}`,
					subSolver,
					amount: 1n,
					reason,
				}),
			),
		);
		await Promise.all(ops.map((op) => store.claimDebitOperation(ctx.db, op.id, "owner", 60)));
		const nonces = await Promise.all(
			ops.map((op) => store.reserveOperatorNonce(ctx.db, op.id, "owner", "1:operator", 7)),
		);
		expect([...nonces].sort()).toEqual([7, 8]);
		expect(await store.reserveOperatorNonce(ctx.db, ops[0]!.id, "owner", "1:operator", 100)).toBe(
			nonces[0],
		);
	});
	it("rejects stale owners and does not change a reserved operation's signer", async () => {
		const op = await store.createDebitOperation(ctx.db, {
			sourceKind: "revert",
			sourceId: "nonce:stale",
			subSolver,
			amount: 1n,
			reason,
		});
		await store.claimDebitOperation(ctx.db, op.id, "current", 60);
		await expect(
			store.reserveOperatorNonce(ctx.db, op.id, "stale", "1:operator", 7),
		).rejects.toThrow("lease expired");
		await store.reserveOperatorNonce(ctx.db, op.id, "current", "1:operator", 7);
		await expect(
			store.reserveOperatorNonce(ctx.db, op.id, "current", "2:other", 0),
		).rejects.toThrow("identity changed");
	});
});

it.each([null, "0xab"])(
	"rejects unfinished debit membership after earlier cleanup (bytes: %s)",
	async (bytes) => {
		const [stored] = await ctx.db
			.insert(debitOperations)
			.values({
				sourceKind: "buffer",
				sourceId: `subsolver:${subSolver}:entries:2147483647,2147483646`,
				subSolver,
				amount: "300",
				reason,
				rawTransaction: bytes,
				status: bytes ? "broadcasting" : "pending",
			})
			.returning();
		const migration = readFileSync(
			new URL("../../../drizzle/0025_financial_review.sql", import.meta.url),
			"utf8",
		);
		const guard = migration.split("--> statement-breakpoint").at(-1)!;
		try {
			await expect(ctx.db.execute(sql.raw(guard))).rejects.toThrow(
				"Unfinished buffer debit membership or amount requires manual reconciliation",
			);
			const [operation] = await ctx.db
				.select()
				.from(debitOperations)
				.where(eq(debitOperations.id, stored!.id));
			expect(operation).toMatchObject({
				amount: "300",
				rawTransaction: bytes,
				status: stored!.status,
			});
		} finally {
			await ctx.db.delete(debitOperations).where(eq(debitOperations.id, stored!.id));
		}
	},
);
