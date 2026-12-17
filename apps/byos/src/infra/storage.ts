import type { RejectionReason, Status } from "@byos/common";
import { and, desc, eq, inArray, isNotNull, isNull, notExists, or, sql } from "drizzle-orm";
import { type Address, type Hex, keccak256, parseTransaction } from "viem";
import type { Db } from "../db/index.js";
import {
	bufferEntries,
	collateralState,
	debitOperations,
	deliveryObservations,
	escrowIncidents,
	operatorNonces,
	penaltyEntries,
	proposals,
	proposalsLog,
	serviceState,
	settlementAttemptMembers,
	settlementAttempts,
} from "../db/schema.js";
import type { AuditEvent } from "../domain/audit.js";
import { availableCollateral, nativeSellValue, penaltyCap } from "../domain/collateral.js";
import { bufferDebit, type DebitCollection } from "../domain/penalty.js";
import type { Proposal, SettlementOutcome } from "../domain/proposal.js";
import { ESCROW_GAS_ESTIMATION, effectiveGas } from "../domain/scoring.js";
import type { Candidate } from "./candidate-store.js";
import { serializeAuditKind } from "./jobs/audit-worker.js";
import { pendingPenaltyBalance } from "./penalty-ledger.js";
import {
	eligibleNonSettlementPenalties,
	RETRY_RECONCILIATION_REASON,
} from "./settlement-attempts.js";

// --- Store Error ---

export type StoreError =
	| { kind: "notFound"; id: number }
	| { kind: "notOwner"; id: number; owner: Address }
	// `actual` is the status the row was found in. A compare-and-swap that
	// affected no rows never learns it, so it is null there rather than a
	// stand-in string a reader could mistake for a real status.
	| { kind: "staleTransition"; id: number; expected: string; actual: string | null }
	| { kind: "database"; cause: unknown }
	| { kind: "corruptRow"; table: string; column: string; detail: string };

export function shouldRetry(error: StoreError): boolean {
	return error.kind === "database";
}

// --- Shared replica state ---

/** Publishes the valid auction price that validators use on every replica. */
export async function publishAuctionGasPrice(db: Db, gasPrice: bigint): Promise<void> {
	await db
		.insert(serviceState)
		.values({
			id: 1,
			latestAuctionGasPrice: gasPrice.toString(),
			latestAuctionGasPriceAt: sql`now()`,
		})
		.onConflictDoUpdate({
			target: serviceState.id,
			set: {
				latestAuctionGasPrice: gasPrice.toString(),
				latestAuctionGasPriceAt: sql`now()`,
			},
		});
}

/** Reads the fleet-wide auction price, retaining the configured fallback before any auction arrives. */
export async function latestAuctionGasPrice(db: Db, fallback: bigint): Promise<bigint> {
	const [state] = await db
		.select({ gasPrice: serviceState.latestAuctionGasPrice })
		.from(serviceState)
		.where(eq(serviceState.id, 1));

	return state?.gasPrice === null || state?.gasPrice === undefined
		? fallback
		: BigInt(state.gasPrice);
}

export interface DebitOperation {
	id: number;
	sourceKind: string;
	sourceId: string;
	subSolver: Address;
	amount: bigint;
	collectedAmount: bigint | null;
	shortfall: bigint | null;
	reason: Hex;
	status: string;
	operatorNonce: number | null;
	attemptCount: number;
	rawTransaction: Hex | null;
	transactionHash: Hex | null;
}

export type DebitOperationInput = Pick<
	DebitOperation,
	"sourceKind" | "sourceId" | "subSolver" | "amount" | "reason"
>;

export function rowToDebitOperation(row: typeof debitOperations.$inferSelect): DebitOperation {
	return {
		id: row.id,
		sourceKind: row.sourceKind,
		sourceId: row.sourceId,
		subSolver: row.subSolver as Address,
		amount: BigInt(row.amount),
		collectedAmount: row.collectedAmount === null ? null : BigInt(row.collectedAmount),
		shortfall: row.shortfall === null ? null : BigInt(row.shortfall),
		reason: row.reason as Hex,
		status: row.status,
		operatorNonce: row.operatorNonce,
		attemptCount: row.attemptCount,
		rawTransaction: (row.rawTransaction as Hex) ?? null,
		transactionHash: (row.transactionHash as Hex) ?? null,
	};
}

/** Stores the only transaction bytes this operation may ever broadcast. */
export async function persistSignedDebit(
	db: Db,
	id: number,
	owner: string,
	rawTransaction: Hex,
	transactionHash: Hex,
): Promise<boolean> {
	const [row] = await db
		.update(debitOperations)
		.set({
			rawTransaction: rawTransaction.toLowerCase(),
			transactionHash: transactionHash.toLowerCase(),
			status: "broadcasting",
			updatedAt: sql`now()`,
		})
		.where(
			and(
				eq(debitOperations.id, id),
				eq(debitOperations.leaseOwner, owner),
				sql`${debitOperations.rawTransaction} IS NULL`,
			),
		)
		.returning({ id: debitOperations.id });
	return row !== undefined;
}

/** Persist receipt evidence before finalizing its source or emitting financial events. */
export async function recordDebitCollection(
	db: Db,
	id: number,
	owner: string,
	collection: DebitCollection,
): Promise<boolean> {
	return db.transaction(async (tx) => {
		const [operation] = await tx
			.select()
			.from(debitOperations)
			.where(eq(debitOperations.id, id))
			.for("update");
		if (!operation || operation.leaseOwner !== owner) return false;
		if (operation.collectedAmount !== null) {
			if (
				BigInt(operation.collectedAmount) !== collection.collectedAmount ||
				BigInt(operation.shortfall ?? "0") !== collection.shortfall
			)
				throw new Error("Collection receipt changed; manual reconciliation required");
			return true;
		}
		await tx
			.update(debitOperations)
			.set({
				collectedAmount: collection.collectedAmount.toString(),
				shortfall: collection.shortfall.toString(),
				updatedAt: sql`now()`,
			})
			.where(eq(debitOperations.id, id));
		await tx
			.insert(collateralState)
			.values({ subSolver: operation.subSolver })
			.onConflictDoUpdate({
				target: collateralState.subSolver,
				set: { revision: sql`${collateralState.revision} + 1`, updatedAt: sql`now()` },
			});
		if (collection.shortfall > 0n)
			await tx
				.insert(escrowIncidents)
				.values({
					operationId: id,
					kind: "collection_shortfall",
					subSolver: operation.subSolver,
					status: "pause_required",
					details: {
						requestedAmount: operation.amount,
						collectedAmount: collection.collectedAmount.toString(),
						shortfall: collection.shortfall.toString(),
						transactionHash: operation.transactionHash,
					},
				})
				.onConflictDoNothing();
		return true;
	});
}

export async function completeDebitOperation(
	db: Pick<Db, "update">,
	id: number,
	owner: string,
	event?: AuditEvent,
): Promise<boolean> {
	const [row] = await db
		.update(debitOperations)
		.set({
			status: "completed",
			...(event
				? {
						auditEvent: {
							occurredAt: event.occurredAt.toISOString(),
							kind: serializeAuditKind(event.kind),
						},
					}
				: {}),
			leaseOwner: null,
			leaseExpiresAt: null,
			nextRetryAt: null,
			updatedAt: sql`now()`,
		})
		.where(and(eq(debitOperations.id, id), eq(debitOperations.leaseOwner, owner)))
		.returning({ id: debitOperations.id });
	return row !== undefined;
}

/** Creates exactly one durable operation for a chargeable event. */
export async function createDebitOperation(
	db: Pick<Db, "insert" | "select">,
	operation: DebitOperationInput,
): Promise<DebitOperation> {
	await db
		.insert(debitOperations)
		.values({
			sourceKind: operation.sourceKind,
			sourceId: operation.sourceId,
			subSolver: operation.subSolver.toLowerCase(),
			amount: operation.amount.toString(),
			reason: operation.reason.toLowerCase(),
		})
		.onConflictDoNothing();
	const [row] = await db
		.select()
		.from(debitOperations)
		.where(
			and(
				eq(debitOperations.sourceKind, operation.sourceKind),
				sql`byos_source_digest(${debitOperations.sourceId}) = byos_source_digest(${operation.sourceId})`,
				eq(debitOperations.sourceId, operation.sourceId),
			),
		);
	if (!row) throw new Error("debit operation disappeared after creation");
	return rowToDebitOperation(row);
}

