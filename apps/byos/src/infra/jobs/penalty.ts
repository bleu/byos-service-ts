import { Worker } from "bullmq";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { type Address, type Hex, keccak256 } from "viem";
import type { Db } from "../../db/index.js";
import type { AuditEvent } from "../../domain/audit.js";
import { bufferDebit, type DebitEscrow, revertDebit } from "../../domain/penalty.js";
import { recordRevertedDebit, runEscrowIncidents } from "../escrow-incidents.js";
import {
	accumulatePenalty,
	hasAccumulatedPenalty,
	runPenaltyCollections,
} from "../penalty-ledger.js";
import { executeNonSettlementPenalty } from "../settlement-attempts.js";
import * as store from "../storage.js";

const MAX_DEBIT_ATTEMPTS = 10;

/**
 * On-chain reason for a non-settlement debit: keccak of the raw order UID
 * bytes, same as the Rust service. No settlement tx exists to cite, so the
 * reason is the order the sub-solver won and abandoned.
 */
export function nonSettlementReason(orderUid: string): Hex {
	return keccak256(orderUid as Hex);
}

export interface PenaltyWorkerConfig {
	db: Db;
	operator: DebitEscrow;
	collateralRatioBps: bigint;
	minCollateral: bigint;
	onAuditEvent: (event: AuditEvent) => void;
	enqueueFinancialAudit?: (event: AuditEvent) => Promise<void>;
	notifyIncident?: (text: string, id: string) => Promise<void>;
	logger: Logger;
	/** Unique process-instance identity used only for expiring database leases. */
	workerId: string;
}

export function createPenaltyWorker(connection: Redis, config: PenaltyWorkerConfig): Worker {
	const attempts = new Map<number, number>();
	return new Worker(
		"penalty",
		async () => {
			await runEscrowIncidents(config);
			await runRevertDebits(config, attempts);
			await runNonSettlementDebits(config, attempts);
			await runBufferDebits(config, attempts);
		},
		{
			connection,
			prefix: "byos",
			concurrency: 1,
		},
	);
}

const LEASE_SECS = 60;
interface LandedDebit {
	requestedAmount: bigint;
	collectedAmount: bigint;
	shortfall: bigint;
	hash: Hex;
	operationId: number;
	owner: string;
}

interface BufferBatch {
	subSolver: Address;
	entryIds: number[];
}

/** The source key is the durable link between one buffer debit and its exact ledger rows. */
function bufferBatchFromSourceId(sourceId: string): BufferBatch | null {
	const match = /^subsolver:(0x[0-9a-f]{40}):entries:([1-9][0-9]*(?:,[1-9][0-9]*)*)$/.exec(
		sourceId,
	);
	const subSolver = match?.[1];
	const encodedEntryIds = match?.[2];
	if (!subSolver || !encodedEntryIds) return null;
	const entryIds = encodedEntryIds.split(",").map(Number);
	if (entryIds.some((id) => !Number.isSafeInteger(id))) return null;
	return { subSolver: subSolver as Address, entryIds };
}

/** Best-effort Slack alert; the operation stays parked until resume-debit runs. */
async function notifyExhaustedDebit(
	config: PenaltyWorkerConfig,
	operationId: number,
	subSolver: Address,
	amount: bigint,
	error: string,
): Promise<void> {
	if (!config.notifyIncident) return;
	const text = [
		"Escrow debit retry budget exhausted: manual reconciliation required",
		`Sub-solver: ${subSolver}`,
		`Operation: ${operationId}`,
		`Requested amount (native-token wei): ${amount}`,
		`Last error: ${error}`,
	].join("\n");
	try {
		await config.notifyIncident(text, `debit-exhausted-${operationId}-${Date.now()}`);
	} catch (err) {
		config.logger.error({ err, operationId }, "debit exhaustion alert deferred");
	}
}

/**
 * Performs one operation under its Postgres lease. The stored raw transaction
 * is deliberately the sole broadcast input after the first signature.
 */
