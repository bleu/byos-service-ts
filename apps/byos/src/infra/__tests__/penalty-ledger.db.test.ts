import { eq, sql } from "drizzle-orm";
import type { Address, Hex } from "viem";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createTestDb, type TestContext } from "../../../test/setup.js";
import { debitOperations, proposalsLog } from "../../db/schema.js";
import {
	accumulatePenalty,
	pendingPenaltyBalance,
	runPenaltyCollections,
} from "../penalty-ledger.js";
import * as store from "../storage.js";

let ctx: TestContext;
beforeAll(async () => {
	ctx = await createTestDb();
});
afterAll(async () => {
	await ctx.cleanup();
});
const reason = `0x${"44".repeat(32)}` as Hex;
let id = 100;
async function liability(address: Address, amount: bigint) {
	const proposalId = id++;
	await ctx.db
		.insert(proposalsLog)
		.values({
			id: proposalId,
			subSolver: address,
			orderUid: `0x${proposalId.toString(16).padStart(112, "0")}`,
			orderUidHash: reason,
			sellAmount: "1",
			minBuyAmount: "1",
			quoteBuyAmount: "1",
			sellToken: address,
			buyToken: address,
			interactions: [],
			interactionsHash: reason,
			validUntil: "9999999999",
			nonce: String(proposalId),
			signature: "0xab",
			status: "settleFailed",
			rejectionReason: "SettlementReverted",
			settlementTxHash: reason,
		});
	await accumulatePenalty(
		ctx.db,
		{
			sourceKind: "revert",
			sourceId: `proposal:${proposalId}`,
			subSolver: address,
			amount,
			reason,
		},
		proposalId,
	);
	return proposalId;
}
function collector(address: Address, effectiveBalance = 10_000n, collected?: bigint) {
	const calls: bigint[] = [];
	const audits: unknown[] = [];
	const run = () =>
		runPenaltyCollections({
			db: ctx.db,
			minCollateral: 500n,
			effectiveBalance: async () => effectiveBalance,
			collect: async (operation) => {
				calls.push(operation.amount);
				const owner = `worker-${operation.id}`;
				await store.claimDebitOperation(ctx.db, operation.id, owner, 60);
				const value = collected ?? operation.amount;
				await store.recordDebitCollection(ctx.db, operation.id, owner, {
					collectedAmount: value,
					shortfall: operation.amount - value,
				});
				return {
					operationId: operation.id,
					owner,
					hash: reason,
					requestedAmount: operation.amount,
					collectedAmount: value,
					shortfall: operation.amount - value,
				};
			},
			audit: (event) => {
				audits.push(event);
			},
		});
	return { run, calls, audits, address };
}
it("accumulates below threshold, reserves collateral, and collects the exact full batch at equality", async () => {
	const address = "0x1111111111111111111111111111111111111111";
	const collect = collector(address);
	await liability(address, 60n);
	await collect.run();
	expect(collect.calls).toEqual([]);
	expect(await pendingPenaltyBalance(ctx.db, address)).toBe(60n);
	expect((await store.fetchInflightDataBySubSolver(ctx.db, address)).penaltyBalance).toBe(60n);
	await liability(address, 40n);
	await Promise.all([collect.run(), collect.run()]);
	expect(collect.calls).toEqual([100n]);
	expect(await pendingPenaltyBalance(ctx.db, address)).toBe(0n);
});
it("collects below threshold when liabilities reduce available collateral below minimum", async () => {
	const address = "0x2222222222222222222222222222222222222222";
	await liability(address, 20n);
	const collect = collector(address, 500n);
	await collect.run();
	expect(collect.calls).toEqual([20n]);
});
it("does not collect solely because a below-threshold liability is old", async () => {
	const address = "0x3333333333333333333333333333333333333333";
	await liability(address, 10n);
	await ctx.db
		.update(debitOperations)
		.set({ createdAt: sql`now() - interval '30 days'` })
		.where(eq(debitOperations.subSolver, address));
	const collect = collector(address);
	await collect.run();
	expect(collect.calls).toEqual([]);
	expect(await pendingPenaltyBalance(ctx.db, address)).toBe(10n);
	// Close this fixture so it does not participate in later global worker ticks.
	const drain = collector(address, 0n);
	await drain.run();
});
it("closes a partial collection without reserving debt against later deposits", async () => {
	const address = "0x4444444444444444444444444444444444444444";
	await liability(address, 150n);
	const collect = collector(address, 10_000n, 50n);
	await collect.run();
	await collect.run();
	expect(collect.calls).toEqual([150n]);
	expect(await pendingPenaltyBalance(ctx.db, address)).toBe(0n);
	expect(await store.collateralEpoch(ctx.db, address)).toBe("1");
});