/** Atomically grants an unowned or expired lease to one replica. */
export async function claimDebitOperation(
	db: Db,
	id: number,
	owner: string,
	leaseSecs: number,
): Promise<DebitOperation | null> {
	const [row] = await db
		.update(debitOperations)
		.set({
			leaseOwner: owner,
			leaseExpiresAt: sql`now() + make_interval(secs => ${leaseSecs})`,
			updatedAt: sql`now()`,
		})
		.where(
			and(
				eq(debitOperations.id, id),
				inArray(debitOperations.status, ["pending", "broadcasting"]),
				sql`(${debitOperations.nextRetryAt} IS NULL OR ${debitOperations.nextRetryAt} <= now())`,
				or(
					sql`${debitOperations.leaseExpiresAt} IS NULL`,
					sql`${debitOperations.leaseExpiresAt} < now()`,
				),
			),
		)
		.returning();
	return row ? rowToDebitOperation(row) : null;
}

/** Records a recoverable broadcast/lookup failure against the operation lease. */
export async function recordDebitFailure(
	db: Pick<Db, "update">,
	id: number,
	owner: string,
	error: string,
	retryDelaySeconds = 0,
): Promise<string | undefined> {
	const [row] = await db
		.update(debitOperations)
		.set({
			attemptCount: sql`${debitOperations.attemptCount} + 1`,
			lastError: error,
			status: sql`CASE WHEN ${debitOperations.attemptCount} + 1 >= 10 THEN 'needs_reconciliation' ELSE 'pending' END`,
			nextRetryAt: sql`CASE WHEN ${debitOperations.attemptCount} + 1 >= 10 THEN NULL ELSE now() + make_interval(secs => ${retryDelaySeconds}) END`,
			leaseOwner: null,
			leaseExpiresAt: null,
			updatedAt: sql`now()`,
		})
		.where(and(eq(debitOperations.id, id), eq(debitOperations.leaseOwner, owner)))
		.returning({ status: debitOperations.status });
	return row?.status;
}

export async function debitOperationStatus(db: Db, id: number): Promise<string | null> {
	const [operation] = await db
		.select({ status: debitOperations.status })
		.from(debitOperations)
		.where(eq(debitOperations.id, id));
	return operation?.status ?? null;
}

function canResumeAttempt(
	attempt: typeof settlementAttempts.$inferSelect,
	operation: typeof debitOperations.$inferSelect,
): boolean {
	return (
		attempt.status === "needs_reconciliation" &&
		attempt.reconciliationReason === RETRY_RECONCILIATION_REASON &&
		attempt.outcome === null &&
		attempt.startedAt !== null &&
		attempt.abandonedAt !== null &&
		attempt.amount === operation.amount &&
		attempt.subSolver === operation.subSolver
	);
}

/** Returns a reconciliation-paused operation to the durable retry loop. */
export async function resumeDebitOperation(db: Db, id: number): Promise<boolean> {
	return db.transaction(async (tx) => {
		const [operation] = await tx.select().from(debitOperations).where(eq(debitOperations.id, id));
		if (operation?.status !== "needs_reconciliation") return false;
		const attemptIds: number[] = [];
		if (operation.sourceKind === "penalty-batch") {
			const members = await tx
				.select({ entry: penaltyEntries, source: debitOperations })
				.from(penaltyEntries)
				.innerJoin(debitOperations, eq(debitOperations.id, penaltyEntries.sourceOperationId))
				.where(eq(penaltyEntries.collectionOperationId, id));
			if (
				!members.length ||
				members.some(
					({ entry, source }) =>
						entry.closed || source.status !== "pending" || source.subSolver !== operation.subSolver,
				)
			)
				return false;
			if (
				members.reduce((sum, { source }) => sum + BigInt(source.amount), 0n) !==
				BigInt(operation.amount)
			)
				return false;

			const abandonment = members.filter(({ entry }) => entry.attemptId !== null);
			const ids = abandonment.map(({ entry }) => entry.attemptId as number);
			const attempts = ids.length
				? await tx
						.select()
						.from(settlementAttempts)
						.where(inArray(settlementAttempts.id, ids))
						.orderBy(settlementAttempts.id)
						.for("update")
				: [];
			for (const { entry, source } of abandonment) {
				const attempt = attempts.find((row) => row.id === entry.attemptId);
				if (!attempt || !canResumeAttempt(attempt, source)) return false;
				attemptIds.push(attempt.id);
			}

			const proposalIds = members.map(({ entry }) => entry.proposalId);
			await tx
				.select({ id: proposals.id })
				.from(proposals)
				.where(inArray(proposals.id, proposalIds))
				.orderBy(proposals.id)
				.for("update");
			const logs = await tx
				.select()
				.from(proposalsLog)
				.where(inArray(proposalsLog.id, proposalIds))
				.orderBy(proposalsLog.id)
				.for("update");
			if (
				members.some(
					({ entry, source }) =>
						entry.attemptId === null &&
						!logs.some(
							(log) =>
								log.id === entry.proposalId &&
								log.status === "settleFailed" &&
								(log.rejectionReason === null || log.rejectionReason === "SettlementReverted") &&
								log.settlementTxHash === source.reason,
						),
				)
			)
				return false;
		}
		if (operation.sourceKind === "non-settlement") {
			const match = /^attempt:([1-9]\d*)$/.exec(operation.sourceId);
			if (!match?.[1]) return false; // Legacy charges require evidence review.
			const attemptId = Number(match[1]);
			if (!Number.isSafeInteger(attemptId)) return false;
			const [attempt] = await tx
				.select()
				.from(settlementAttempts)
				.where(eq(settlementAttempts.id, attemptId))
				.for("update");
			if (!attempt || !canResumeAttempt(attempt, operation)) return false;
			attemptIds.push(attemptId);
		}
		const resumed = await tx
			.update(debitOperations)
			.set({
				status: "pending",
				attemptCount: 0,
				lastError: null,
				nextRetryAt: sql`now()`,
				leaseOwner: null,
				leaseExpiresAt: null,
				updatedAt: sql`now()`,
			})
			.where(and(eq(debitOperations.id, id), eq(debitOperations.status, "needs_reconciliation")))
			.returning({ id: debitOperations.id });
		if (!resumed.length) return false;
		if (attemptIds.length)
			await tx
				.update(settlementAttempts)
				.set({ status: "eligible", reconciliationReason: null })
				.where(inArray(settlementAttempts.id, attemptIds));
		return true;
	});
}

/** Operations needing automatic recovery; reconciliation-paused rows stay untouched. */
export async function openDebitOperations(db: Db, sourceKind: string): Promise<DebitOperation[]> {
	const rows = await db
		.select()
		.from(debitOperations)
		.where(
			and(
				eq(debitOperations.sourceKind, sourceKind),
				inArray(debitOperations.status, ["pending", "broadcasting"]),
			),
		);
	return rows.map(rowToDebitOperation);
}

// --- Row Codec ---

type ProposalRow = typeof proposals.$inferSelect | typeof proposalsLog.$inferSelect;

function rowToProposal(row: ProposalRow): Proposal {
	const interactions = (
		row.interactions as Array<{ target: string; value: string; callData: string }>
	).map((i) => ({
		target: i.target as Address,
		value: BigInt(i.value),
		callData: i.callData as Hex,
	}));

	return {
		id: row.id,
		subSolver: row.subSolver as Address,
		orderUid: row.orderUid,
		orderUidHash: row.orderUidHash as Hex,
		sellAmount: BigInt(row.sellAmount),
		minBuyAmount: BigInt(row.minBuyAmount),
		quoteBuyAmount: BigInt(row.quoteBuyAmount),
		gasLimit: row.gasLimit == null ? null : BigInt(row.gasLimit),
		sellToken: row.sellToken as Address,
		buyToken: row.buyToken as Address,
		interactions,
		interactionsHash: row.interactionsHash as Hex,
		validUntil: BigInt(row.validUntil),
		nonce: BigInt(row.nonce),
		signature: row.signature as Hex,
		status: row.status as Status,
		rejectionReason: row.rejectionReason ?? null,
		gasUsed: row.gasUsed != null ? BigInt(row.gasUsed) : null,
		estimatedGas: row.estimatedGas != null ? BigInt(row.estimatedGas) : null,
		trampoline: (row.trampoline as Address) ?? null,
		settlementTxHash: (row.settlementTxHash as Hex) ?? null,
		penaltyTxHash: (row.penaltyTxHash as Hex) ?? null,
		simulationFailureParams: row.simulationFailureParams ?? null,
		createdAt: row.createdAt,
		statusChangedAt: row.statusChangedAt,
		sellTokenRefPrice: row.sellTokenRefPrice ?? null,
		buyTokenRefPrice: row.buyTokenRefPrice ?? null,
		settlementPenaltyCap:
			row.settlementPenaltyCap == null ? null : BigInt(row.settlementPenaltyCap),
		surplusTokenRefPrice: row.surplusTokenRefPrice ?? null,
		auctionGasPrice: row.auctionGasPrice ?? null,
		clearingPrices: (row.clearingPrices as Record<string, string>) ?? null,
		simulationBuyAmount: row.simulationBuyAmount != null ? BigInt(row.simulationBuyAmount) : null,
		auctionId: row.auctionId ?? null,
	};
}