async function durableDebit(
	config: PenaltyWorkerConfig,
	sourceKind: string,
	sourceId: string,
	subSolver: Address,
	amount: bigint,
	reason: Hex,
): Promise<LandedDebit | null> {
	const { db, operator, logger } = config;
	const operation = await store.createDebitOperation(db, {
		sourceKind,
		sourceId,
		subSolver,
		amount,
		reason,
	});
	const owner = config.workerId;
	const claimed = await store.claimDebitOperation(db, operation.id, owner, LEASE_SECS);
	if (!claimed) return null;

	let rawTransaction = claimed.rawTransaction;
	let transactionHash = claimed.transactionHash;
	try {
		if (!rawTransaction || !transactionHash) {
			const context = await operator.nonceContext?.();
			const nonce = context
				? await store.reserveOperatorNonce(db, claimed.id, owner, context.key, context.pendingNonce)
				: undefined;
			const signed =
				nonce === undefined
					? await operator.signDebit(subSolver, claimed.amount, claimed.reason)
					: await operator.signDebit(subSolver, claimed.amount, claimed.reason, nonce);
			if (
				!(await store.persistSignedDebit(db, claimed.id, owner, signed.rawTransaction, signed.hash))
			) {
				return null;
			}
			rawTransaction = signed.rawTransaction;
			transactionHash = signed.hash;
		}

		const outcome = await operator.debitOutcome(transactionHash, {
			subSolver: claimed.subSolver,
			reason: claimed.reason,
		});
		if (outcome && outcome !== "reverted") {
			if (!(await store.recordDebitCollection(db, claimed.id, owner, outcome))) return null;
			await runEscrowIncidents(config);
			return {
				hash: transactionHash,
				operationId: claimed.id,
				owner,
				requestedAmount: claimed.amount,
				collectedAmount: outcome.collectedAmount,
				shortfall: outcome.shortfall,
			};
		}
		if (outcome === "reverted") {
			await recordRevertedDebit(config, claimed.id, owner, transactionHash);
			return null;
		}

		const broadcastHash = await operator.broadcastSignedDebit(rawTransaction);
		if (broadcastHash.toLowerCase() !== transactionHash.toLowerCase()) {
			throw new Error(`broadcast returned unexpected debit hash ${broadcastHash}`);
		}
		const broadcastOutcome = await operator.debitOutcome(transactionHash, {
			subSolver: claimed.subSolver,
			reason: claimed.reason,
		});
		if (broadcastOutcome && broadcastOutcome !== "reverted") {
			if (!(await store.recordDebitCollection(db, claimed.id, owner, broadcastOutcome)))
				return null;
			await runEscrowIncidents(config);
			return {
				hash: transactionHash,
				operationId: claimed.id,
				owner,
				requestedAmount: claimed.amount,
				collectedAmount: broadcastOutcome.collectedAmount,
				shortfall: broadcastOutcome.shortfall,
			};
		}
		if (broadcastOutcome === "reverted") {
			await recordRevertedDebit(config, claimed.id, owner, transactionHash);
			return null;
		}
		throw new Error(`debit tx ${transactionHash} outcome is not yet known`);
	} catch (e) {
		const error = e instanceof Error ? e.message : String(e);
		await store.recordDebitFailure(db, claimed.id, owner, error);
		if ((await store.debitOperationStatus(db, claimed.id)) === "needs_reconciliation") {
			logger.error({ err: e, operationId: claimed.id }, "debit retry budget exhausted");
			await notifyExhaustedDebit(config, claimed.id, subSolver, claimed.amount, error);
		} else logger.warn({ err: e, operationId: claimed.id }, "durable debit deferred");
		return null;
	}
}

/**
 * Count a failed chain call against the per-item cap: warn while retries
 * remain, one error when the item is parked until restart.
 */
function noteDebitFailure(
	attempts: Map<number, number>,
	key: number,
	e: unknown,
	what: string,
	logger: Logger,
): void {
	const count = (attempts.get(key) ?? 0) + 1;
	attempts.set(key, count);
	if (count >= MAX_DEBIT_ATTEMPTS) {
		logger.error(
			{ err: e, id: key, attempts: count },
			`${what} keeps failing; giving up until restart`,
		);
	} else {
		logger.warn({ err: e, id: key, attempts: count }, `${what} failed; retrying next tick`);
	}
}

