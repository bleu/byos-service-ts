import { eq, sql } from "drizzle-orm";
import type { Address, Hex } from "viem";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createTestDb, type TestContext } from "../../../test/setup.js";
import { createDb } from "../../db/index.js";
import {
	debitOperations,
	penaltyEntries,
	proposalsLog,
	settlementAttempts,
} from "../../db/schema.js";
import {
	accumulatePenalty,
	pendingPenaltyBalance,
	runPenaltyCollections,
} from "../penalty-ledger.js";
import { RETRY_RECONCILIATION_REASON } from "../settlement-attempts.js";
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
async function liability(address: Address, amount: bigint, db = ctx.db) {
	const proposalId = id++;
	await db.insert(proposalsLog).values({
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
		db,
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

it("uses reserved penalty and delivery debits when deciding to collect a new liability", async () => {
	const address = "0x5555555555555555555555555555555555555555";
	const reserved = await liability(address, 60n);
	const [source] = await ctx.db
		.select()
		.from(debitOperations)
		.where(eq(debitOperations.sourceId, `proposal:${reserved}`));
	await ctx.db
		.update(penaltyEntries)
		.set({ collectionOperationId: source!.id })
		.where(eq(penaltyEntries.sourceOperationId, source!.id));
	await ctx.db
		.update(debitOperations)
		.set({ status: "needs_reconciliation" })
		.where(eq(debitOperations.id, source!.id));
	await store.insertBufferEntry(ctx.db, {
		subSolver: address,
		proposalId: reserved,
		orderUid: `0x${"11".repeat(56)}`,
		buyToken: address,
		delta: "1",
		gap: "1",
		nativeTokenAmount: "30",
	});
	await store.reserveBufferBatch(ctx.db, address, 10n);
	await liability(address, 20n);
	const collect = collector(address, 600n);
	await collect.run();
	expect(collect.calls).toEqual([20n]);
	expect(await pendingPenaltyBalance(ctx.db, address)).toBe(60n);
	await ctx.db
		.update(penaltyEntries)
		.set({ closed: true })
		.where(eq(penaltyEntries.sourceOperationId, source!.id));
});

it.each([null, "succeeded"])(
	"resumes mixed batches atomically with attempt outcome %s",
	async (outcome) => {
		const address =
			outcome === null
				? "0x6666666666666666666666666666666666666666"
				: "0x7777777777777777777777777777777777777777";
		const revertedId = await liability(address, 100n);
		const orderUid = `0x${"11".repeat(56)}`;
		const [attempt] = await ctx.db
			.insert(settlementAttempts)
			.values({
				attemptKey: `attempt-for-${address}`,
				auctionId: 1,
				subSolver: address,
				proposalId: revertedId,
				orderUid,
				amount: "50",
				penaltyCap: "50",
				auctionGasPrice: "0",
				policyVersion: "confirmed-abandonment-v2",
				startedAt: new Date(),
				abandonedAt: new Date(),
				abandonmentKind: "fail",
				status: "needs_reconciliation",
				reconciliationReason: RETRY_RECONCILIATION_REASON,
				outcome,
			})
			.returning();
		await accumulatePenalty(
			ctx.db,
			{
				sourceKind: "non-settlement",
				sourceId: `attempt:${attempt!.id}`,
				subSolver: address,
				amount: 50n,
				reason,
			},
			revertedId,
			attempt!.id,
		);
		const batch = await store.createDebitOperation(ctx.db, {
			sourceKind: "penalty-batch",
			sourceId: `mixed:${address}`,
			subSolver: address,
			amount: 150n,
			reason,
		});
		await ctx.db
			.update(penaltyEntries)
			.set({ collectionOperationId: batch.id })
			.where(eq(penaltyEntries.proposalId, revertedId));
		await ctx.db
			.update(debitOperations)
			.set({
				status: "needs_reconciliation",
				attemptCount: 10,
				rawTransaction: "0x1234",
			})
			.where(eq(debitOperations.id, batch.id));

		expect(await store.resumeDebitOperation(ctx.db, batch.id)).toBe(outcome === null);
		const [current] = await ctx.db
			.select()
			.from(settlementAttempts)
			.where(eq(settlementAttempts.id, attempt!.id));
		const [operation] = await ctx.db
			.select()
			.from(debitOperations)
			.where(eq(debitOperations.id, batch.id));
		expect(current?.status).toBe(outcome === null ? "eligible" : "needs_reconciliation");
		expect(operation).toMatchObject({
			status: outcome === null ? "pending" : "needs_reconciliation",
			attemptCount: outcome === null ? 0 : 10,
			rawTransaction: "0x1234",
		});
		if (outcome === null) {
			const collect = collector(address);
			await collect.run();
			expect(collect.calls).toEqual([150n]);
		}
	},
);

it("continues outbox delivery when the first event fails to enqueue", async () => {
	const address = "0x8888888888888888888888888888888888888888";
	const first = await liability(address, 60n);
	const second = await liability(address, 60n);
	// Collect and retain both events before exercising delivery in isolation.
	const events = new Map<number, unknown>();
	await runPenaltyCollections({
		db: ctx.db,
		minCollateral: 500n,
		collect: async (operation) => {
			const owner = "audit-fixture";
			await store.claimDebitOperation(ctx.db, operation.id, owner, 60);
			return {
				operationId: operation.id,
				hash: reason,
				owner,
				requestedAmount: 120n,
				collectedAmount: 120n,
				shortfall: 0n,
			};
		},
		audit: (event) => {
			if (event.kind.type === "penalized") events.set(event.kind.proposalId, event);
			throw new Error("Redis unavailable");
		},
		onError: () => {},
	});
	expect(events.has(first)).toBe(true);
	expect(events.has(second)).toBe(true);
	const audit = vi.fn();
	await runPenaltyCollections({
		db: ctx.db,
		minCollateral: 500n,
		collect: async () => null,
		audit,
	});
	expect(audit).toHaveBeenCalledTimes(2);
});

it("keeps a new liability outside a reserved batch and never recollects a partial shortfall", async () => {
	const address = "0x8888888888888888888888888888888888888888";
	const first = await liability(address, 60n);
	const second = await liability(address, 40n);
	const writer = createDb(ctx.url);
	let third: number | undefined;
	const collect = vi.fn(async (operation: store.DebitOperation) => {
		// Reserve has committed by the time collection starts. Insert via another connection.
		third = await liability(address, 20n, writer.db);
		const owner = "partial-collector";
		await store.claimDebitOperation(ctx.db, operation.id, owner, 60);
		expect(
			await store.recordDebitCollection(ctx.db, operation.id, owner, {
				collectedAmount: 70n,
				shortfall: 30n,
			}),
		).toBe(true);
		return {
			operationId: operation.id,
			owner,
			hash: reason,
			requestedAmount: operation.amount,
			collectedAmount: 70n,
			shortfall: 30n,
		};
	});
	const worker = {
		db: ctx.db,
		minCollateral: 500n,
		effectiveBalance: async () => 10_000n,
		collect,
		audit: async () => {},
	};
	try {
		await runPenaltyCollections(worker);
		expect(collect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ amount: 100n }));
		const batch = collect.mock.calls[0]?.[0];
		const entries = await ctx.db.select().from(penaltyEntries).orderBy(penaltyEntries.id);
		expect(
			entries.filter((entry) => [first, second, third].includes(entry.proposalId)),
		).toMatchObject([
			{ proposalId: first, collectionOperationId: batch?.id, closed: true },
			{ proposalId: second, collectionOperationId: batch?.id, closed: true },
			{ proposalId: third, collectionOperationId: null, closed: false },
		]);
		const sources = await ctx.db
			.select()
			.from(debitOperations)
			.where(eq(debitOperations.subSolver, address));
		expect(sources).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					sourceId: `proposal:${first}`,
					collectedAmount: "60",
					shortfall: "0",
				}),
				expect.objectContaining({
					sourceId: `proposal:${second}`,
					collectedAmount: "10",
					shortfall: "30",
				}),
				expect.objectContaining({
					sourceId: `proposal:${third}`,
					collectedAmount: null,
					shortfall: null,
				}),
			]),
		);
		expect(await pendingPenaltyBalance(ctx.db, address)).toBe(20n);
		const toppedUp = collector(address, 20_000n);
		await toppedUp.run();
		expect(toppedUp.calls).toEqual([]);
		await liability(address, 80n, writer.db);
		await toppedUp.run();
		expect(toppedUp.calls).toEqual([100n]);
		expect(await pendingPenaltyBalance(ctx.db, address)).toBe(0n);
	} finally {
		await writer.client.end();
	}
});