function tryRowToProposal(row: ProposalRow): Proposal | null {
	try {
		return rowToProposal(row);
	} catch {
		return null;
	}
}

/**
 * Whether the `id` column can hold this value.
 *
 * Ids reach the store from the sequence, always in range, and from the URL
 * path, which is whatever `Number()` made of it. Sending a fraction or a value
 * past the column's range to Postgres raises a driver error, and the handler
 * turns that into a 500 for what is really a miss.
 */
function isStorableId(id: number): boolean {
	return Number.isSafeInteger(id) && id >= 0;
}

function interactionsToJson(interactions: Proposal["interactions"]) {
	return interactions.map((i) => ({
		target: i.target.toLowerCase(),
		value: i.value.toString(),
		callData: i.callData.toLowerCase(),
	}));
}

/**
 * Canonical fingerprint of every field committed by the proposal signature.
 * It is deliberately derived rather than persisted so replay checks cannot
 * drift from the actual signed payload as the row shape evolves.
 */
export function signedProposalFingerprint(proposal: ProposalInput | Proposal): string {
	return JSON.stringify({
		subSolver: proposal.subSolver.toLowerCase(),
		orderUid: proposal.orderUid.toLowerCase(),
		orderUidHash: proposal.orderUidHash.toLowerCase(),
		sellToken: proposal.sellToken.toLowerCase(),
		buyToken: proposal.buyToken.toLowerCase(),
		sellAmount: proposal.sellAmount.toString(),
		minBuyAmount: proposal.minBuyAmount.toString(),
		quoteBuyAmount: proposal.quoteBuyAmount.toString(),
		gasLimit: proposal.gasLimit?.toString() ?? null,
		interactions: interactionsToJson(proposal.interactions),
		interactionsHash: proposal.interactionsHash.toLowerCase(),
		validUntil: proposal.validUntil.toString(),
		nonce: proposal.nonce.toString(),
		signature: proposal.signature.toLowerCase(),
	});
}

// --- Writes ---

/**
 * Fields a caller must supply when creating a proposal. DB-managed fields
 * (createdAt, statusChangedAt, simulationFailureParams) are excluded because
 * they are set by the database or populated only after simulation.
 */
export type ProposalInput = Omit<
	Proposal,
	"id" | "createdAt" | "statusChangedAt" | "simulationFailureParams"
>;

export interface SolutionPrices {
	sellTokenRefPrice: string;
	surplusTokenRefPrice: string;
	auctionGasPrice: string;
	/** Clearing prices map: { [tokenAddress]: decimalString } */
	clearingPrices: Record<string, string>;
}

/**
 * Writes a candidate directly to proposals_log without going through the
 * proposals table. Used for candidates that are flushed from memory at
 * auction close, cancelled, or rejected inline (never inserted into proposals).
 */
export async function writeToLog(
	db: Db,
	id: number,
	proposal: ProposalInput,
	status: Status,
	rejectionReason: string | null,
	simulationFailureParams: unknown | null,
): Promise<void> {
	const now = new Date();
	await db
		.insert(proposalsLog)
		.values({
			id,
			subSolver: proposal.subSolver.toLowerCase(),
			orderUid: proposal.orderUid.toLowerCase(),
			orderUidHash: proposal.orderUidHash.toLowerCase(),
			sellAmount: proposal.sellAmount.toString(),
			minBuyAmount: proposal.minBuyAmount.toString(),
			quoteBuyAmount: proposal.quoteBuyAmount.toString(),
			gasLimit: proposal.gasLimit?.toString() ?? null,
			sellToken: proposal.sellToken.toLowerCase(),
			buyToken: proposal.buyToken.toLowerCase(),
			interactions: proposal.interactions.map((i) => ({
				target: i.target.toLowerCase(),
				value: i.value.toString(),
				callData: i.callData.toLowerCase(),
			})),
			interactionsHash: proposal.interactionsHash.toLowerCase(),
			validUntil: proposal.validUntil.toString(),
			nonce: proposal.nonce.toString(),
			signature: proposal.signature.toLowerCase(),
			status,
			rejectionReason,
			gasUsed: proposal.gasUsed != null ? Number(proposal.gasUsed) : null,
			estimatedGas: proposal.estimatedGas?.toString() ?? null,
			trampoline: proposal.trampoline?.toLowerCase() ?? null,
			settlementTxHash: null,
			penaltyTxHash: null,
			simulationFailureParams: simulationFailureParams ?? null,
			sellTokenRefPrice: proposal.sellTokenRefPrice,
			validationSellTokenRefPrice: proposal.sellTokenRefPrice,
			buyTokenRefPrice: proposal.buyTokenRefPrice ?? null,
			auctionId: proposal.auctionId ?? null,
			createdAt: now,
			statusChangedAt: now,
		})
		.onConflictDoNothing();
}

function submittedRow(
	candidate: Candidate,
	buyTokenRefPrice: string,
	solutionPrices: SolutionPrices,
	settlementPenaltyCap: bigint | null,
) {
	return {
		id: candidate.id,
		subSolver: candidate.subSolver.toLowerCase(),
		orderUid: candidate.orderUid.toLowerCase(),
		orderUidHash: candidate.orderUidHash.toLowerCase(),
		sellAmount: candidate.sellAmount.toString(),
		minBuyAmount: candidate.minBuyAmount.toString(),
		quoteBuyAmount: candidate.quoteBuyAmount.toString(),
		gasLimit: candidate.gasLimit?.toString() ?? null,
		sellToken: candidate.sellToken.toLowerCase(),
		buyToken: candidate.buyToken.toLowerCase(),
		interactions: candidate.interactions.map((i) => ({
			target: i.target.toLowerCase(),
			value: i.value.toString(),
			callData: i.callData.toLowerCase(),
		})),
		interactionsHash: candidate.interactionsHash.toLowerCase(),
		validUntil: candidate.validUntil.toString(),
		nonce: candidate.nonce.toString(),
		signature: candidate.signature.toLowerCase(),
		simulationFailureParams: candidate.simulationParams ?? null,
		status: "submitted" as const,
		rejectionReason: null,
		gasUsed: Number(candidate.gasUsed),
		estimatedGas: candidate.estimatedGas.toString(),
		trampoline: candidate.trampoline.toLowerCase(),
		simulationBuyAmount: candidate.simulationBuyAmount?.toString() ?? null,
		sellTokenRefPrice: solutionPrices.sellTokenRefPrice,
		validationSellTokenRefPrice: candidate.sellTokenRefPrice,
		buyTokenRefPrice,
		settlementPenaltyCap: settlementPenaltyCap?.toString() ?? null,
		surplusTokenRefPrice: solutionPrices.surplusTokenRefPrice,
		auctionGasPrice: solutionPrices.auctionGasPrice,
		clearingPrices: solutionPrices.clearingPrices,
		auctionId: candidate.auctionId,
		createdAt: candidate.createdAt,
	};
}

/**
 * Inserts a candidate into the proposals table as submitted.
 */
export async function insertAsSubmitted(
	db: Pick<Db, "insert">,
	candidate: Candidate,
	buyTokenRefPrice: string,
	solutionPrices: SolutionPrices,
	settlementPenaltyCap: bigint | null = null,
): Promise<void> {
	await db
		.insert(proposals)
		.values(submittedRow(candidate, buyTokenRefPrice, solutionPrices, settlementPenaltyCap));
}

