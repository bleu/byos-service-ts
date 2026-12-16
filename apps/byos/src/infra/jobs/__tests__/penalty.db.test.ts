import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import pino from "pino";
import type { Address, Hex } from "viem";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TestContext } from "../../../../test/setup.js";
import { createTestDb } from "../../../../test/setup.js";
import { createDb } from "../../../db/index.js";
import {
	auditEvents,
	bufferEntries,
	debitOperations,
	deliveryObservations,
	penaltyEntries,
	proposals,
	proposalsLog,
	settlementAttempts,
} from "../../../db/schema.js";
import type { AuditEvent } from "../../../domain/audit.js";
import type { DebitEscrow } from "../../../domain/penalty.js";
import { insertAuditEvent } from "../../audit.js";
import type { Candidate } from "../../candidate-store.js";
import { runEscrowIncidents } from "../../escrow-incidents.js";
import { recordSettlementNotification } from "../../settlement-attempts.js";
import * as store from "../../storage.js";
import { runBufferDebits, runNonSettlementDebits, runRevertDebits } from "../penalty.js";

let ctx: TestContext;

beforeAll(async () => {
	ctx = await createTestDb();
});

afterAll(async () => {
	await ctx.cleanup();
});

const logger = pino({ level: "silent" });

/** c_l for mainnet: 0.010 ETH — same constant the Rust tests use. */
const C_L = 10_000_000_000_000_000n;
const PENALTY_TX: Hex = `0x${"77".repeat(32)}`;

const SUB_SOLVER = "0xe05fcc23807536bee418f142d19fa0d21bb0cff7" as Address;
const SELL_TOKEN = "0xb1f1ee126e9c96231cc3d3fad7c08b4cf873b1f1" as Address;
const BUY_TOKEN = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48" as Address;
const TRAMPOLINE = "0x0000000000000000000000000000000000001234" as Address;
const ETHER = 10n ** 18n;

let idCounter = 1;
let nonceCounter = 0n;

const BASE_SOLUTION_PRICES: store.SolutionPrices = {
	sellTokenRefPrice: ETHER.toString(),
	surplusTokenRefPrice: ETHER.toString(),
	auctionGasPrice: "1000000000",
	clearingPrices: {},
};

function sampleCandidate(overrides?: Partial<Candidate>): Candidate {
	const uid = idCounter.toString(16).padStart(2, "0");
	return {
		id: idCounter++,
		subSolver: SUB_SOLVER,
		orderUid: `0x${uid.repeat(56)}`,
		orderUidHash: `0x${"cc".repeat(32)}` as Hex,
		sellAmount: 1_000_000n,
		minBuyAmount: 990_000n,
		quoteBuyAmount: 990_000n,
		gasLimit: 1_000_000n,
		sellToken: SELL_TOKEN,
		buyToken: BUY_TOKEN,
		interactions: [],
		interactionsHash: `0x${"dd".repeat(32)}` as Hex,
		validUntil: BigInt(Math.floor(Date.now() / 1000) + 3600),
		nonce: nonceCounter++,
		signature: `0x${"ee".repeat(65)}` as Hex,
		auctionId: 1,
		gasUsed: 100_000n,
		estimatedGas: 100_000n,
		trampoline: TRAMPOLINE,
		simulationBuyAmount: null,
		sellTokenRefPrice: ETHER.toString(),
		createdAt: new Date(),
		...overrides,
	};
}

/**
 * Inserts a proposal and drives it to settleFailed with a unique settlement tx.
 */
async function settleFailedProposal(
	subSolver = SUB_SOLVER,
	db = ctx.db,
): Promise<{ id: number; tx: Hex }> {
	const candidate = sampleCandidate({ subSolver });
	await store.insertAsSubmitted(db, candidate, ETHER.toString(), BASE_SOLUTION_PRICES);
	const tx: Hex = `0x${candidate.id.toString(16).padStart(64, "0")}`;
	const submitted = (await store.get(db, candidate.id))!;
	await store.applySettlementOutcome(db, submitted, { kind: "reverted", txHash: tx });
	return { id: candidate.id, tx };
}

function config(operator: DebitEscrow | LegacyDebitEscrow, events: AuditEvent[] = []) {
	return {
		db: ctx.db,
		operator: "debit" in operator ? durableTestOperator(operator) : operator,
		collateralRatioBps: 0n,
		minCollateral: C_L,
		workerId: "test-worker",
		onAuditEvent: (event: AuditEvent) => {
			events.push(event);
		},
		logger,
	};
}

type LegacyDebitEscrow = Omit<
	DebitEscrow,
	"signDebit" | "broadcastSignedDebit" | "debitOutcome"
> & {
	debit(subSolver: Address, amount: bigint, reason: Hex): Promise<Hex>;
	testDebitHash?: Hex;
};

function durableTestOperator(operator: LegacyDebitEscrow): DebitEscrow {
	const hash = operator.testDebitHash ?? PENALTY_TX;
	const rawTransaction = `0x${"ab".repeat(96)}` as Hex;
	let landed = false;
	let collectedAmount = 0n;

	return {
		settlementCost: operator.settlementCost,
		readExecutedDelta: operator.readExecutedDelta,
		async signDebit(subSolver, amount, reason) {
			await operator.debit(subSolver, amount, reason);
			collectedAmount = amount;
			landed = true;
			return { rawTransaction, hash };
		},
		async broadcastSignedDebit() {
			return hash;
		},
		async debitOutcome() {
			return landed ? { status: "succeeded", collectedAmount, shortfall: 0n } : null;
		},
	};
}

/** Model signing, broadcast, and confirmation separately; signing cannot collect funds. */
function collectionOperator(collectedAmount: bigint) {
	const rawTransaction = `0x${"ac".repeat(96)}` as Hex;
	let requestedAmount = 0n;
	let broadcast = false;
	return {
		settlementCost: async () => 500n,
		readExecutedDelta: async (_hash: Hex) => 0n,
		signDebit: vi.fn(async (_subSolver: Address, amount: bigint, _reason: Hex) => {
			requestedAmount = amount;
			return { rawTransaction, hash: PENALTY_TX };
		}),
		broadcastSignedDebit: vi.fn(async (bytes: Hex) => {
			expect(bytes).toBe(rawTransaction);
			broadcast = true;
			return PENALTY_TX;
		}),
		debitOutcome: vi.fn(async (_hash: Hex, _expected: { subSolver: Address; reason: Hex }) =>
			broadcast
				? {
						status: "succeeded" as const,
						collectedAmount,
						shortfall: requestedAmount - collectedAmount,
					}
				: null,
		),
	} satisfies DebitEscrow;
}