export async function runRevertDebits(
	config: PenaltyWorkerConfig,
	attempts: Map<number, number>,
): Promise<void> {
	const { db, operator, minCollateral, onAuditEvent, logger } = config;

	// settleFailed live rows are deleted immediately on settlement failure;
	// the penalty worker reads from proposals_log instead.
	let pending: Awaited<ReturnType<typeof store.snapshotSettleFailedFromLog>>;
	try {
		pending = await store.snapshotSettleFailedFromLog(db);
	} catch (e) {
		logger.error({ err: e }, "penalty: failed to snapshot SettleFailed from log");
		return;
	}

	for (const proposal of pending) {
		// Defense in depth: only confirmed reverts (including legacy null reasons)
		// enter this path. Driver cancellations use evidence-backed attempts.
		if (proposal.rejectionReason !== null && proposal.rejectionReason !== "SettlementReverted")
			continue;
		if ((attempts.get(proposal.id) ?? 0) >= MAX_DEBIT_ATTEMPTS) continue;

		if (!proposal.settlementTxHash) {
			logger.error({ id: proposal.id }, "settleFailed without settlement tx; cannot debit");
			continue;
		}

		if (await hasAccumulatedPenalty(db, "revert", `proposal:${proposal.id}`)) continue;
		let cost: bigint;
		try {
			cost = await operator.settlementCost(proposal.settlementTxHash);
		} catch (e) {
			noteDebitFailure(attempts, proposal.id, e, "settlement cost lookup", logger);
			continue;
		}

		const cL = proposal.settlementPenaltyCap ?? minCollateral;
		const amount = revertDebit(cost, cL);
		if (
			await accumulatePenalty(
				db,
				{
					sourceKind: "revert",
					sourceId: `proposal:${proposal.id}`,
					subSolver: proposal.subSolver,
					amount,
					reason: proposal.settlementTxHash,
				},
				proposal.id,
			)
		)
			continue;
		const landedDebit = await durableDebit(
			config,
			"revert",
			`proposal:${proposal.id}`,
			proposal.subSolver,
			amount,
			proposal.settlementTxHash,
		);
		if (!landedDebit) continue;
		const penaltyTxHash = landedDebit.hash;

		// The debit is on-chain: the cap counts chain failures only, so a
		// record failure below must not eat retry budget.
		attempts.delete(proposal.id);

		try {
			const result = await store.recordPenalty(
				db,
				proposal,
				landedDebit.collectedAmount,
				penaltyTxHash,
				{ requestedAmount: landedDebit.requestedAmount, shortfall: landedDebit.shortfall },
			);
			if ("auditEvent" in result) {
				await store.completeDebitOperation(db, landedDebit.operationId, landedDebit.owner);
				onAuditEvent(result.auditEvent);
				logger.info(
					{
						id: proposal.id,
						subSolver: proposal.subSolver,
						orderUid: proposal.orderUid,
						amount: landedDebit.collectedAmount.toString(),
						requestedAmount: landedDebit.requestedAmount.toString(),
						shortfall: landedDebit.shortfall.toString(),
						tx: penaltyTxHash,
					},
					"revert debit landed",
				);
			} else {
				await store.completeDebitOperation(db, landedDebit.operationId, landedDebit.owner);
				logger.error(
					{ id: proposal.id, error: result },
					"debit landed but proposal not marked penalized; may re-charge next tick",
				);
			}
		} catch (e) {
			logger.error(
				{ err: e, id: proposal.id },
				"debit landed but proposal not marked penalized; may re-charge next tick",
			);
		}
	}
	await collectAccumulatedPenalties(config);
}

export async function runNonSettlementDebits(
	config: PenaltyWorkerConfig,
	_attempts: Map<number, number>,
): Promise<void> {
	const { db, onAuditEvent, logger } = config;

	let pending: Awaited<ReturnType<typeof store.pendingPenalties>>;
	try {
		pending = await store.pendingPenalties(db);
	} catch (e) {
		logger.error({ err: e }, "penalty: failed to fetch pending penalties");
		return;
	}

	for (const penalty of pending) {
		try {
			if (
				await accumulatePenalty(
					db,
					{
						sourceKind: "non-settlement",
						sourceId: `attempt:${penalty.id}`,
						subSolver: penalty.subSolver,
						amount: penalty.amount,
						reason: nonSettlementReason(penalty.orderUid),
					},
					penalty.proposalId,
					penalty.id,
				)
			)
				continue;
			const landed = await executeNonSettlementPenalty(db, penalty.id, async () => {
				const value = await durableDebit(
					config,
					"non-settlement",
					`attempt:${penalty.id}`,
					penalty.subSolver,
					penalty.amount,
					nonSettlementReason(penalty.orderUid),
				);
				return value ? { hash: value.hash, value } : null;
			});
			if (!landed) continue;
			onAuditEvent({
				occurredAt: new Date(),
				kind: {
					type: "nonSettlementDebited",
					proposalId: penalty.proposalId,
					subSolver: penalty.subSolver,
					orderUid: penalty.orderUid,
					amount: landed.collectedAmount,
					requestedAmount: landed.requestedAmount,
					shortfall: landed.shortfall,
					penaltyTxHash: landed.hash,
				},
			});
			logger.info(
				{
					penaltyId: penalty.id,
					proposalId: penalty.proposalId,
					subSolver: penalty.subSolver,
					orderUid: penalty.orderUid,
					amount: landed.collectedAmount.toString(),
					requestedAmount: landed.requestedAmount.toString(),
					shortfall: landed.shortfall.toString(),
					tx: landed.hash,
				},
				"non-settlement debit landed",
			);
		} catch (error) {
			logger.error(
				{ err: error, penaltyId: penalty.id },
				"non-settlement debit deferred; durable operation retained",
			);
		}
	}
	await collectAccumulatedPenalties(config);
}