/** One route /solve could bid for an order. */
export interface BidOption {
	candidate: Candidate;
	buyTokenRefPrice: string;
	solutionPrices: SolutionPrices;
	settlementPenaltyCap: bigint;
}

/**
 * Admit at most one bid per order against the committed bids of every /solve
 * replica. Orders are taken in the given order and their options best first;
 * an option is taken only while its sub-solver's collateral covers it together
 * with that sub-solver's other bids.
 *
 * One transaction serves the whole auction, so its cost grows with the number
 * of sub-solvers, not orders: /solve must answer before the driver's deadline.
 * Returns the admitted option per order, or null.
 */
export async function insertCollateralizedBids(
	db: Db,
	orders: readonly (readonly BidOption[])[],
	minCollateral: bigint,
	collateralRatioBps: bigint,
	cachedBalance: (subSolver: Address, revision: string) => bigint | null,
): Promise<(BidOption | null)[]> {
	const subSolvers = [
		...new Set(
			orders.flatMap((options) =>
				options.map((option) => option.candidate.subSolver.toLowerCase() as Address),
			),
		),
	].sort();
	if (subSolvers.length === 0) return orders.map(() => null);
	const candidateIds = orders.flatMap((options) => options.map((option) => option.candidate.id));

	return db.transaction(
		async (tx) => {
			await tx.execute(sql`SET LOCAL lock_timeout = '25ms'`);
			// Sorted, so concurrent replicas cannot deadlock on each other's locks.
			for (const subSolver of subSolvers)
				await tx.execute(
					sql`SELECT pg_advisory_xact_lock(hashtextextended(${`collateral:${subSolver}`}, 0))`,
				);

			const [existing, collections, inflights] = await Promise.all([
				tx.select({ id: proposals.id }).from(proposals).where(inArray(proposals.id, candidateIds)),
				tx.select().from(collateralState).where(inArray(collateralState.subSolver, subSolvers)),
				Promise.all(subSolvers.map((subSolver) => fetchInflightDataBySubSolver(tx, subSolver))),
			]);
			const taken = new Set(existing.map((row) => row.id));
			const collectionBySubSolver = new Map(collections.map((row) => [row.subSolver, row]));

			const accounts = new Map(
				subSolvers.map((subSolver, index) => {
					const inflight = inflights[index] ?? {
						proposals: [],
						bufferBalance: 0n,
						penaltyBalance: 0n,
					};
					const collection = collectionBySubSolver.get(subSolver);
					const balance = cachedBalance(subSolver, String(collection?.revision ?? 0));
					const available =
						balance === null
							? null
							: availableCollateral(balance, inflight.bufferBalance, inflight.penaltyBalance);
					const eligible =
						balance !== null &&
						balance >= minCollateral &&
						available !== null &&
						!(inflight.penaltyBalance > 0n && available < minCollateral);
					return [
						subSolver,
						{
							collectedAt: collection?.updatedAt ?? null,
							eligible,
							available: available ?? 0n,
							inflight: inflight.proposals,
							exposure: null as bigint | null,
						},
					];
				}),
			);

			const chosen = orders.map((options) => {
				for (const option of options) {
					const { candidate } = option;
					if (taken.has(candidate.id)) continue;
					const account = accounts.get(candidate.subSolver.toLowerCase() as Address);
					if (!account?.eligible) continue;
					if (account.collectedAt && candidate.createdAt <= account.collectedAt) continue;
					const gasPrice = BigInt(option.solutionPrices.auctionGasPrice);
					// Committed bids keep the gas price of their own auction.
					account.exposure ??= account.inflight.reduce((sum, bid) => {
						const cap =
							bid.settlementPenaltyCap ??
							penaltyCap(bid.sellAmountNative, collateralRatioBps, minCollateral);
						const gas =
							bid.estimatedGas === null
								? (bid.gasUsed ?? ESCROW_GAS_ESTIMATION)
								: effectiveGas(bid.estimatedGas);
						return sum + cap + gas * (bid.auctionGasPrice ?? gasPrice);
					}, 0n);
					const cost =
						option.settlementPenaltyCap + effectiveGas(candidate.estimatedGas) * gasPrice;
					if (account.exposure + cost > account.available) continue;
					account.exposure += cost;
					return option;
				}
				return null;
			});

			const rows = chosen.flatMap((option) =>
				option
					? [
							submittedRow(
								option.candidate,
								option.buyTokenRefPrice,
								option.solutionPrices,
								option.settlementPenaltyCap,
							),
						]
					: [],
			);
			if (rows.length === 0) return chosen;
			const inserted = new Set(
				(
					await tx
						.insert(proposals)
						.values(rows)
						.onConflictDoNothing()
						.returning({ id: proposals.id })
				).map((row) => row.id),
			);
			// A row that lost a race is not bid; its reserve only made this
			// auction more conservative.
			return chosen.map((option) => (option && inserted.has(option.candidate.id) ? option : null));
		},
		{ isolationLevel: "read committed" },
	);
}

export async function transition(
	db: Db,
	proposal: Proposal,
	toStatus: Status,
): Promise<{ auditEvent: AuditEvent } | StoreError> {
	const result = await db
		.update(proposals)
		.set({ status: toStatus, statusChangedAt: sql`now()` })
		.where(and(eq(proposals.id, proposal.id), eq(proposals.status, proposal.status)))
		.returning({ id: proposals.id });

	if (result.length === 0) {
		return {
			kind: "staleTransition",
			id: proposal.id,
			expected: proposal.status,
			actual: null,
		};
	}

	const auditEvent: AuditEvent = {
		occurredAt: new Date(),
		kind: {
			type: "statusChanged",
			proposalId: proposal.id,
			subSolver: proposal.subSolver,
			orderUid: proposal.orderUid,
			from: proposal.status,
			to: toStatus,
			rejectionReason: null,
			settlementTxHash: null,
		},
	};

	return { auditEvent };
}

export async function applySettlementOutcome(
	db: Db,
	proposal: Proposal,
	outcome: SettlementOutcome,
): Promise<{ auditEvent: AuditEvent | null; cancelledAuditEvents: AuditEvent[] } | StoreError> {
	const result = await db.transaction(async (tx) => {
		const [locked] = await tx
			.select({
				status: proposals.status,
				rejectionReason: proposals.rejectionReason,
				subSolver: proposals.subSolver,
				orderUid: proposals.orderUid,
			})
			.from(proposals)
			.where(eq(proposals.id, proposal.id))
			.for("update");

		if (!locked) {
			return { kind: "notFound" as const, id: proposal.id };
		}

		const from = locked.status as Status;
		let toStatus: Status | null = null;
		let txHash: Hex | null = null;

		// In the new design only `submitted` proposals are in the proposals table.
		switch (outcome.kind) {
			case "started":
				// No-op: no separate executing state; proposal remains submitted.
				break;
			case "succeeded":
				if (from === "submitted") {
					toStatus = "settled";
					txHash = outcome.txHash;
				}
				break;
			case "reverted":
				if (from === "submitted") {
					toStatus = "settleFailed";
					txHash = outcome.txHash;
				}
				break;
			case "cancelled":
				if (from === "submitted") toStatus = "settleFailed";
				break;
			case "abandoned":
				if (from === "submitted") {
					toStatus = "lost";
				}
				break;
		}

		if (!toStatus) {
			return { auditEvent: null, cancelledAuditEvents: [] };
		}

		const rejectionReason: RejectionReason | null =
			outcome.kind === "reverted"
				? "SettlementReverted"
				: outcome.kind === "cancelled"
					? "DriverCancelled"
					: toStatus === "lost"
						? "UnknownOutput"
						: null;

		await tx
			.update(proposals)
			.set({
				status: toStatus,
				...(txHash ? { settlementTxHash: txHash.toLowerCase() } : {}),
				...(outcome.kind === "reverted"
					? { settlementPenaltyCap: proposal.settlementPenaltyCap?.toString() ?? null }
					: {}),
				// Displayed failure reasons never authorize a debit: financial eligibility
				// requires separate settlement-attempt evidence.
				rejectionReason,
				statusChangedAt: sql`now()`,
			})
			.where(eq(proposals.id, proposal.id));

		// On success, cancel any other submitted proposals for the same order.
		const cancelled =
			outcome.kind === "succeeded"
				? await tx
						.select({ id: proposals.id, status: proposals.status })
						.from(proposals)
						.where(
							and(
								eq(proposals.subSolver, locked.subSolver),
								eq(proposals.orderUid, locked.orderUid),
								sql`${proposals.id} <> ${proposal.id}`,
								eq(proposals.status, "submitted"),
							),
						)
						.for("update")
				: [];

		if (cancelled.length > 0) {
			await tx
				.update(proposals)
				.set({ status: "cancelled" as Status, statusChangedAt: sql`now()` })
				.where(
					inArray(
						proposals.id,
						cancelled.map((sibling) => sibling.id),
					),
				);
		}

		// Delete terminal rows immediately so the proposals table holds only
		// submitted proposals. The trigger has already mirrored the final state
		// to proposals_log. Settled proposals stay until the buffer accounting
		// worker processes them.
		if (toStatus === "lost" || toStatus === "settleFailed") {
			await tx.delete(proposals).where(eq(proposals.id, proposal.id));
		}

		const auditEvent: AuditEvent = {
			occurredAt: new Date(),
			kind: {
				type: "statusChanged",
				proposalId: proposal.id,
				subSolver: proposal.subSolver,
				orderUid: proposal.orderUid,
				from,
				to: toStatus,
				rejectionReason,
				settlementTxHash: txHash,
			},
		};

		return {
			auditEvent,
			cancelledAuditEvents: cancelled.map((sibling) => ({
				occurredAt: new Date(),
				kind: {
					type: "statusChanged" as const,
					proposalId: sibling.id,
					subSolver: locked.subSolver as Address,
					orderUid: locked.orderUid,
					from: sibling.status as Status,
					to: "cancelled" as Status,
					rejectionReason: null,
					settlementTxHash: null,
				},
			})),
		};
	});

	return result;
}