describe("revert debits", () => {
	it("collects once when two workers start with the same unprocessed reverted settlement", async () => {
		const shared = await createTestDb();
		const replicaA = createDb(shared.url);
		const replicaB = createDb(shared.url);
		try {
			const { id, tx } = await settleFailedProposal(SUB_SOLVER, shared.db);
			const amount = C_L + 500n;
			const operator = collectionOperator(amount);
			let releasePricing!: () => void;
			const pricingGate = new Promise<void>((resolve) => {
				releasePricing = resolve;
			});
			// Both workers must see the unprocessed row before either can create a liability.
			const settlementCost = vi.fn(async (_tx: Hex) => {
				await pricingGate;
				return 500n;
			});
			const worker = config({
				...operator,
				settlementCost,
				nonceContext: async () => ({ key: "1:shared-operator", pendingNonce: 7 }),
			});
			const ticks = Promise.all([
				runRevertDebits({ ...worker, db: replicaA.db, workerId: "replica-a" }, new Map()),
				runRevertDebits({ ...worker, db: replicaB.db, workerId: "replica-b" }, new Map()),
			]);
			try {
				await vi.waitFor(() => {
					expect(settlementCost.mock.calls).toEqual([[tx], [tx]]);
				});
				expect(await shared.db.select().from(debitOperations)).toHaveLength(0);
			} finally {
				releasePricing();
				await ticks;
			}

			expect(operator.signDebit).toHaveBeenCalledTimes(1);
			expect(operator.broadcastSignedDebit).toHaveBeenCalledTimes(1);
			const operations = await shared.db.select().from(debitOperations);
			expect(operations).toHaveLength(1);
			const [debit] = operations;
			expect(debit).toMatchObject({
				sourceKind: "revert",
				sourceId: `proposal:${id}`,
				status: "completed",
				amount: amount.toString(),
				collectedAmount: amount.toString(),
				shortfall: "0",
				transactionHash: PENALTY_TX,
				operatorNonce: 7,
			});
			expect(await shared.db.select().from(penaltyEntries)).toMatchObject([
				{
					proposalId: id,
					sourceOperationId: debit?.id,
					collectionOperationId: debit?.id,
					closed: true,
				},
			]);
			expect((await store.getIncludingLog(shared.db, id))?.penaltyTxHash).toBe(PENALTY_TX);
		} finally {
			await Promise.all([replicaA.client.end(), replicaB.client.end()]);
			await shared.cleanup();
		}
	});

	it.each([100n, 0n])(
		"records a revert collection of %s once without carrying debt",
		async (collected) => {
			const { id } = await settleFailedProposal();
			const requested = C_L + 500n;
			const events: AuditEvent[] = [];
			const operator = collectionOperator(collected);
			const worker = config(operator, events);
			await runRevertDebits(worker, new Map());
			await runRevertDebits(worker, new Map());
			expect(operator.signDebit).toHaveBeenCalledExactlyOnceWith(
				SUB_SOLVER,
				requested,
				expect.any(String),
			);
			expect(operator.broadcastSignedDebit).toHaveBeenCalledTimes(1);
			await expect(operator.debitOutcome.mock.results[0]?.value).resolves.toBeNull();
			const relevant = events.filter(
				(e) => e.kind.type === "penalized" && e.kind.proposalId === id,
			);
			expect(relevant).toHaveLength(1);
			expect(relevant[0]?.kind).toMatchObject({
				amount: collected,
				requestedAmount: requested,
				shortfall: requested - collected,
			});
			const [operation] = await ctx.db
				.select()
				.from(debitOperations)
				.where(eq(debitOperations.sourceId, `proposal:${id}`));
			expect(operation).toMatchObject({
				status: "completed",
				amount: requested.toString(),
				collectedAmount: collected.toString(),
				shortfall: (requested - collected).toString(),
			});
		},
	);

	it.each(["database error", "lost lease"])(
		"recovers the same debit after collection persistence fails: %s",
		async (failure) => {
			const { id } = await settleFailedProposal();
			const requested = C_L + 500n;
			const events: AuditEvent[] = [];
			const operator = collectionOperator(100n);
			const worker = config(operator, events);
			const persist = vi.spyOn(store, "recordDebitCollection");
			if (failure === "database error") persist.mockRejectedValueOnce(new Error("DB unavailable"));
			else persist.mockResolvedValueOnce(false);
			try {
				await runRevertDebits(worker, new Map());
			} finally {
				persist.mockRestore();
			}
			const [pending] = await ctx.db
				.select()
				.from(debitOperations)
				.where(eq(debitOperations.sourceId, `proposal:${id}`));
			expect(pending).toMatchObject({
				status: failure === "database error" ? "pending" : "broadcasting",
				amount: requested.toString(),
				collectedAmount: null,
				shortfall: null,
				transactionHash: PENALTY_TX,
			});
			expect(pending!.rawTransaction).not.toBeNull();
			expect((await store.getIncludingLog(ctx.db, id))?.penaltyTxHash).toBeNull();
			expect(events).toHaveLength(0);
			await ctx.db
				.update(debitOperations)
				.set({ leaseExpiresAt: new Date(0) })
				.where(eq(debitOperations.id, pending!.id));
			// A successor must preserve the frozen liability even if current pricing changed.
			const successor = {
				...worker,
				workerId: "successor",
				operator: { ...operator, settlementCost: async () => 999n },
			};
			await runRevertDebits(successor, new Map());
			await runRevertDebits(successor, new Map());
			expect(operator.signDebit).toHaveBeenCalledTimes(1);
			expect(operator.broadcastSignedDebit).toHaveBeenCalledTimes(1);
			const [completed] = await ctx.db
				.select()
				.from(debitOperations)
				.where(eq(debitOperations.id, pending!.id));
			expect(completed).toMatchObject({
				status: "completed",
				amount: requested.toString(),
				collectedAmount: "100",
				shortfall: (requested - 100n).toString(),
				rawTransaction: pending!.rawTransaction,
				transactionHash: pending!.transactionHash,
			});
			expect(events).toHaveLength(1);
			expect(events[0]?.kind).toMatchObject({
				type: "penalized",
				proposalId: id,
				amount: 100n,
				requestedAmount: requested,
				shortfall: requested - 100n,
			});
		},
	);

	it("a successor claims an expired lease and broadcasts persisted debit bytes without signing", async () => {
		const { id, tx } = await settleFailedProposal();
		const raw = `0x${"12".repeat(96)}` as Hex;
		const debitHash = `0x${"34".repeat(32)}` as Hex;
		let signCalls = 0;
		const broadcasts: Hex[] = [];
		let landed = false;
		const proposal = await store.getIncludingLog(ctx.db, id);
		const operation = await store.createDebitOperation(ctx.db, {
			sourceKind: "revert",
			sourceId: `proposal:${id}`,
			subSolver: proposal?.subSolver as Address,
			amount: 500n + C_L,
			reason: tx,
		});
		await store.claimDebitOperation(ctx.db, operation.id, "replica-a", 0);
		await store.persistSignedDebit(ctx.db, operation.id, "replica-a", raw, debitHash);
		const operator: DebitEscrow = {
			async settlementCost() {
				return 500n;
			},
			async signDebit() {
				signCalls++;
				return { rawTransaction: raw, hash: debitHash };
			},
			async broadcastSignedDebit(bytes) {
				broadcasts.push(bytes);
				landed = true;
				return debitHash;
			},
			async debitOutcome() {
				return landed ? { status: "succeeded", collectedAmount: 500n + C_L, shortfall: 0n } : null;
			},
			async readExecutedDelta() {
				throw new Error("not used");
			},
		};

		// Replica A persisted the only signed transaction then crashed. Its
		// zero-second lease is expired, so replica B must use those same bytes.
		await runRevertDebits({ ...config(operator), workerId: "replica-b" }, new Map());
		const after = await store.getIncludingLog(ctx.db, id);
		expect(after?.status).toBe("settleFailed");
		expect(after?.penaltyTxHash).toBe(debitHash);
		expect(signCalls).toBe(0);
		expect(broadcasts).toEqual([raw]);
		expect(tx).toBeDefined();
	});

	it("parks a durable operation after ten failures even when each tick has a new worker", async () => {
		const { id } = await settleFailedProposal();
		const raw = `0x${"56".repeat(96)}` as Hex;
		const debitHash = `0x${"78".repeat(32)}` as Hex;
		let signCalls = 0;
		let broadcasts = 0;
		const operator: DebitEscrow = {
			async settlementCost() {
				return 500n;
			},
			async signDebit() {
				signCalls++;
				return { rawTransaction: raw, hash: debitHash };
			},
			async broadcastSignedDebit() {
				broadcasts++;
				return debitHash;
			},
			async debitOutcome() {
				return null;
			},
			async readExecutedDelta() {
				throw new Error("not used");
			},
		};

		for (let tick = 0; tick < 12; tick++) {
			await runRevertDebits({ ...config(operator), workerId: `replica-${tick}` }, new Map());
		}

		expect((await store.getIncludingLog(ctx.db, id))?.status).toBe("settleFailed");
		expect(signCalls).toBe(1);
		expect(broadcasts).toBe(10);
	});

	it("debits a settleFailed proposal and records penalty_tx_hash", async () => {
		const { id, tx } = await settleFailedProposal();
		const calls: { subSolver: Address; amount: bigint; reason: Hex }[] = [];
		const operator: LegacyDebitEscrow = {
			async settlementCost() {
				return 500n;
			},
			async debit(subSolver, amount, reason) {
				calls.push({ subSolver, amount, reason });
				return PENALTY_TX;
			},
			async readExecutedDelta() {
				throw new Error("not used");
			},
		};
		const events: AuditEvent[] = [];

		await runRevertDebits(config(operator, events), new Map());

		const mine = calls.filter((c) => c.reason === tx);
		expect(mine).toHaveLength(1);
		expect(mine[0]?.amount).toBe(500n + C_L);
		const proposal = await store.getIncludingLog(ctx.db, id);
		expect(proposal?.status).toBe("settleFailed");
		expect(proposal?.penaltyTxHash).toBe(PENALTY_TX);
		expect(events.some((e) => e.kind.type === "penalized" && e.kind.proposalId === id)).toBe(true);
	});

	it("keeps a proposal settleFailed across failed ticks until a debit lands", async () => {
		const { id, tx } = await settleFailedProposal();
		let debitCalls = 0;
		const flaky: LegacyDebitEscrow = {
			async settlementCost() {
				return 500n;
			},
			async debit(_subSolver, _amount, reason) {
				if (reason !== tx) return PENALTY_TX;
				debitCalls++;
				if (debitCalls <= 2) throw new Error("nonce race");
				return PENALTY_TX;
			},
			async readExecutedDelta() {
				throw new Error("not used");
			},
		};
		const attempts = new Map<number, number>();

		await runRevertDebits(config(flaky), attempts);
		await runRevertDebits(config(flaky), attempts);
		expect((await store.getIncludingLog(ctx.db, id))?.penaltyTxHash).toBeNull();

		await runRevertDebits(config(flaky), attempts);
		const after = await store.getIncludingLog(ctx.db, id);
		expect(after?.status).toBe("settleFailed");
		expect(after?.penaltyTxHash).toBe(PENALTY_TX);
		expect(debitCalls).toBe(3);
		expect(attempts.size).toBe(0);
	});

	it("gives up on a permanently failing revert debit after the attempt cap", async () => {
		const { id, tx } = await settleFailedProposal();
		let debitCalls = 0;
		const dead: LegacyDebitEscrow = {
			async settlementCost() {
				return 500n;
			},
			async debit(_subSolver, _amount, reason) {
				if (reason !== tx) return PENALTY_TX;
				debitCalls++;
				throw new Error("operator lacks role");
			},
			async readExecutedDelta() {
				throw new Error("not used");
			},
		};
		const attempts = new Map<number, number>();

		for (let tick = 0; tick < 12; tick++) {
			await runRevertDebits(config(dead), attempts);
		}

		expect(debitCalls).toBe(10);
		expect((await store.getIncludingLog(ctx.db, id))?.status).toBe("settleFailed");
	});

	it("stops looking up a permanently unpriceable settlement", async () => {
		const { tx } = await settleFailedProposal();
		let costCalls = 0;
		let debitCalls = 0;
		const unpriceable: LegacyDebitEscrow = {
			async settlementCost(txHash) {
				if (txHash !== tx) return 500n;
				costCalls++;
				throw new Error("history pruned");
			},
			async debit(_subSolver, _amount, reason) {
				if (reason === tx) debitCalls++;
				return PENALTY_TX;
			},
			async readExecutedDelta() {
				throw new Error("not used");
			},
		};
		const attempts = new Map<number, number>();

		for (let tick = 0; tick < 12; tick++) {
			await runRevertDebits(config(unpriceable), attempts);
		}

		expect(costCalls).toBe(10);
		expect(debitCalls).toBe(0);
	});

	it("does not debit a settleFailed proposal without a settlement tx", async () => {
		// apply_settlement_outcome always writes the tx alongside settleFailed,
		// so a missing hash is a corrupt row — alert, don't guess an amount.
		const candidate = sampleCandidate();
		await store.insertAsSubmitted(ctx.db, candidate, ETHER.toString(), BASE_SOLUTION_PRICES);
		const submitted = (await store.get(ctx.db, candidate.id))!;
		await store.transition(ctx.db, submitted, "settleFailed");
		const id = candidate.id;

		const operator: LegacyDebitEscrow = {
			async settlementCost() {
				return 500n;
			},
			async debit() {
				return PENALTY_TX;
			},
			async readExecutedDelta() {
				throw new Error("not used");
			},
		};
		const logLines: string[] = [];
		const capturing = pino(
			{ level: "error" },
			{
				write: (line: string) => {
					logLines.push(line);
				},
			},
		);

		await runRevertDebits({ ...config(operator), logger: capturing }, new Map());

		expect((await store.get(ctx.db, id))?.status).toBe("settleFailed");
		expect(logLines.some((line) => line.includes("without settlement tx"))).toBe(true);
	});

	it("reuses a parked nonce after restart and does not reserve one on preparation failure", async () => {
		const recovery = await createTestDb();
		try {
			const first = await settleFailedProposal(SUB_SOLVER, recovery.db);
			const second = await settleFailedProposal(
				"0x0000000000000000000000000000000000008888",
				recovery.db,
			);
			const nonceContext = async () => ({ key: "1:recovery-test", pendingNonce: 7 });
			const reservations: number[] = [];
			const operator = collectionOperator(0n);
			const prepareDebit = vi
				.fn<NonNullable<DebitEscrow["prepareDebit"]>>()
				.mockImplementation(async (_owner, _amount, reason) => {
					if (reason === second.tx) throw new Error("RPC preparation unavailable");
					return async (nonce) => {
						reservations.push(nonce);
						throw new Error("signer unavailable");
					};
				});
			const worker = config({ ...operator, nonceContext, prepareDebit });
			for (let i = 0; i < 10; i++) await runRevertDebits({ ...worker, db: recovery.db }, new Map());
			const [batch] = await recovery.db
				.select()
				.from(debitOperations)
				.where(eq(debitOperations.operatorKey, "1:recovery-test"));
			expect(batch).toMatchObject({ status: "needs_reconciliation", operatorNonce: 7 });
			expect(reservations).toEqual(Array(10).fill(7));
			expect(await store.resumeDebitOperation(recovery.db, batch!.id)).toBe(true);
			let shortfall = 0n;
			const restarted = config({
				...operator,
				debitOutcome: async () => ({ status: "succeeded", collectedAmount: 0n, shortfall }),
				nonceContext,
				prepareDebit: async (_owner, amount) => async (nonce) => {
					reservations.push(nonce);
					shortfall = amount;
					return { rawTransaction: `0x${"ac".repeat(96)}`, hash: PENALTY_TX };
				},
			});
			await runRevertDebits(
				{ ...restarted, db: recovery.db, workerId: "nonce-recovery-successor" },
				new Map(),
			);
			expect(reservations.at(-1)).toBe(7);
			expect((await store.getIncludingLog(recovery.db, first.id))?.penaltyTxHash).toBe(PENALTY_TX);
			const [other] = await recovery.db
				.select()
				.from(debitOperations)
				.where(eq(debitOperations.sourceId, `proposal:${second.id}`));
			expect(other?.operatorNonce).toBeNull();
		} finally {
			await recovery.cleanup();
		}
	});

	it("persists the legacy revert audit once across enqueue failure and repeat delivery", async () => {
		const { id, tx } = await settleFailedProposal();
		const operation = await store.createDebitOperation(ctx.db, {
			sourceKind: "revert",
			sourceId: `proposal:${id}`,
			subSolver: SUB_SOLVER,
			amount: C_L + 500n,
			reason: tx,
		});
		await store.claimDebitOperation(ctx.db, operation.id, "old-worker", 60);
		await store.persistSignedDebit(ctx.db, operation.id, "old-worker", "0xab", PENALTY_TX);
		await store.recordDebitFailure(ctx.db, operation.id, "old-worker", "restart");
		const operator: DebitEscrow = {
			...collectionOperator(500n),
			debitOutcome: async () => ({ status: "succeeded", collectedAmount: 500n, shortfall: C_L }),
		};
		const enqueue = vi
			.fn<(event: AuditEvent) => Promise<void>>()
			.mockRejectedValueOnce(new Error("Redis unavailable"))
			.mockImplementation(async (event) => {
				await insertAuditEvent(ctx.db, event);
				await insertAuditEvent(ctx.db, event);
			});
		await runRevertDebits({ ...config(operator), enqueueFinancialAudit: enqueue }, new Map());
		await runRevertDebits(
			{ ...config(operator), workerId: "new-worker", enqueueFinancialAudit: enqueue },
			new Map(),
		);
		expect(operator.signDebit).not.toHaveBeenCalled();
		expect(operator.broadcastSignedDebit).not.toHaveBeenCalled();
		const rows = await ctx.db
			.select()
			.from(auditEvents)
			.where(eq(auditEvents.dedupKey, `debit-operation-${operation.id}`));
		expect(rows).toHaveLength(1);
		expect(enqueue).toHaveBeenCalledTimes(2);
	});

	it("retries a durable financial audit without signing a second collection", async () => {
		const { tx } = await settleFailedProposal();
		let signed = 0;
		const operator: LegacyDebitEscrow = {
			settlementCost: async () => 500n,
			debit: async (_subSolver, _amount, reason) => {
				if (reason === tx) signed++;
				return PENALTY_TX;
			},
			readExecutedDelta: async () => {
				throw new Error("not used");
			},
		};
		const enqueue = vi
			.fn()
			.mockRejectedValueOnce(new Error("Redis unavailable"))
			.mockResolvedValue(undefined);
		const worker = { ...config(operator), enqueueFinancialAudit: enqueue };
		await runRevertDebits(worker, new Map());
		await runRevertDebits(worker, new Map());
		expect(signed).toBe(1);
		expect(enqueue).toHaveBeenCalledTimes(2);
	});
});