async function finalizeBufferDebit(
	config: PenaltyWorkerConfig,
	subSolver: Address,
	entryIds: number[],
	landed: LandedDebit,
): Promise<void> {
	await store.finalizeBufferEntries(config.db, subSolver, entryIds, landed.hash);
	if (!(await store.completeDebitOperation(config.db, landed.operationId, landed.owner))) {
		throw new Error("Debit operation lease changed before buffer finalization");
	}
	config.onAuditEvent({
		occurredAt: new Date(),
		kind: {
			type: "bufferDebited",
			subSolver,
			amount: landed.collectedAmount,
			requestedAmount: landed.requestedAmount,
			shortfall: landed.shortfall,
			clearTxHash: landed.hash,
			entryCount: entryIds.length,
		},
	});
	config.logger.info(
		{
			subSolver,
			amount: landed.collectedAmount.toString(),
			requestedAmount: landed.requestedAmount.toString(),
			shortfall: landed.shortfall.toString(),
			entryCount: entryIds.length,
			tx: landed.hash,
		},
		"buffer balance slashed",
	);
}

/**
 * Processes buffer accounting for all settled proposals, including equal floor and quote.
 *
 * Step 1: Record a ledger entry per proposal (signed: positive = under-delivery,
 *         negative = over-delivery credit).
 * Step 2: For each subsolver with uncleared entries, check if the outstanding
 *         balance exceeds MIN_COLLATERAL / 5. If so, request the full outstanding balance
 *         and close the batch after collection, with any shortfall absorbed by BYOS.
 *
 * Over-delivery credits offset future shortfalls but are never paid out.
 *
 * Debits use a mark-before-debit pattern to prevent double-charging on DB
 * failures after a successful on-chain debit.
 */