export async function recordPenalty(
	db: Pick<Db, "update">,
	proposal: Proposal,
	amount: bigint,
	penaltyTxHash: Hex,
	collection?: { requestedAmount: bigint; shortfall: bigint },
): Promise<{ auditEvent: AuditEvent } | StoreError> {
	// settleFailed live rows are deleted immediately; update proposals_log instead.
	// Guard on penalty_tx_hash IS NULL for idempotency — a debit that landed but
	// whose record call was retried must not overwrite the first hash.
	const result = await db
		.update(proposalsLog)
		.set({ penaltyTxHash: penaltyTxHash.toLowerCase() })
		.where(
			and(
				eq(proposalsLog.id, proposal.id),
				eq(proposalsLog.status, "settleFailed"),
				// Null reasons are legacy genuine reverts; never reclassify old losses.
				or(
					eq(proposalsLog.rejectionReason, "SettlementReverted"),
					sql`${proposalsLog.rejectionReason} IS NULL`,
				),
				sql`${proposalsLog.penaltyTxHash} IS NULL`,
			),
		)
		.returning({ id: proposalsLog.id });

	if (result.length === 0) {
		return {
			kind: "staleTransition",
			id: proposal.id,
			expected: "settleFailed",
			actual: null,
		};
	}

	const auditEvent: AuditEvent = {
		occurredAt: new Date(),
		kind: {
			type: "penalized",
			proposalId: proposal.id,
			subSolver: proposal.subSolver,
			orderUid: proposal.orderUid,
			amount,
			...collection,
			settlementTxHash: proposal.settlementTxHash,
			penaltyTxHash,
		},
	};

	return { auditEvent };
}

/**
 * Redacts bulk debug data from old `proposals_log` rows to keep the table lean.
 * Sets `interactions` to `[]` and `simulation_failure_params` to `null` for rows
 * whose `created_at` is older than `olderThanSecs`. The rest of the row (amounts,
 * tokens, status, rejection reason, tx hashes, gas) is preserved forever.
 *
 * Also clears expired diagnostics on live rows so future mirror updates cannot
 * restore them. Returns the number of distinct proposals redacted.
 */
export async function redactOldLogEntries(db: Db, olderThanSecs: number): Promise<number> {
	return db.transaction(async (tx) => {
		// Clear the live copy first: its mirror trigger must not restore expired
		// diagnostics during a later status transition. Keep live interactions.
		const liveRows = await tx
			.update(proposals)
			.set({ simulationFailureParams: null })
			.where(
				and(
					sql`created_at < now() - make_interval(secs => ${olderThanSecs})`,
					sql`simulation_failure_params is not null`,
				),
			)
			.returning({ id: proposals.id });
		const result = await tx
			.update(proposalsLog)
			.set({ interactions: sql`'[]'::jsonb`, simulationFailureParams: null })
			.where(
				and(
					sql`created_at < now() - make_interval(secs => ${olderThanSecs})`,
					or(sql`jsonb_array_length(interactions) > 0`, sql`simulation_failure_params is not null`),
				),
			)
			.returning({ id: proposalsLog.id });
		return new Set([...liveRows, ...result].map((row) => row.id)).size;
	});
}

/**
 * Returns the distinct set of all sub-solver addresses that have ever submitted
 * a proposal. Used to prefetch escrow balances at /solve arrival.
 */
export async function allSubSolvers(db: Db): Promise<Address[]> {
	const rows = await db.selectDistinct({ subSolver: proposals.subSolver }).from(proposals);
	return rows.map((r) => r.subSolver as Address);
}

// --- Reads ---

export async function get(db: Db, id: number): Promise<Proposal | null> {
	if (!isStorableId(id)) return null;
	const [row] = await db.select().from(proposals).where(eq(proposals.id, id));
	if (!row) return null;
	return rowToProposal(row);
}

export async function getForOwner(
	db: Db,
	id: number,
	subSolver: Address,
): Promise<Proposal | StoreError> {
	if (!isStorableId(id)) {
		return { kind: "notFound", id };
	}

	const [row] = await db
		.select()
		.from(proposals)
		.where(and(eq(proposals.id, id), eq(proposals.subSolver, subSolver.toLowerCase())));

	if (row) return rowToProposal(row);

	// Proposal may have been swept from the active store — check the permanent log.
	const [logRow] = await db
		.select()
		.from(proposalsLog)
		.where(and(eq(proposalsLog.id, id), eq(proposalsLog.subSolver, subSolver.toLowerCase())));

	if (!logRow) {
		return { kind: "notFound", id };
	}
	return rowToProposal(logRow);
}

export async function listByOrderUidForOwner(
	db: Db,
	orderUid: string,
	owner: Address,
	includeArchived = false,
): Promise<Proposal[]> {
	if (includeArchived) {
		const rows = await db
			.select()
			.from(proposalsLog)
			.where(
				and(
					eq(proposalsLog.orderUid, orderUid.toLowerCase()),
					eq(proposalsLog.subSolver, owner.toLowerCase()),
				),
			)
			.orderBy(desc(proposalsLog.id));
		return rows.map(tryRowToProposal).filter((p): p is Proposal => p !== null);
	}

	const rows = await db
		.select()
		.from(proposals)
		.where(
			and(
				eq(proposals.orderUid, orderUid.toLowerCase()),
				eq(proposals.subSolver, owner.toLowerCase()),
				eq(proposals.status, "submitted"),
			),
		)
		.orderBy(proposals.id);

	return rows.map(tryRowToProposal).filter((p): p is Proposal => p !== null);
}

export async function listBySubSolver(
	db: Db,
	subSolver: Address,
	includeArchived = false,
): Promise<Proposal[]> {
	if (includeArchived) {
		const rows = await db
			.select()
			.from(proposalsLog)
			.where(eq(proposalsLog.subSolver, subSolver.toLowerCase()))
			.orderBy(desc(proposalsLog.id));
		return rows.map(tryRowToProposal).filter((p): p is Proposal => p !== null);
	}

	const rows = await db
		.select()
		.from(proposals)
		.where(and(eq(proposals.subSolver, subSolver.toLowerCase()), eq(proposals.status, "submitted")))
		.orderBy(proposals.id);

	return rows.map(tryRowToProposal).filter((p): p is Proposal => p !== null);
}

/**
 * Returns submitted proposal data and outstanding buffer balance for a subsolver.
 * Used by Gate 2 of the cumulative exposure check (CIP-87).
 *
 * In the new design candidates live in memory and are not yet in the DB.
 * The caller (validator) adds the current candidate's exposure itself; only
 * proposals already sent to the driver and reverts awaiting penalty pricing count here.
 */