describe("non-settlement debits", () => {
	async function queuedPenalty(): Promise<number> {
		const candidate = sampleCandidate();
		await store.insertAsSubmitted(ctx.db, candidate, ETHER.toString(), BASE_SOLUTION_PRICES, C_L);
		await recordSettlementNotification(ctx.db, {
			auctionId: "1",
			solutionId: candidate.id,
			kind: "settlementStarted",
		});
		await recordSettlementNotification(ctx.db, {
			auctionId: "1",
			solutionId: candidate.id,
			kind: "fail",
		});
		await store.applyLostOutcome(ctx.db, candidate.id, "UnknownOutput");
		return candidate.id;
	}

	it.each([1n, 0n])(
		"records a non-settlement collection of %s without reducing liability",
		async (collected) => {
			const id = await queuedPenalty();
			const requested = C_L + 25_000n * BigInt(BASE_SOLUTION_PRICES.auctionGasPrice);
			const events: AuditEvent[] = [];
			const operator = collectionOperator(collected);
			const worker = config(operator, events);
			await runNonSettlementDebits(worker, new Map());
			await runNonSettlementDebits(worker, new Map());
			expect(operator.signDebit).toHaveBeenCalledExactlyOnceWith(
				SUB_SOLVER,
				requested,
				expect.any(String),
			);
			expect(operator.broadcastSignedDebit).toHaveBeenCalledTimes(1);
			const [attempt] = await ctx.db
				.select()
				.from(settlementAttempts)
				.where(eq(settlementAttempts.proposalId, id));
			const [operation] = await ctx.db
				.select()
				.from(debitOperations)
				.where(eq(debitOperations.sourceId, `attempt:${attempt!.id}`));
			expect(operation).toMatchObject({
				status: "completed",
				amount: requested.toString(),
				collectedAmount: collected.toString(),
				shortfall: (requested - collected).toString(),
			});
			const relevant = events.filter(
				(e) => e.kind.type === "nonSettlementDebited" && e.kind.proposalId === id,
			);
			expect(relevant).toHaveLength(1);
			expect(relevant[0]?.kind).toMatchObject({
				amount: collected,
				requestedAmount: requested,
				shortfall: requested - collected,
			});
			expect(attempt).toMatchObject({ status: "debited", amount: requested.toString() });
		},
	);

	it("debits a queued penalty at c_l plus the cancellation gas allowance exactly once", async () => {
		const proposalId = await queuedPenalty();
		const calls: bigint[] = [];
		const operator: LegacyDebitEscrow = {
			async settlementCost() {
				throw new Error("not used");
			},
			async debit(_subSolver, amount) {
				calls.push(amount);
				return PENALTY_TX;
			},
			async readExecutedDelta() {
				throw new Error("not used");
			},
		};
		const events: AuditEvent[] = [];
		const attempts = new Map<number, number>();

		await runNonSettlementDebits(config(operator, events), attempts);
		await runNonSettlementDebits(config(operator, events), attempts);

		expect(calls).toEqual([C_L + 25_000n * BigInt(BASE_SOLUTION_PRICES.auctionGasPrice)]);
		expect(events.filter((e) => e.kind.type === "nonSettlementDebited")).toHaveLength(1);
		// penalty_tx_hash is now set; proposal stays lost in proposals_log
		const after = await store.getIncludingLog(ctx.db, proposalId);
		expect(after?.status).toBe("lost");
		expect(after?.penaltyTxHash).toBe(PENALTY_TX);
	});

	it("gives up on a permanently failing non-settlement debit after the cap", async () => {
		const proposalId = await queuedPenalty();
		let debitCalls = 0;
		const dead: LegacyDebitEscrow = {
			async settlementCost() {
				throw new Error("not used");
			},
			async debit() {
				debitCalls++;
				throw new Error("escrow paused");
			},
			async readExecutedDelta() {
				throw new Error("not used");
			},
		};
		const attempts = new Map<number, number>();

		for (let tick = 0; tick < 12; tick++) {
			await runNonSettlementDebits(config(dead), attempts);
		}

		expect(debitCalls).toBe(10);
		const [attempt] = await ctx.db
			.select()
			.from(settlementAttempts)
			.where(eq(settlementAttempts.proposalId, proposalId));
		expect(attempt?.status).toBe("needs_reconciliation");
	});
});