export async function runBufferDebits(
	config: PenaltyWorkerConfig,
	attempts: Map<number, number>,
): Promise<void> {
	const { db, operator, minCollateral, logger } = config;

	// Step 1: Snapshot settled proposals with loose slippage that have
	// no ledger entry yet.
	let pending: Awaited<ReturnType<typeof store.snapshotByStatuses>>;
	try {
		pending = await store.snapshotByStatuses(db, ["settled"]);
	} catch (e) {
		logger.error({ err: e }, "buffer: failed to snapshot settled proposals");
		return;
	}

	const bufferPending = pending;
	const affectedSubSolvers = new Set<Address>();

	// Step 2: For each proposal without a ledger entry, compute and insert one.
	for (const proposal of bufferPending) {
		if ((attempts.get(proposal.id) ?? 0) >= MAX_DEBIT_ATTEMPTS) continue;

		// Skip proposals that already have a ledger entry
		try {
			if (await store.bufferEntryExistsForProposal(db, proposal.id)) continue;
		} catch (e) {
			noteDebitFailure(attempts, proposal.id, e, "buffer entry existence check", logger);
			continue;
		}

		if (!proposal.settlementTxHash) {
			logger.error({ id: proposal.id }, "settled without settlement tx; cannot compute buffer");
			continue;
		}

		let delta: bigint;
		try {
			delta = await operator.readExecutedDelta(proposal.settlementTxHash, proposal);
		} catch (e) {
			noteDebitFailure(attempts, proposal.id, e, "readExecutedDelta", logger);
			continue;
		}

		const refPriceStr = proposal.buyTokenRefPrice;

		if (!refPriceStr || refPriceStr === "0") {
			logger.warn({ id: proposal.id }, "no buy-token ref price for buffer; skipping");
			attempts.delete(proposal.id);
			continue;
		}

		const gap = proposal.quoteBuyAmount - delta;
		const refPrice = BigInt(refPriceStr);
		const nativeAmount = bufferDebit(gap < 0n ? -gap : gap, refPrice);
		// Preserve sign: positive = under-delivery debit, negative = over-delivery credit
		const signedNativeAmount = gap < 0n ? -nativeAmount : nativeAmount;

		try {
			await store.insertBufferEntry(db, {
				subSolver: proposal.subSolver,
				proposalId: proposal.id,
				orderUid: proposal.orderUid,
				buyToken: proposal.buyToken,
				delta: delta.toString(),
				gap: gap.toString(),
				nativeTokenAmount: signedNativeAmount.toString(),
			});
			affectedSubSolvers.add(proposal.subSolver);
			attempts.delete(proposal.id);
			logger.info(
				{ id: proposal.id, gap: gap.toString(), nativeTokenAmount: signedNativeAmount.toString() },
				"buffer entry recorded",
			);
		} catch (e) {
			noteDebitFailure(attempts, proposal.id, e, "buffer entry insert", logger);
		}
	}

	// Also check subsolvers with pre-existing uncleared entries (from previous ticks
	// where balance was below threshold, or where a prior debit failed and entries
	// were reverted).
	try {
		const existing = await store.unclearedBufferSubSolvers(db);
		for (const s of existing) affectedSubSolvers.add(s);
	} catch (e) {
		logger.error({ err: e }, "buffer: failed to fetch subsolvers with uncleared entries");
	}

	// Step 3: For each affected subsolver, check if outstanding balance exceeds MIN_COLLATERAL / 5.
	// Resume a buffer batch that was marked in-flight by a worker which then
	// disappeared. Its source id names the exact entry set and its transaction
	// (if any) is already durable, so this never creates a replacement debit.
	for (const operation of await store.openDebitOperations(db, "buffer")) {
		const batch = bufferBatchFromSourceId(operation.sourceId);
		if (!batch) {
			logger.error({ operationId: operation.id }, "buffer: invalid durable operation source key");
			continue;
		}
		try {
			// A crash may have happened after creating the operation but before
			// marking its rows. Recovery always repairs that gap before a debit.
			await store.markBufferEntriesInFlight(db, batch.subSolver, batch.entryIds);
		} catch (e) {
			logger.error(
				{ err: e, operationId: operation.id },
				"buffer: failed to recover in-flight entries",
			);
			continue;
		}
		const landedDebit = await durableDebit(
			config,
			operation.sourceKind,
			operation.sourceId,
			operation.subSolver,
			operation.amount,
			operation.reason,
		);
		if (landedDebit) {
			await finalizeBufferDebit(config, batch.subSolver, batch.entryIds, landedDebit);
		}
	}

	for (const subSolver of affectedSubSolvers) {
		const operation = await store.reserveBufferBatch(db, subSolver, minCollateral / 5n);
		if (!operation) continue;
		const batch = bufferBatchFromSourceId(operation.sourceId);
		if (!batch) throw new Error("Invalid reserved buffer batch");
		const { entryIds } = batch;
		const { sourceId, reason, amount: balance } = operation;

		// (b) Sign/persist/broadcast exactly once. Failed attempts stay in-flight
		// until the durable operation is retried or explicitly reconciled.
		const landedDebit = await durableDebit(config, "buffer", sourceId, subSolver, balance, reason);
		if (!landedDebit) continue;
		const clearTxHash = landedDebit.hash;

		// (c) Finalize with the real tx hash
		try {
			await finalizeBufferDebit(config, subSolver, entryIds, landedDebit);
		} catch (e) {
			// The debit landed but finalize failed. Entries remain in-flight
			// (cleared=true, clear_tx_hash=NULL) — they will NOT be re-debited
			// because they are already marked cleared. A manual reconciliation
			// is needed to set the tx hash.
			logger.error(
				{ err: e, subSolver, tx: clearTxHash },
				"buffer debit landed but finalize failed; entries are in-flight, no double-charge risk",
			);
		}
	}
}

async function collectAccumulatedPenalties(config: PenaltyWorkerConfig) {
	await runPenaltyCollections({
		db: config.db,
		minCollateral: config.minCollateral,
		effectiveBalance: config.operator.effectiveBalance?.bind(config.operator),
		collect: (operation) =>
			durableDebit(
				config,
				operation.sourceKind,
				operation.sourceId,
				operation.subSolver,
				operation.amount,
				operation.reason,
			),
		audit: config.enqueueFinancialAudit ?? config.onAuditEvent,
		onError: (err) =>
			config.logger.error({ err }, "penalty collection deferred; durable evidence retained"),
	});
}