export async function fetchInflightDataBySubSolver(
	db: Pick<Db, "select" | "execute">,
	subSolver: Address,
): Promise<{
	proposals: {
		id: number;
		gasUsed: bigint | null;
		estimatedGas: bigint | null;
		sellAmountNative: bigint | null;
		auctionGasPrice: bigint | null;
		settlementPenaltyCap: bigint | null;
	}[];
	bufferBalance: bigint;
	penaltyBalance: bigint;
}> {
	const address = subSolver.toLowerCase();
	const live = db
		.select({
			id: proposals.id,
			gasUsed: proposals.gasUsed,
			estimatedGas: proposals.estimatedGas,
			sellAmount: proposals.sellAmount,
			sellTokenRefPrice: proposals.validationSellTokenRefPrice,
			auctionGasPrice: proposals.auctionGasPrice,
			settlementPenaltyCap: proposals.settlementPenaltyCap,
		})
		.from(proposals)
		.where(and(eq(proposals.subSolver, address), eq(proposals.status, "submitted")));

	// Read the live and archived rows in one statement so a revert remains
	// reserved when /notify moves it to the log before the worker prices it.
	const unpricedReverts = db
		.select({
			id: proposalsLog.id,
			gasUsed: proposalsLog.gasUsed,
			estimatedGas: proposalsLog.estimatedGas,
			sellAmount: proposalsLog.sellAmount,
			sellTokenRefPrice: proposalsLog.validationSellTokenRefPrice,
			auctionGasPrice: proposalsLog.auctionGasPrice,
			settlementPenaltyCap: proposalsLog.settlementPenaltyCap,
		})
		.from(proposalsLog)
		.where(
			and(
				eq(proposalsLog.subSolver, address),
				eq(proposalsLog.status, "settleFailed"),
				or(
					eq(proposalsLog.rejectionReason, "SettlementReverted"),
					isNull(proposalsLog.rejectionReason),
				),
				isNotNull(proposalsLog.settlementTxHash),
				isNull(proposalsLog.penaltyTxHash),
				notExists(
					db
						.select({ id: debitOperations.id })
						.from(debitOperations)
						.where(
							and(
								eq(debitOperations.sourceKind, "revert"),
								eq(debitOperations.sourceId, sql`'proposal:' || ${proposalsLog.id}`),
							),
						),
				),
			),
		);

	// Read estimated exposure before pending liabilities so a concurrent handoff
	// can temporarily count the same bid twice but cannot drop its exposure.
	const [proposalRows, bufferBalance] = await Promise.all([
		live.unionAll(unpricedReverts),
		bufferAdmissionReserve(db, subSolver),
	]);

	const proposalData = proposalRows.map((r) => {
		const gasUsed = r.gasUsed != null ? BigInt(r.gasUsed) : null;
		let sellAmountNative: bigint | null = null;
		if (r.sellTokenRefPrice != null && r.sellTokenRefPrice !== "0") {
			sellAmountNative = nativeSellValue(BigInt(r.sellAmount), BigInt(r.sellTokenRefPrice));
		}
		return {
			id: r.id,
			gasUsed,
			estimatedGas: r.estimatedGas != null ? BigInt(r.estimatedGas) : null,
			sellAmountNative,
			auctionGasPrice: r.auctionGasPrice == null ? null : BigInt(r.auctionGasPrice),
			settlementPenaltyCap: r.settlementPenaltyCap == null ? null : BigInt(r.settlementPenaltyCap),
		};
	});

	return {
		proposals: proposalData,
		bufferBalance,
		penaltyBalance: await pendingPenaltyBalance(db, subSolver),
	};
}

export async function snapshotByStatuses(db: Db, statuses: Status[]): Promise<Proposal[]> {
	const rows = await db
		.select()
		.from(proposals)
		.where(inArray(proposals.status, statuses))
		.orderBy(proposals.id);

	return rows.map(tryRowToProposal).filter((p): p is Proposal => p !== null);
}

/**
 * Looks up a proposal by ID in both the proposals table and proposals_log.
 * Used by /notify to find proposals even after the live row has been deleted.
 */
export async function getIncludingLog(db: Db, id: number): Promise<Proposal | null> {
	if (!isStorableId(id)) return null;

	const [liveRow] = await db.select().from(proposals).where(eq(proposals.id, id));
	if (liveRow) return tryRowToProposal(liveRow);

	const [logRow] = await db.select().from(proposalsLog).where(eq(proposalsLog.id, id));
	return logRow ? tryRowToProposal(logRow) : null;
}

/**
 * Returns submitted proposals whose statusChangedAt is older than `windowMs`
 * milliseconds. Used by the outcome worker to detect lost proposals.
 */
export async function fetchStaleSubmitted(
	db: Db,
	windowMs: number,
): Promise<{ id: number; subSolver: Address; orderUid: string }[]> {
	const rows = await db
		.select({
			id: proposals.id,
			subSolver: proposals.subSolver,
			orderUid: proposals.orderUid,
		})
		.from(proposals)
		.where(
			and(
				eq(proposals.status, "submitted"),
				sql`${proposals.statusChangedAt} < now() - (${windowMs} || ' milliseconds')::interval`,
			),
		)
		.orderBy(proposals.id);

	return rows.map((r) => ({
		id: r.id,
		subSolver: r.subSolver as Address,
		orderUid: r.orderUid,
	}));
}

/**
 * Marks a submitted proposal as `lost` with the given rejection reason.
 * Does not authorize a penalty. Deletes the live row (the trigger fires first,
 * preserving the final state in proposals_log).
 *
 * Called by the outcome worker. If the row is already gone or not in
 * `submitted` state, returns a staleTransition or notFound indicator.
 */
export async function applyLostOutcome(
	db: Db,
	proposalId: number,
	reason: RejectionReason,
): Promise<
	| { kind: "ok"; auditEvent: AuditEvent }
	| { kind: "notFound"; id: number }
	| { kind: "staleTransition"; id: number }
> {
	return db.transaction(async (tx) => {
		const [locked] = await tx
			.select()
			.from(proposals)
			.where(eq(proposals.id, proposalId))
			.for("update");

		if (!locked) return { kind: "notFound", id: proposalId };
		if (locked.status !== "submitted") return { kind: "staleTransition", id: proposalId };

		// Update first so the trigger captures the terminal state in proposals_log.
		await tx
			.update(proposals)
			.set({
				status: "lost" as Status,
				rejectionReason: reason,
				statusChangedAt: sql`now()`,
			})
			.where(eq(proposals.id, proposalId));

		// Delete the live row — proposals_log already has the updated state.
		await tx.delete(proposals).where(eq(proposals.id, proposalId));

		const auditEvent: AuditEvent = {
			occurredAt: new Date(),
			kind: {
				type: "statusChanged",
				proposalId,
				subSolver: locked.subSolver as Address,
				orderUid: locked.orderUid,
				from: "submitted",
				to: "lost",
				rejectionReason: reason,
				settlementTxHash: null,
			},
		};
		return { kind: "ok", auditEvent };
	});
}

/**
 * Correct an unknown loss or driver cancellation when a late notification arrives.
 * Confirmed chain outcomes supersede cancellation; cancellation only replaces lost.
 * Preserve penalty hashes so signed/landed abandonment conflicts stay quarantined
 * by settlement-attempt reconciliation rather than authorizing a second charge.
 */