describe("buffer debits", () => {
	const CLEAR_TX: Hex = `0x${"88".repeat(32)}`;

	/** Creates a settled proposal with buy-token ref price already on the row. */
	async function settledBufferProposal(
		quoteBuyAmount: bigint,
		minBuyAmount: bigint,
		buyTokenRefPrice: string,
		subSolver: Address = SUB_SOLVER,
	): Promise<{ id: number; tx: Hex }> {
		const candidate = sampleCandidate({
			subSolver,
			minBuyAmount,
			quoteBuyAmount,
			gasLimit: 1_000_000n,
		});
		await store.insertAsSubmitted(ctx.db, candidate, buyTokenRefPrice, {
			...BASE_SOLUTION_PRICES,
			sellTokenRefPrice: ETHER.toString(),
		});
		const tx: Hex = `0x${candidate.id.toString(16).padStart(64, "0")}`;
		const submitted = (await store.get(ctx.db, candidate.id))!;
		await store.applySettlementOutcome(ctx.db, submitted, { kind: "succeeded", txHash: tx });
		return { id: candidate.id, tx };
	}

	function bufferOperator(
		deltaByTx: Map<string, bigint>,
		debitCalls: Array<{ subSolver: Address; amount: bigint }> = [],
	): LegacyDebitEscrow {
		return {
			testDebitHash: CLEAR_TX,
			async settlementCost() {
				throw new Error("not used");
			},
			async debit(subSolver, amount) {
				debitCalls.push({ subSolver, amount });
				return CLEAR_TX;
			},
			async readExecutedDelta(txHash) {
				const delta = deltaByTx.get(txHash.toLowerCase());
				if (delta === undefined) throw new Error(`no delta for ${txHash}`);
				return delta;
			},
		};
	}

	it.each([100n, 0n])(
		"recovers a buffer collection of %s without clearing new entries or carrying debt",
		async (collected) => {
			const subSolver =
				`0xdead0000000000000000000000000000000000${collected === 0n ? "98" : "99"}` as Address;
			const requested = ETHER / 10n;
			const first = await settledBufferProposal(ETHER, ETHER / 2n, ETHER.toString(), subSolver);
			const second = await settledBufferProposal(ETHER, ETHER / 2n, ETHER.toString(), subSolver);
			const deltas = new Map([
				[first.tx, ETHER - (requested * 6n) / 10n],
				[second.tx, ETHER - (requested * 4n) / 10n],
			]);
			const events: AuditEvent[] = [];
			const operator = collectionOperator(collected);
			operator.readExecutedDelta = async (hash) => {
				const delta = deltas.get(hash);
				if (delta === undefined) throw new Error(`No delivery for ${hash}`);
				return delta;
			};
			const worker = config(operator, events);
			const finalize = vi
				.spyOn(store, "finalizeBufferEntries")
				.mockRejectedValueOnce(new Error("DB unavailable"));
			try {
				await runBufferDebits(worker, new Map());
			} finally {
				finalize.mockRestore();
			}
			expect(events).toHaveLength(0);
			expect(await store.outstandingBufferBalance(ctx.db, subSolver)).toBe(0n);
			const [pending] = await ctx.db
				.select()
				.from(debitOperations)
				.where(eq(debitOperations.subSolver, subSolver));
			expect(pending).toMatchObject({
				status: "broadcasting",
				amount: requested.toString(),
				collectedAmount: collected.toString(),
				shortfall: (requested - collected).toString(),
			});
			const inFlight = await ctx.db
				.select()
				.from(bufferEntries)
				.where(eq(bufferEntries.subSolver, subSolver));
			expect(inFlight).toHaveLength(2);
			for (const entry of inFlight)
				expect(entry).toMatchObject({ cleared: true, clearTxHash: null });
			// This entry arrives while the old batch awaits recovery and must stay outstanding.
			const later = await settledBufferProposal(1000n, 900n, ETHER.toString(), subSolver);
			deltas.set(later.tx, 999n);
			await ctx.db
				.update(debitOperations)
				.set({ leaseExpiresAt: new Date(0) })
				.where(eq(debitOperations.id, pending!.id));
			const successor = { ...worker, workerId: "successor" };
			await runBufferDebits(successor, new Map());
			await runBufferDebits(successor, new Map());
			expect(operator.signDebit).toHaveBeenCalledExactlyOnceWith(
				subSolver,
				requested,
				expect.any(String),
			);
			expect(operator.broadcastSignedDebit).toHaveBeenCalledTimes(1);
			expect(events).toHaveLength(1);
			expect(events[0]?.kind).toMatchObject({
				type: "bufferDebited",
				subSolver,
				amount: collected,
				requestedAmount: requested,
				shortfall: requested - collected,
				entryCount: 2,
			});
			const entries = await ctx.db
				.select()
				.from(bufferEntries)
				.where(eq(bufferEntries.subSolver, subSolver));
			expect(entries).toHaveLength(3);
			for (const id of [first.id, second.id])
				expect(entries.find((entry) => entry.proposalId === id)).toMatchObject({
					cleared: true,
					clearTxHash: PENALTY_TX,
				});
			expect(entries.find((entry) => entry.proposalId === later.id)).toMatchObject({
				cleared: false,
				clearTxHash: null,
				nativeTokenAmount: "1",
			});
			const [operation] = await ctx.db
				.select()
				.from(debitOperations)
				.where(eq(debitOperations.id, pending!.id));
			expect(operation).toMatchObject({
				status: "completed",
				amount: requested.toString(),
				collectedAmount: collected.toString(),
				shortfall: (requested - collected).toString(),
			});
			expect(await store.outstandingBufferBalance(ctx.db, subSolver)).toBe(1n);
		},
	);

	it("records a buffer entry for a settled proposal with under-delivery", async () => {
		const maxBuy = 1000n;
		const minBuy = 900n;
		const delivered = 950n; // under-delivered by 50
		const refPrice = ETHER.toString(); // 1:1 price

		const { id, tx } = await settledBufferProposal(maxBuy, minBuy, refPrice);
		const deltaByTx = new Map([[tx.toLowerCase(), delivered]]);
		const operator = bufferOperator(deltaByTx);

		await runBufferDebits(config(operator), new Map());

		// Entry should exist
		const entries = await store.unclearedBufferEntries(ctx.db, SUB_SOLVER);
		const entry = entries.find((e) => e.proposalId === id);
		expect(entry).toBeDefined();
		expect(entry?.gap).toBe("50"); // maxBuy - delivered
		expect(entry?.delta).toBe("950");
		expect(BigInt(entry!.nativeTokenAmount)).toBe(50n); // gap * 1e18 / 1e18 = 50
	});

	it("records a negative entry for over-delivery", async () => {
		const maxBuy = 1000n;
		const minBuy = 900n;
		const delivered = 1050n; // over-delivered by 50
		const refPrice = ETHER.toString();

		const { id, tx } = await settledBufferProposal(maxBuy, minBuy, refPrice);
		const deltaByTx = new Map([[tx.toLowerCase(), delivered]]);
		const operator = bufferOperator(deltaByTx);

		await runBufferDebits(config(operator), new Map());

		const entries = await store.unclearedBufferEntries(ctx.db, SUB_SOLVER);
		const entry = entries.find((e) => e.proposalId === id);
		expect(entry).toBeDefined();
		expect(entry?.gap).toBe("-50");
		expect(BigInt(entry!.nativeTokenAmount)).toBe(-50n);
	});

	it("does not create duplicate entries on repeated ticks", async () => {
		const { id, tx } = await settledBufferProposal(1000n, 900n, ETHER.toString());
		const deltaByTx = new Map([[tx.toLowerCase(), 950n]]);
		const operator = bufferOperator(deltaByTx);

		await runBufferDebits(config(operator), new Map());
		await runBufferDebits(config(operator), new Map());

		const entries = await store.unclearedBufferEntries(ctx.db, SUB_SOLVER);
		const matching = entries.filter((e) => e.proposalId === id);
		expect(matching).toHaveLength(1);
	});

	it("slashes when outstanding balance exceeds c_L", async () => {
		// Create a proposal with a gap large enough to exceed the buffer threshold (MIN_COLLATERAL/5 = 0.002 ETH)
		const maxBuy = ETHER; // 1e18
		const minBuy = ETHER / 2n;
		// delivered = 0.98e18, gap = 0.02e18. With ref price = 1 ETH/token,
		// nativeTokenAmount = 0.02 ETH > threshold (0.002 ETH).
		const delivered = (ETHER * 98n) / 100n;
		const refPrice = ETHER.toString();

		const { tx } = await settledBufferProposal(maxBuy, minBuy, refPrice);
		const deltaByTx = new Map([[tx.toLowerCase(), delivered]]);
		const debitCalls: Array<{ subSolver: Address; amount: bigint }> = [];
		const events: AuditEvent[] = [];
		const operator = bufferOperator(deltaByTx, debitCalls);

		await runBufferDebits(config(operator, events), new Map());

		// The debit should have been called
		const ourDebits = debitCalls.filter(
			(c) => c.subSolver.toLowerCase() === SUB_SOLVER.toLowerCase(),
		);
		expect(ourDebits.length).toBeGreaterThanOrEqual(1);

		// All entries for this subsolver should be cleared
		const uncleared = await store.unclearedBufferEntries(ctx.db, SUB_SOLVER);
		expect(uncleared).toHaveLength(0);

		// Audit event should have been emitted
		expect(events.some((e) => e.kind.type === "bufferDebited")).toBe(true);
	});

	it("does not slash when balance is below c_L", async () => {
		const maxBuy = 1000n;
		const minBuy = 900n;
		const delivered = 999n; // gap = 1, nativeTokenAmount = 1 wei — well below c_L
		const refPrice = ETHER.toString();

		const { tx } = await settledBufferProposal(maxBuy, minBuy, refPrice);
		const deltaByTx = new Map([[tx.toLowerCase(), delivered]]);
		const debitCalls: Array<{ subSolver: Address; amount: bigint }> = [];
		const operator = bufferOperator(deltaByTx, debitCalls);

		await runBufferDebits(config(operator, []), new Map());

		// Entry recorded but no slash
		const uncleared = await store.unclearedBufferEntries(ctx.db, SUB_SOLVER);
		expect(uncleared.length).toBeGreaterThanOrEqual(1);
		// Check that entries remain uncleared (not cleared)
		const allUncleared = uncleared.every((e) => !e.cleared);
		expect(allUncleared).toBe(true);
	});

	it("credits offset debits before threshold check", async () => {
		// First proposal: under-delivery of 0.0008 ETH
		const { tx: tx1 } = await settledBufferProposal(ETHER, ETHER / 2n, ETHER.toString());
		// Second proposal: over-delivery of 0.0006 ETH
		const { tx: tx2 } = await settledBufferProposal(ETHER, ETHER / 2n, ETHER.toString());
		const deltaByTx = new Map([
			[tx1.toLowerCase(), ETHER - 800_000_000_000_000n], // gap = +0.0008 ETH
			[tx2.toLowerCase(), ETHER + 600_000_000_000_000n], // gap = -0.0006 ETH
		]);
		const debitCalls: Array<{ subSolver: Address; amount: bigint }> = [];
		const operator = bufferOperator(deltaByTx, debitCalls);

		await runBufferDebits(config(operator, []), new Map());

		// Net balance = 0.0008 - 0.0006 = 0.0002 ETH < buffer threshold (MIN_COLLATERAL/5 = 0.002 ETH)
		// No slash should happen — entries remain uncleared
		const uncleared = await store.unclearedBufferEntries(ctx.db, SUB_SOLVER);
		expect(uncleared.length).toBeGreaterThanOrEqual(2);
	});

	it("proposal stays settled after buffer entry is recorded", async () => {
		const { id, tx } = await settledBufferProposal(1000n, 900n, ETHER.toString());
		const deltaByTx = new Map([[tx.toLowerCase(), 950n]]);
		const operator = bufferOperator(deltaByTx);

		await runBufferDebits(config(operator), new Map());

		const proposal = await store.get(ctx.db, id);
		expect(proposal?.status).toBe("settled");
	});

	it.each([950n, 1000n, 1050n])(
		"records delivery %s when the signed floor equals the quote",
		async (delta) => {
			// Equal amounts still require delivery observation.
			const candidate = sampleCandidate({
				minBuyAmount: 1000n,
				quoteBuyAmount: 1000n,
				gasLimit: 1_000_000n,
			});
			await store.insertAsSubmitted(ctx.db, candidate, ETHER.toString(), BASE_SOLUTION_PRICES);
			const tx: Hex = `0x${candidate.id.toString(16).padStart(64, "0")}`;
			const submitted = (await store.get(ctx.db, candidate.id))!;
			await store.applySettlementOutcome(ctx.db, submitted, { kind: "succeeded", txHash: tx });

			const operator = bufferOperator(new Map([[tx.toLowerCase(), delta]]));
			await runBufferDebits(config(operator), new Map());

			const [entry] = await ctx.db
				.select()
				.from(bufferEntries)
				.where(eq(bufferEntries.proposalId, candidate.id));
			if (delta === 1000n) expect(entry).toBeUndefined();
			else expect(entry?.nativeTokenAmount).toBe((1000n - delta).toString());
			expect(await store.pendingDeliveryObservations(ctx.db)).not.toContainEqual(
				expect.objectContaining({ proposal: expect.objectContaining({ id: candidate.id }) }),
			);
		},
	);

	it.each(["abandoned", "cancelled"] as const)(
		"observes late success after %s removed the live row",
		async (kind) => {
			const subSolver = "0x0000000000000000000000000000000000006060" as Address;
			const candidate = sampleCandidate({ subSolver, minBuyAmount: 1000n, quoteBuyAmount: 1000n });
			await store.insertAsSubmitted(ctx.db, candidate, ETHER.toString(), BASE_SOLUTION_PRICES);
			const submitted = (await store.get(ctx.db, candidate.id))!;
			await store.applySettlementOutcome(ctx.db, submitted, { kind });
			expect(await store.get(ctx.db, candidate.id)).toBeNull();
			const txHash = `0x${candidate.id.toString(16).padStart(64, "0")}` as Hex;
			await store.applyLateLostCorrection(ctx.db, candidate.id, { kind: "succeeded", txHash });
			const operator = bufferOperator(new Map([[txHash, 1050n]]));
			const read = vi.spyOn(operator, "readExecutedDelta");
			await runBufferDebits(config(operator), new Map());
			await store.applyLateLostCorrection(ctx.db, candidate.id, { kind: "succeeded", txHash });
			await runBufferDebits(config(operator), new Map());
			expect(read.mock.calls.filter(([hash]) => hash === txHash)).toHaveLength(1);
			const [entry] = await ctx.db
				.select()
				.from(bufferEntries)
				.where(eq(bufferEntries.proposalId, candidate.id));
			expect(entry?.nativeTokenAmount).toBe("-50");
		},
	);

	it.each([1000n, 1050n])(
		"retains delivery %s without an auction reference price",
		async (delta) => {
			const candidate = sampleCandidate({ minBuyAmount: 1000n, quoteBuyAmount: 1000n });
			await store.insertAsSubmitted(ctx.db, candidate, "0", BASE_SOLUTION_PRICES);
			const submitted = (await store.get(ctx.db, candidate.id))!;
			const txHash = `0x${candidate.id.toString(16).padStart(64, "0")}` as Hex;
			await store.applySettlementOutcome(ctx.db, submitted, { kind: "succeeded", txHash });
			const operator = bufferOperator(new Map([[txHash, delta]]));
			const read = vi.spyOn(operator, "readExecutedDelta");
			await runBufferDebits(config(operator), new Map());
			await runBufferDebits(config(operator), new Map());
			const [observation] = await ctx.db
				.select()
				.from(deliveryObservations)
				.where(eq(deliveryObservations.proposalId, candidate.id));
			expect(observation).toMatchObject({ delta: delta.toString(), completed: delta === 1000n });
			expect(await store.bufferEntryExistsForProposal(ctx.db, candidate.id)).toBe(false);
			if (delta !== 1000n) {
				await ctx.db
					.update(proposalsLog)
					.set({ buyTokenRefPrice: ETHER.toString() })
					.where(eq(proposalsLog.id, candidate.id));
				await runBufferDebits(config(operator), new Map());
				await runBufferDebits(config(operator), new Map());
				const [entry] = await ctx.db
					.select()
					.from(bufferEntries)
					.where(eq(bufferEntries.proposalId, candidate.id));
				expect(entry?.nativeTokenAmount).toBe("-50");
			}
			expect(read.mock.calls.filter(([hash]) => hash === txHash)).toHaveLength(1);
		},
	);

	it("retains gross delivery totals after clearing and live proposal retention", async () => {
		const isolated = "0xdead000000000000000000000000000000000abc" as Address;
		const candidate = sampleCandidate({ subSolver: isolated });
		await store.insertAsSubmitted(ctx.db, candidate, ETHER.toString(), BASE_SOLUTION_PRICES);
		await store.insertBufferEntry(ctx.db, {
			subSolver: isolated,
			proposalId: candidate.id,
			orderUid: candidate.orderUid,
			buyToken: candidate.buyToken,
			delta: "1050",
			gap: "-50",
			nativeTokenAmount: "-50",
		});
		await store.clearBufferEntries(ctx.db, isolated, PENALTY_TX);
		await ctx.db.delete(proposals).where(eq(proposals.id, candidate.id));
		expect(await store.slippageTotals(ctx.db, isolated)).toEqual({
			positiveAmount: "50",
			negativeAmount: "0",
			netAmount: "50",
		});
		expect(await store.bufferEntryExistsForProposal(ctx.db, candidate.id)).toBe(true);
	});

	it("does not double-debit when finalize fails after a successful on-chain debit", async () => {
		// Use a fresh subsolver address to isolate from other tests
		const isolatedSolver = "0xdead000000000000000000000000000000000001" as Address;
		const maxBuy = ETHER;
		const minBuy = ETHER / 2n;
		const delivered = (ETHER * 98n) / 100n; // gap = 0.02 ETH > c_L
		const refPrice = ETHER.toString();

		const { id, tx } = await settledBufferProposal(maxBuy, minBuy, refPrice, isolatedSolver);

		const raw = `0x${"ab".repeat(96)}` as Hex;
		let signCalls = 0;
		let broadcasts = 0;
		let landed = false;
		const operator: DebitEscrow = {
			async settlementCost() {
				throw new Error("not used");
			},
			async signDebit() {
				signCalls++;
				return { rawTransaction: raw, hash: CLEAR_TX };
			},
			async broadcastSignedDebit() {
				broadcasts++;
				landed = true;
				return CLEAR_TX;
			},
			async debitOutcome() {
				return landed
					? { status: "succeeded", collectedAmount: maxBuy - delivered, shortfall: 0n }
					: null;
			},
			async readExecutedDelta(txHash) {
				if (txHash.toLowerCase() === tx.toLowerCase()) return delivered;
				throw new Error("unknown tx");
			},
		};

		const finalize = vi
			.spyOn(store, "finalizeBufferEntries")
			.mockRejectedValueOnce(new Error("database unavailable"));
		try {
			await runBufferDebits(config(operator), new Map());
		} finally {
			finalize.mockRestore();
		}
		expect(broadcasts).toBe(1);

		await runBufferDebits(config(operator), new Map());
		expect(signCalls).toBe(1);
		expect(broadcasts).toBe(1);
		// Suppress unused variable warning
		void id;
	});

	it("retries a buffer audit after collection without another debit", async () => {
		const subSolver = "0x0000000000000000000000000000000000007070" as Address;
		const { tx } = await settledBufferProposal(ETHER, ETHER / 2n, ETHER.toString(), subSolver);
		const calls: { subSolver: Address; amount: bigint }[] = [];
		const operator = bufferOperator(new Map([[tx, ETHER / 2n]]), calls);
		const enqueue = vi
			.fn<(event: AuditEvent) => Promise<void>>()
			.mockRejectedValueOnce(new Error("Redis unavailable"))
			.mockResolvedValue(undefined);
		await runBufferDebits({ ...config(operator), enqueueFinancialAudit: enqueue }, new Map());
		await runBufferDebits(
			{ ...config(operator), workerId: "new-worker", enqueueFinancialAudit: enqueue },
			new Map(),
		);
		expect(calls).toEqual([{ subSolver, amount: ETHER / 2n }]);
		expect(enqueue).toHaveBeenCalledTimes(2);
		expect(enqueue.mock.calls[0]?.[0].idempotencyKey).toBe(
			enqueue.mock.calls[1]?.[0].idempotencyKey,
		);
	});

	it("recovers an in-flight buffer debit without rebuilding the charge", async () => {
		const isolatedSolver = "0xdead000000000000000000000000000000000002" as Address;
		const maxBuy = ETHER;
		const minBuy = ETHER / 2n;
		const delivered = (ETHER * 98n) / 100n;
		const refPrice = ETHER.toString();

		const { id, tx } = await settledBufferProposal(maxBuy, minBuy, refPrice, isolatedSolver);

		// Operator that reads delta fine but fails on debit
		const failingOperator: LegacyDebitEscrow = {
			async settlementCost() {
				throw new Error("not used");
			},
			async debit() {
				throw new Error("escrow paused");
			},
			async readExecutedDelta(txHash) {
				if (txHash.toLowerCase() === tx.toLowerCase()) return delivered;
				throw new Error("unknown tx");
			},
		};

		// First tick: entry is recorded and the durable operation is retained.
		await runBufferDebits(config(failingOperator), new Map());

		// In-flight entries stay excluded: a retry must recover the same debit
		// operation, not construct a replacement charge from the balance.
		const uncleared = await store.unclearedBufferEntries(ctx.db, isolatedSolver);
		expect(uncleared.find((e) => e.proposalId === id)).toBeUndefined();

		// Second tick with a working operator: should successfully debit
		const debitCalls: Array<{ subSolver: Address; amount: bigint }> = [];
		const workingOp = bufferOperator(new Map([[tx.toLowerCase(), delivered]]), debitCalls);
		await runBufferDebits(config(workingOp), new Map());

		const debits = debitCalls.filter(
			(c) => c.subSolver.toLowerCase() === isolatedSolver.toLowerCase(),
		);
		expect(debits.length).toBe(1);
	});

	it("recovers a buffer operation created before its entries were marked in-flight", async () => {
		const isolatedSolver = "0xdead000000000000000000000000000000000003" as Address;
		const candidate = sampleCandidate({ subSolver: isolatedSolver });
		await store.insertAsSubmitted(ctx.db, candidate, ETHER.toString(), BASE_SOLUTION_PRICES);
		const id = candidate.id;
		const orderUid = candidate.orderUid;
		const entryId = await store.insertBufferEntry(ctx.db, {
			subSolver: isolatedSolver,
			proposalId: id,
			orderUid,
			buyToken: BUY_TOKEN,
			delta: "1",
			gap: "1",
			nativeTokenAmount: (C_L + 1n).toString(),
		});
		await store.createDebitOperation(ctx.db, {
			sourceKind: "buffer",
			sourceId: `subsolver:${isolatedSolver}:entries:${entryId}`,
			subSolver: isolatedSolver,
			amount: C_L + 1n,
			reason: `0x${"00".repeat(32)}`,
		});

		const debitCalls: Array<{ subSolver: Address; amount: bigint }> = [];
		await runBufferDebits(config(bufferOperator(new Map(), debitCalls)), new Map());

		const [entry] = await ctx.db
			.select({ cleared: bufferEntries.cleared, clearTxHash: bufferEntries.clearTxHash })
			.from(bufferEntries)
			.where(eq(bufferEntries.id, entryId));
		expect(entry).toEqual({ cleared: true, clearTxHash: CLEAR_TX });
		expect(debitCalls).toContainEqual({ subSolver: isolatedSolver, amount: C_L + 1n });
	});

	it("finalizes only the buffer entries belonging to the durable operation", async () => {
		const isolatedSolver = "0xdead000000000000000000000000000000000004" as Address;
		const c1 = sampleCandidate({ subSolver: isolatedSolver });
		const c2 = sampleCandidate({ subSolver: isolatedSolver });
		await store.insertAsSubmitted(ctx.db, c1, ETHER.toString(), BASE_SOLUTION_PRICES);
		await store.insertAsSubmitted(ctx.db, c2, ETHER.toString(), BASE_SOLUTION_PRICES);
		const firstEntryId = await store.insertBufferEntry(ctx.db, {
			subSolver: isolatedSolver,
			proposalId: c1.id,
			orderUid: c1.orderUid,
			buyToken: BUY_TOKEN,
			delta: "1",
			gap: "1",
			nativeTokenAmount: "1",
		});
		const secondEntryId = await store.insertBufferEntry(ctx.db, {
			subSolver: isolatedSolver,
			proposalId: c2.id,
			orderUid: c2.orderUid,
			buyToken: BUY_TOKEN,
			delta: "1",
			gap: "1",
			nativeTokenAmount: "1",
		});
		await store.markBufferEntriesInFlight(ctx.db, isolatedSolver, [firstEntryId, secondEntryId]);

		expect(
			await store.finalizeBufferEntries(ctx.db, isolatedSolver, [firstEntryId], CLEAR_TX),
		).toBe(1);
		expect(
			await store.finalizeBufferEntries(ctx.db, isolatedSolver, [secondEntryId], PENALTY_TX),
		).toBe(1);
	});
});

