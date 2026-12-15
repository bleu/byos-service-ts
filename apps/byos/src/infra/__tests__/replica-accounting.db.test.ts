import { eq } from "drizzle-orm";
import { keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestContext } from "../../../test/setup.js";
import { bufferEntries, proposals } from "../../db/schema.js";
import * as store from "../storage.js";

let ctx: TestContext;
beforeAll(async () => {
	ctx = await createTestDb();
	await ctx.db.insert(proposals).values(
		[1, 2, 3].map((id) => ({
			id,
			subSolver: "0x1111111111111111111111111111111111111111",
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
const reason = `0x${"22".repeat(32)}` as const;
function entry(proposalId: number, amount: bigint) {
	return {
		subSolver,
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
		await store.insertBufferEntry(ctx.db, entry(2, 20n));
		const batches = await Promise.all(
			Array.from({ length: 4 }, () => store.reserveBufferBatch(ctx.db, subSolver, 10n)),
		);
		const reserved = batches.filter((batch) => batch !== null);
		expect(reserved).toHaveLength(1);
		expect(reserved[0]?.amount).toBe(35n);
		expect(await store.outstandingBufferBalance(ctx.db, subSolver)).toBe(0n);
		expect((await store.fetchInflightDataBySubSolver(ctx.db, subSolver)).bufferBalance).toBe(35n);
		await store.insertBufferEntry(ctx.db, entry(3, 25n));
		const next = await store.reserveBufferBatch(ctx.db, subSolver, 10n);
		expect(next?.amount).toBe(25n);
		expect(next?.sourceId).not.toBe(reserved[0]?.sourceId);
	});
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

it("does not reserve a different signer's legacy nonce space during account rotation", async () => {
	const old = privateKeyToAccount(`0x${"01".repeat(32)}`);
	const next = privateKeyToAccount(`0x${"02".repeat(32)}`);
	const legacy = await store.createDebitOperation(ctx.db, {
		sourceKind: "revert",
		sourceId: "legacy:rotation",
		subSolver,
		amount: 1n,
		reason,
	});
	await store.claimDebitOperation(ctx.db, legacy.id, "legacy", 60);
	const raw = await old.signTransaction({
		chainId: 1,
		type: "eip1559",
		nonce: 99,
		gas: 150_000n,
		maxFeePerGas: 2n,
		maxPriorityFeePerGas: 1n,
		to: subSolver,
		value: 0n,
	});
	await store.persistSignedDebit(ctx.db, legacy.id, "legacy", raw, keccak256(raw));
	const fresh = await store.createDebitOperation(ctx.db, {
		sourceKind: "revert",
		sourceId: "new:rotation",
		subSolver,
		amount: 1n,
		reason,
	});
	await store.claimDebitOperation(ctx.db, fresh.id, "fresh", 60);
	expect(
		await store.reserveOperatorNonce(
			ctx.db,
			fresh.id,
			"fresh",
			`1:${next.address.toLowerCase()}`,
			3,
		),
	).toBe(3);
});