export async function applyLateLostCorrection(
	db: Db,
	proposalId: number,
	outcome: Extract<SettlementOutcome, { kind: "succeeded" | "reverted" | "cancelled" }>,
): Promise<{ auditEvent: AuditEvent | null } | StoreError> {
	return db.transaction(async (tx) => {
		const [row] = await tx
			.select()
			.from(proposalsLog)
			.where(eq(proposalsLog.id, proposalId))
			.for("update");
		// Recognize duplicates under the lock, including concurrent notifications
		// that both read the live submitted row before the first cancellation.
		if (
			outcome.kind === "cancelled" &&
			row?.status === "settleFailed" &&
			row.rejectionReason === "DriverCancelled"
		)
			return { auditEvent: null };
		const correctable =
			row &&
			(row.status === "lost" ||
				(outcome.kind !== "cancelled" &&
					row.status === "settleFailed" &&
					row.rejectionReason === "DriverCancelled"));
		if (!correctable)
			return {
				kind: "staleTransition" as const,
				id: proposalId,
				expected: "lost or driver-cancelled",
				actual: row?.status ?? null,
			};
		const toStatus: Status = outcome.kind === "succeeded" ? "settled" : "settleFailed";
		const rejectionReason =
			outcome.kind === "reverted"
				? "SettlementReverted"
				: outcome.kind === "cancelled"
					? "DriverCancelled"
					: null;
		const txHash = "txHash" in outcome ? (outcome.txHash.toLowerCase() as Hex) : null;
		await tx
			.update(proposalsLog)
			.set({
				status: toStatus,
				rejectionReason,
				...(txHash ? { settlementTxHash: txHash } : {}),
				statusChangedAt: sql`now()`,
			})
			.where(eq(proposalsLog.id, proposalId));
		return {
			auditEvent: {
				occurredAt: new Date(),
				kind: {
					type: "statusChanged",
					proposalId,
					subSolver: row.subSolver as Address,
					orderUid: row.orderUid,
					from: row.status as Status,
					to: toStatus,
					rejectionReason,
					settlementTxHash: txHash,
				},
			},
		};
	});
}

/**
 * Reads `settleFailed` proposals from proposals_log (the live row is deleted
 * immediately on settlement failure). Used by the penalty worker.
 */
export async function snapshotSettleFailedFromLog(db: Db): Promise<Proposal[]> {
	const rows = await db
		.select()
		.from(proposalsLog)
		.where(
			and(
				eq(proposalsLog.status, "settleFailed"),
				// Null reasons are legacy genuine reverts; never reclassify old losses.
				or(
					eq(proposalsLog.rejectionReason, "SettlementReverted"),
					sql`${proposalsLog.rejectionReason} IS NULL`,
				),
				sql`${proposalsLog.penaltyTxHash} IS NULL`,
				notExists(
					db
						.select({ id: settlementAttempts.id })
						.from(settlementAttemptMembers)
						.innerJoin(
							settlementAttempts,
							eq(settlementAttempts.id, settlementAttemptMembers.attemptId),
						)
						.where(
							and(
								eq(settlementAttemptMembers.proposalId, proposalsLog.id),
								eq(settlementAttempts.status, "needs_reconciliation"),
							),
						),
				),
			),
		)
		.orderBy(proposalsLog.id);

	return rows.map(tryRowToProposal).filter((p): p is Proposal => p !== null);
}

// --- Buffer Entries ---

export interface BufferEntry {
	id: number;
	subSolver: Address;
	proposalId: number;
	orderUid: string;
	buyToken: Address;
	delta: string;
	gap: string;
	nativeTokenAmount: string;
	cleared: boolean;
	clearTxHash: string | null;
	createdAt: Date;
}

/** Checks whether a buffer entry already exists for a proposal. */
export async function bufferEntryExistsForProposal(db: Db, proposalId: number): Promise<boolean> {
	const rows = await db
		.select({ id: bufferEntries.id })
		.from(bufferEntries)
		.where(eq(bufferEntries.proposalId, proposalId))
		.limit(1);
	return rows.length > 0;
}

export async function pendingDeliveryObservations(db: Db) {
	const rows = await db
		.select({ proposal: proposalsLog, delta: deliveryObservations.delta })
		.from(deliveryObservations)
		.innerJoin(proposalsLog, eq(proposalsLog.id, deliveryObservations.proposalId))
		.where(
			and(
				eq(deliveryObservations.completed, false),
				notExists(
					db.select().from(bufferEntries).where(eq(bufferEntries.proposalId, proposalsLog.id)),
				),
				sql`(${deliveryObservations.delta} IS NULL OR ${proposalsLog.buyTokenRefPrice}::numeric > 0)`,
			),
		);
	return rows.map(({ proposal, delta }) => ({ proposal: rowToProposal(proposal), delta }));
}

export async function recordDeliveryObservation(db: Db, proposal: Proposal, delta: bigint) {
	const gap = proposal.quoteBuyAmount - delta;
	const refPrice = BigInt(proposal.buyTokenRefPrice ?? 0);
	const completed = gap === 0n || refPrice > 0n;
	await db.transaction(async (tx) => {
		const [observation] = await tx
			.select()
			.from(deliveryObservations)
			.where(eq(deliveryObservations.proposalId, proposal.id))
			.for("update");
		if (!observation || observation.completed) return;
		if (observation.delta !== null && BigInt(observation.delta) !== delta)
			throw new Error("Delivery observation conflicts with retained evidence");
		if (gap !== 0n && completed) {
			await insertBufferEntry(tx, {
				subSolver: proposal.subSolver,
				proposalId: proposal.id,
				orderUid: proposal.orderUid,
				buyToken: proposal.buyToken,
				delta: delta.toString(),
				gap: gap.toString(),
				nativeTokenAmount: bufferDebit(gap, refPrice).toString(),
			});
		}
		await tx
			.update(deliveryObservations)
			.set({ delta: delta.toString(), completed })
			.where(eq(deliveryObservations.proposalId, proposal.id));
	});
}

/** A credit can offset new delivery shortfalls while a frozen debit is pending. */
export async function bufferAdmissionReserve(
	db: Pick<Db, "execute">,
	subSolver: Address,
): Promise<bigint> {
	const [row] = await db.execute<{ total: string }>(sql`
		SELECT (
			COALESCE(SUM(native_token_amount::numeric) FILTER (WHERE cleared), 0)
			+ GREATEST(COALESCE(SUM(native_token_amount::numeric) FILTER (WHERE NOT cleared), 0), 0)
		)::text AS total
		FROM buffer_entries
		WHERE sub_solver = ${subSolver.toLowerCase()} AND clear_tx_hash IS NULL
	`);
	return BigInt(row?.total ?? "0");
}

/** Inserts a buffer entry for a settled proposal. */
export async function insertBufferEntry(
	db: Pick<Db, "insert" | "select">,
	entry: {
		subSolver: Address;
		proposalId: number;
		orderUid: string;
		buyToken: Address;
		delta: string;
		gap: string;
		nativeTokenAmount: string;
	},
): Promise<number> {
	const result = await db
		.insert(bufferEntries)
		.values({
			subSolver: entry.subSolver.toLowerCase(),
			proposalId: entry.proposalId,
			orderUid: entry.orderUid.toLowerCase(),
			buyToken: entry.buyToken.toLowerCase(),
			delta: entry.delta,
			gap: entry.gap,
			nativeTokenAmount: entry.nativeTokenAmount,
		})
		.onConflictDoNothing({ target: bufferEntries.proposalId })
		.returning({ id: bufferEntries.id });
	if (result[0]) return result[0].id;
	const [existing] = await db
		.select({ id: bufferEntries.id })
		.from(bufferEntries)
		.where(eq(bufferEntries.proposalId, entry.proposalId));
	if (!existing) throw new Error("Buffer entry disappeared after insertion");
	return existing.id;
}

/** Returns all subsolver addresses that have uncleared buffer entries. */
export async function unclearedBufferSubSolvers(db: Db): Promise<Address[]> {
	const rows = await db
		.selectDistinct({ subSolver: bufferEntries.subSolver })
		.from(bufferEntries)
		.where(eq(bufferEntries.cleared, false));
	return rows.map((r) => r.subSolver as Address);
}

/** Returns the outstanding (uncleared) buffer balance for a subsolver in native token (as bigint). */
export async function outstandingBufferBalance(db: Db, subSolver: Address): Promise<bigint> {
	const rows = await db
		.select({
			total: sql<string>`COALESCE(SUM(CAST(${bufferEntries.nativeTokenAmount} AS numeric)), 0)`,
		})
		.from(bufferEntries)
		.where(
			and(eq(bufferEntries.subSolver, subSolver.toLowerCase()), eq(bufferEntries.cleared, false)),
		);
	return BigInt(rows[0]?.total ?? "0");
}