describe("pending penalty debit after loss", () => {
	it("does not debit a timeout-only loss", async () => {
		const isolated = await createTestDb();
		try {
			// Insert a candidate, drive it to lost — penalty_tx_hash starts NULL
			const candidate = sampleCandidate();
			await store.insertAsSubmitted(isolated.db, candidate, ETHER.toString(), BASE_SOLUTION_PRICES);
			await store.applyLostOutcome(isolated.db, candidate.id, "UnknownOutput");

			let landed = false;
			const operator: DebitEscrow = {
				settlementCost: async () => 0n,
				readExecutedDelta: async () => 0n,
				signDebit: async () => {
					landed = true;
					return { rawTransaction: "0xab", hash: PENALTY_TX };
				},
				broadcastSignedDebit: async () => {
					return PENALTY_TX;
				},
				debitOutcome: async () =>
					landed ? { status: "succeeded", collectedAmount: 0n, shortfall: 0n } : null,
			};
			const worker = { ...config(operator), db: isolated.db };
			await runNonSettlementDebits(worker, new Map());
			expect(landed).toBe(false);
			expect(await store.pendingPenalties(isolated.db)).toHaveLength(0);
		} finally {
			await isolated.cleanup();
		}
	});
});

it("upgrades a populated pre-financial database and recovers its signed buffer debit once", async () => {
	const migrations = new URL("../../../../drizzle/", import.meta.url);
	const preCutover = await mkdtemp(join(tmpdir(), "byos-pre-financial-"));
	try {
		const journal = JSON.parse(
			await readFile(new URL("meta/_journal.json", migrations), "utf8"),
		) as {
			entries: { idx: number; tag: string }[];
		};
		journal.entries = journal.entries.filter(({ idx }) => idx <= 17);
		await mkdir(join(preCutover, "meta"));
		await writeFile(join(preCutover, "meta/_journal.json"), JSON.stringify(journal));
		await Promise.all(
			journal.entries.map(({ tag }) =>
				copyFile(new URL(`${tag}.sql`, migrations), join(preCutover, `${tag}.sql`)),
			),
		);
		const legacy = await createTestDb(preCutover);
		try {
			// Seed using the pre-0018 schema, which has neither signed gas nor collection columns.
			for (const id of [1, 2, 3]) {
				await legacy.db.execute(sql`
					INSERT INTO proposals (
						id, sub_solver, order_uid, order_uid_hash, sell_amount, min_buy_amount,
						quote_buy_amount, sell_token, buy_token, interactions, interactions_hash,
						valid_until, nonce, signature, status, settlement_tx_hash
					) VALUES (
						${id}, ${SUB_SOLVER}, ${`0x${String(id).repeat(112)}`}, ${PENALTY_TX},
						'100', '100', '100', ${SELL_TOKEN}, ${BUY_TOKEN}, '[]', ${PENALTY_TX},
						'9999999999', ${String(id)}, '0xab', 'settled', ${PENALTY_TX}
					)
				`);
			}
			await legacy.db.execute(sql`
				INSERT INTO buffer_entries
					(id, sub_solver, proposal_id, order_uid, buy_token, delta, gap, native_token_amount, cleared)
				VALUES (11, ${SUB_SOLVER}, 1, 'uid-1', ${BUY_TOKEN}, '90', '10', '10', false),
				       (12, ${SUB_SOLVER}, 1, 'uid-1', ${BUY_TOKEN}, '90', '10', '10', true),
				       (13, ${SUB_SOLVER}, 2, 'uid-2', ${BUY_TOKEN}, '80', '20', '20', false)
			`);
			const sourceId = `subsolver:${SUB_SOLVER}:entries:13`;
			await legacy.db.execute(sql`
				INSERT INTO debit_operations
					(source_kind, source_id, sub_solver, amount, reason, status, raw_transaction, transaction_hash)
				VALUES ('buffer', ${sourceId}, ${SUB_SOLVER}, '20', ${PENALTY_TX}, 'broadcasting', '0xab', ${PENALTY_TX})
			`);

			const upgrade = () => migrate(legacy.db, { migrationsFolder: fileURLToPath(migrations) });
			await legacy.db.execute(
				sql`UPDATE buffer_entries SET native_token_amount = '19' WHERE id = 13`,
			);
			await expect(upgrade()).rejects.toThrow("Unfinished buffer debit membership or amount");
			// A failed upgrade rolls back 0021's deduplication and leaves the historical data intact.
			expect(await legacy.db.execute(sql`SELECT id FROM buffer_entries ORDER BY id`)).toEqual([
				{ id: "11" },
				{ id: "12" },
				{ id: "13" },
			]);
			await legacy.db.execute(
				sql`UPDATE buffer_entries SET native_token_amount = '20' WHERE id = 13`,
			);
			await upgrade();
			expect((await legacy.db.select().from(bufferEntries)).map(({ id }) => id).sort()).toEqual([
				12, 13,
			]);
			expect(await legacy.db.select().from(deliveryObservations)).toMatchObject([
				{ proposalId: 3 },
			]);
			const [migrated] = await legacy.db.select().from(debitOperations);
			expect(migrated).toMatchObject({
				sourceId,
				rawTransaction: "0xab",
				transactionHash: PENALTY_TX,
				collectedAmount: null,
			});
			let landed = false;
			const signDebit = vi.fn(async () => ({ rawTransaction: "0xcd" as Hex, hash: PENALTY_TX }));
			const broadcastSignedDebit = vi.fn(async () => {
				landed = true;
				return PENALTY_TX;
			});
			const readExecutedDelta = vi.fn(async () => 100n);
			const worker = {
				...config({
					settlementCost: async () => 0n,
					readExecutedDelta,
					signDebit,
					broadcastSignedDebit,
					debitOutcome: async () =>
						landed ? { status: "succeeded" as const, collectedAmount: 20n, shortfall: 0n } : null,
				}),
				db: legacy.db,
			};
			await runBufferDebits(worker, new Map());
			await runBufferDebits(worker, new Map());
			expect(signDebit).not.toHaveBeenCalled();
			expect(broadcastSignedDebit).toHaveBeenCalledExactlyOnceWith("0xab");
			expect(readExecutedDelta).toHaveBeenCalledTimes(1);
			expect(await legacy.db.select().from(debitOperations)).toMatchObject([
				{ sourceId, status: "completed", collectedAmount: "20" },
			]);
		} finally {
			await legacy.cleanup();
		}
	} finally {
		await rm(preCutover, { recursive: true, force: true });
	}
});