/** Returns all uncleared buffer entries for a subsolver. */
export async function unclearedBufferEntries(db: Db, subSolver: Address): Promise<BufferEntry[]> {
	const rows = await db
		.select()
		.from(bufferEntries)
		.where(
			and(eq(bufferEntries.subSolver, subSolver.toLowerCase()), eq(bufferEntries.cleared, false)),
		)
		.orderBy(bufferEntries.createdAt);
	return rows.map((r) => ({
		id: r.id,
		subSolver: r.subSolver as Address,
		proposalId: r.proposalId,
		orderUid: r.orderUid,
		buyToken: r.buyToken as Address,
		delta: r.delta,
		gap: r.gap,
		nativeTokenAmount: r.nativeTokenAmount,
		cleared: r.cleared,
		clearTxHash: r.clearTxHash,
		createdAt: r.createdAt,
	}));
}

/**
 * Marks all uncleared entries as in-flight (cleared=true, clear_tx_hash=NULL).
 * In-flight entries are excluded from balance computation, preventing double-debit
 * if the on-chain debit succeeds but the subsequent DB update fails.
 */
export async function markBufferEntriesInFlight(
	db: Db,
	subSolver: Address,
	entryIds?: number[],
): Promise<number> {
	if (entryIds?.length === 0) return 0;
	const result = await db
		.update(bufferEntries)
		.set({ cleared: true, clearTxHash: null })
		.where(
			and(
				eq(bufferEntries.subSolver, subSolver.toLowerCase()),
				eq(bufferEntries.cleared, false),
				...(entryIds ? [inArray(bufferEntries.id, entryIds)] : []),
			),
		)
		.returning({ id: bufferEntries.id });
	return result.length;
}

/** Finalizes in-flight entries with the actual debit tx hash. */
export async function finalizeBufferEntries(
	db: Pick<Db, "update">,
	subSolver: Address,
	entryIds: number[],
	clearTxHash: Hex,
): Promise<number> {
	if (entryIds.length === 0) return 0;
	const result = await db
		.update(bufferEntries)
		.set({ clearTxHash: clearTxHash.toLowerCase() })
		.where(
			and(
				eq(bufferEntries.subSolver, subSolver.toLowerCase()),
				eq(bufferEntries.cleared, true),
				inArray(bufferEntries.id, entryIds),
				sql`clear_tx_hash IS NULL`,
			),
		)
		.returning({ id: bufferEntries.id });
	return result.length;
}

/** Reverts in-flight entries back to uncleared (debit failed or was not attempted). */
export async function revertInFlightBufferEntries(db: Db, subSolver: Address): Promise<number> {
	const result = await db
		.update(bufferEntries)
		.set({ cleared: false })
		.where(
			and(
				eq(bufferEntries.subSolver, subSolver.toLowerCase()),
				eq(bufferEntries.cleared, true),
				sql`clear_tx_hash IS NULL`,
			),
		)
		.returning({ id: bufferEntries.id });
	return result.length;
}

/** Marks all uncleared entries for a subsolver as cleared with the given tx hash. */
export async function clearBufferEntries(
	db: Db,
	subSolver: Address,
	clearTxHash: Hex,
): Promise<number> {
	const result = await db
		.update(bufferEntries)
		.set({ cleared: true, clearTxHash: clearTxHash.toLowerCase() })
		.where(
			and(eq(bufferEntries.subSolver, subSolver.toLowerCase()), eq(bufferEntries.cleared, false)),
		)
		.returning({ id: bufferEntries.id });
	return result.length;
}

/** Explicit, evidence-backed liabilities; proposal loss is not eligibility. */
export const pendingPenalties = eligibleNonSettlementPenalties;

/** Allocate once per operation, including after crashes before signing. */
export async function reserveOperatorNonce(
	db: Db,
	operationId: number,
	owner: string,
	key: string,
	pendingNonce: number,
): Promise<number> {
	return db.transaction(async (tx) => {
		await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`operator:${key}`}, 0))`);
		const [operation] = await tx
			.select()
			.from(debitOperations)
			.where(eq(debitOperations.id, operationId))
			.for("update");
		if (
			!operation ||
			operation.leaseOwner !== owner ||
			!operation.leaseExpiresAt ||
			operation.leaseExpiresAt.getTime() <= Date.now()
		)
			throw new Error("Debit operation lease expired before nonce allocation");
		if (operation.operatorNonce !== null) {
			if (operation.operatorKey !== key)
				throw new Error("Operator identity changed for reserved nonce");
			return operation.operatorNonce;
		}
		const [counter] = await tx.select().from(operatorNonces).where(eq(operatorNonces.id, key));
		let nonce = Math.max(pendingNonce, counter?.nextNonce ?? 0);
		// Preserve nonce space of transactions signed by the previous binary, including
		// bytes persisted before broadcast. Every database controls one chain/operator.
		if (!counter) {
			const legacy = await tx
				.select({ raw: debitOperations.rawTransaction })
				.from(debitOperations)
				.where(sql`${debitOperations.rawTransaction} IS NOT NULL`);
			for (const row of legacy) {
				const parsed = parseTransaction(row.raw as Hex);
				if (parsed.nonce !== undefined) nonce = Math.max(nonce, parsed.nonce + 1);
			}
		}
		if (!Number.isSafeInteger(nonce + 1))
			throw new Error("Operator nonce is outside the safe integer range");
		await tx
			.insert(operatorNonces)
			.values({ id: key, nextNonce: nonce + 1 })
			.onConflictDoUpdate({ target: operatorNonces.id, set: { nextNonce: nonce + 1 } });
		await tx
			.update(debitOperations)
			.set({ operatorKey: key, operatorNonce: nonce })
			.where(eq(debitOperations.id, operationId));
		return nonce;
	});
}

/** Membership, amount and reservation commit together; inserts after the read stay unbatched. */
export async function reserveBufferBatch(
	db: Db,
	subSolver: Address,
	threshold: bigint,
): Promise<DebitOperation | null> {
	return db.transaction(async (tx) => {
		const address = subSolver.toLowerCase();
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtextextended(${`buffer:${address}`}, 0))`,
		);
		const entries = await tx
			.select()
			.from(bufferEntries)
			.where(and(eq(bufferEntries.subSolver, address), eq(bufferEntries.cleared, false)))
			.orderBy(bufferEntries.id)
			.for("update");
		const amount = entries.reduce((sum, entry) => sum + BigInt(entry.nativeTokenAmount), 0n);
		if (!entries.length || amount <= threshold) return null;
		const ids = entries.map((entry) => entry.id);
		const sourceId = `subsolver:${address}:entries:${ids.join(",")}`;
		const reason = keccak256(`0x${address.slice(2)}${"00".repeat(12)}` as Hex);
		const [operation] = await tx
			.insert(debitOperations)
			.values({
				sourceKind: "buffer",
				sourceId,
				subSolver: address,
				amount: amount.toString(),
				reason,
			})
			.returning();
		if (!operation) throw new Error("Buffer operation insert failed");
		await tx
			.update(bufferEntries)
			.set({ cleared: true, clearTxHash: null })
			.where(inArray(bufferEntries.id, ids));
		return rowToDebitOperation(operation);
	});
}

/** Lifetime totals from retained delivery evidence, including cleared batches. */
export async function slippageTotals(db: Db, subSolver: Address) {
	const [totals] = await db
		.select({
			positive: sql<string>`COALESCE(SUM(GREATEST(-CAST(${bufferEntries.nativeTokenAmount} AS numeric), 0)), 0)`,
			negative: sql<string>`COALESCE(SUM(GREATEST(CAST(${bufferEntries.nativeTokenAmount} AS numeric), 0)), 0)`,
		})
		.from(bufferEntries)
		.where(eq(bufferEntries.subSolver, subSolver.toLowerCase()));
	const positiveAmount = BigInt(totals?.positive ?? "0");
	const negativeAmount = BigInt(totals?.negative ?? "0");
	return {
		positiveAmount: positiveAmount.toString(),
		negativeAmount: negativeAmount.toString(),
		netAmount: (positiveAmount - negativeAmount).toString(),
	};
}

/** One shared row invalidates every replica's cached balance after collection. */
export async function collateralEpoch(db: Db, subSolver: Address): Promise<string> {
	const [row] = await db
		.select()
		.from(collateralState)
		.where(eq(collateralState.subSolver, subSolver.toLowerCase()));
	return String(row?.revision ?? 0);
}

export async function latestCollections(db: Db): Promise<Map<string, Date>> {
	const rows = await db.select().from(collateralState);
	return new Map(rows.map((row) => [row.subSolver, row.updatedAt]));
}