it("reserves distinct debit and pause nonces and recovers the saved pause bytes", async () => {
	const shared = await createTestDb();
	const replica = createDb(shared.url);
	try {
		await settleFailedProposal(SUB_SOLVER, shared.db);
		const prior = await store.createDebitOperation(shared.db, {
			sourceKind: "revert",
			sourceId: "prior-shortfall",
			subSolver: SUB_SOLVER,
			amount: 1n,
			reason: PENALTY_TX,
		});
		await store.claimDebitOperation(shared.db, prior.id, "incident-origin", 60);
		await store.recordDebitCollection(shared.db, prior.id, "incident-origin", {
			collectedAmount: 0n,
			shortfall: 1n,
		});
		await store.completeDebitOperation(shared.db, prior.id, "incident-origin");

		const debit = collectionOperator(C_L + 500n);
		const pauseHash: Hex = `0x${"aa".repeat(32)}`;
		const signPause = vi.fn(async (_nonce?: number) => ({
			rawTransaction: "0xdead" as Hex,
			hash: pauseHash,
		}));
		let paused = false;
		let pauseAttempts = 0;
		const broadcast = vi.fn(async (raw: Hex) => {
			if (raw !== "0xdead") return debit.broadcastSignedDebit(raw);
			if (++pauseAttempts === 1) throw new Error("broadcast unavailable");
			paused = true;
			return pauseHash;
		});
		const worker = {
			...config({
				...debit,
				nonceContext: async () => ({ key: "1:shared-escrow-operator", pendingNonce: 7 }),
				signPause,
				paused: async () => paused,
				transactionOutcome: async () => (paused ? "succeeded" : null),
				broadcastSignedDebit: broadcast,
			}),
			db: shared.db,
			workerId: "debit-worker",
		};
		// Prevent incidental pause processing by the debit tick so each worker owns its path.
		const debitOnly = { ...worker, operator: { ...worker.operator, signPause: undefined } };
		await Promise.all([
			runRevertDebits(debitOnly, new Map()),
			runEscrowIncidents({ ...worker, db: replica.db, workerId: "pause-worker" }),
		]);
		const operations = await shared.db.select().from(debitOperations);
		const pause = operations.find(({ sourceKind }) => sourceKind === "escrow-pause");
		const collected = operations.find(
			({ sourceKind, id }) => sourceKind === "revert" && id !== prior.id,
		);
		expect([pause?.operatorNonce, collected?.operatorNonce].sort()).toEqual([7, 8]);
		expect(collected).toMatchObject({
			status: "completed",
			collectedAmount: (C_L + 500n).toString(),
		});
		expect(pause).toMatchObject({ rawTransaction: "0xdead", transactionHash: pauseHash });
		if (!pause) throw new Error("pause operation missing");

		await shared.db
			.update(debitOperations)
			.set({ nextRetryAt: null })
			.where(eq(debitOperations.id, pause.id));
		await runEscrowIncidents({ ...worker, workerId: "pause-successor" });
		expect(signPause).toHaveBeenCalledExactlyOnceWith(pause.operatorNonce);
		expect(broadcast.mock.calls.filter(([raw]) => raw === "0xdead")).toHaveLength(2);
		expect(await store.debitOperationStatus(shared.db, pause.id)).toBe("completed");
	} finally {
		await replica.client.end();
		await shared.cleanup();
	}
});
