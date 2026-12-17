import { and, eq, inArray, sql } from "drizzle-orm";
import { type Address, type Hex, keccak256, stringToHex } from "viem";
import type { Db } from "../db/index.js";
import {
	debitOperations,
	penaltyEntries,
	proposals,
	proposalsLog,
	settlementAttempts,
} from "../db/schema.js";
import type { AuditEvent } from "../domain/audit.js";
import { RETRY_RECONCILIATION_REASON } from "./settlement-attempts.js";
import type { DebitOperation, DebitOperationInput } from "./storage.js";
import * as store from "./storage.js";

export interface PenaltyCollection {
	operationId: number;
	owner: string;
	hash: Hex;
	requestedAmount: bigint;
	collectedAmount: bigint;
	shortfall: bigint;
}

/** False means an older signed operation must use its original recovery path. */
export async function accumulatePenalty(
	db: Db,
	input: DebitOperationInput,
	proposalId: number,
	attemptId?: number,
): Promise<boolean> {
	const operation = await store.createDebitOperation(db, input);
	const [existing] = await db
		.select()
		.from(penaltyEntries)
		.where(eq(penaltyEntries.sourceOperationId, operation.id));
	if (existing) return true;
	if (
		operation.rawTransaction ||
		operation.operatorNonce !== null ||
		operation.status === "completed"
	)
		return false;
	await db
		.insert(penaltyEntries)
		.values({ sourceOperationId: operation.id, proposalId, attemptId })
		.onConflictDoNothing();
	return true;
}

/** Immutable source amounts, not delivery credits, define the penalty reserve. */
export async function pendingPenaltyBalance(
	db: Pick<Db, "execute">,
	subSolver: Address,
): Promise<bigint> {
	const address = subSolver.toLowerCase();
	// One statement snapshot prevents a source-to-ledger handoff from temporarily
	// disappearing between separate queries during concurrent admission.
	const rows = await db.execute<{ total: string }>(sql`
  SELECT COALESCE(SUM(amount::numeric), 0)::text AS total FROM (
   SELECT d.amount FROM penalty_entries p JOIN debit_operations d ON d.id = p.source_operation_id
    WHERE d.sub_solver = ${address} AND NOT p.closed AND d.status <> 'cancelled'
   UNION ALL
   SELECT d.amount FROM debit_operations d WHERE d.sub_solver = ${address}
    AND d.source_kind IN ('revert', 'non-settlement') AND d.status NOT IN ('cancelled', 'completed')
    AND NOT EXISTS (SELECT 1 FROM penalty_entries p WHERE p.source_operation_id = d.id)
   UNION ALL
   SELECT a.amount FROM settlement_attempts a WHERE a.sub_solver = ${address} AND a.status = 'eligible'
    AND NOT EXISTS (SELECT 1 FROM penalty_entries p WHERE p.attempt_id = a.id)
    AND NOT EXISTS (SELECT 1 FROM debit_operations d WHERE d.source_kind = 'non-settlement' AND d.source_id = 'attempt:' || a.id)
  ) liabilities`);
	return BigInt(rows[0]?.total ?? "0");
}

async function reservePenaltyBatch(
	db: Db,
	subSolver: Address,
	minCollateral: bigint,
	availableBalance: bigint | undefined,
) {
	return db.transaction(async (tx) => {
		await tx.execute(
			sql`SELECT pg_advisory_xact_lock(hashtextextended(${`penalty:${subSolver.toLowerCase()}`}, 0))`,
		);
		const members = await tx
			.select({ entry: penaltyEntries, source: debitOperations })
			.from(penaltyEntries)
			.innerJoin(debitOperations, eq(debitOperations.id, penaltyEntries.sourceOperationId))
			.where(
				and(
					eq(debitOperations.subSolver, subSolver.toLowerCase()),
					eq(penaltyEntries.closed, false),
					sql`${penaltyEntries.collectionOperationId} IS NULL`,
					eq(debitOperations.status, "pending"),
				),
			)
			.orderBy(penaltyEntries.id)
			.for("update");
		const amount = members.reduce((sum, member) => sum + BigInt(member.source.amount), 0n);
		if (
			amount <= 0n ||
			(amount < minCollateral / 5n &&
				(availableBalance === undefined ||
					availableBalance -
						(await store.bufferAdmissionReserve(tx, subSolver)) -
						(await pendingPenaltyBalance(tx, subSolver)) >=
						minCollateral))
		)
			return;
		let operation = members[0]?.source;
		if (!operation) return;
		if (members.length > 1) {
			const sourceId = `entries:${members.map((member) => member.entry.id).join(",")}`;
			const [batch] = await tx
				.insert(debitOperations)
				.values({
					sourceKind: "penalty-batch",
					sourceId,
					subSolver: subSolver.toLowerCase(),
					amount: amount.toString(),
					reason: keccak256(stringToHex(sourceId)),
				})
				.returning();
			if (!batch) throw new Error("Penalty batch creation failed");
			operation = batch;
		}
		await tx
			.update(penaltyEntries)
			.set({ collectionOperationId: operation.id })
			.where(
				inArray(
					penaltyEntries.id,
					members.map((member) => member.entry.id),
				),
			);
	});
}

/** Attempt locks serialize late outcome corrections with signing and broadcast. */
async function collectPenaltyBatch(
	db: Db,
	operationId: number,
	collect: (operation: DebitOperation) => Promise<PenaltyCollection | null>,
) {
	await db.transaction(async (tx) => {
		const members = await tx
			.select({ entry: penaltyEntries, source: debitOperations })
			.from(penaltyEntries)
			.innerJoin(debitOperations, eq(debitOperations.id, penaltyEntries.sourceOperationId))
			.where(
				and(
					eq(penaltyEntries.collectionOperationId, operationId),
					eq(penaltyEntries.closed, false),
				),
			)
			.orderBy(penaltyEntries.id);
		if (!members.length) return;
		const attemptIds = members
			.flatMap((member) => (member.entry.attemptId === null ? [] : [member.entry.attemptId]))
			.sort((a, b) => a - b);
		const attempts = attemptIds.length
			? await tx
					.select()
					.from(settlementAttempts)
					.where(inArray(settlementAttempts.id, attemptIds))
					.orderBy(settlementAttempts.id)
					.for("update")
			: [];
		const ids = members.map((member) => member.entry.proposalId).sort((a, b) => a - b);
		await tx
			.select({ id: proposals.id })
			.from(proposals)
			.where(inArray(proposals.id, ids))
			.orderBy(proposals.id)
			.for("update");
		const logs = await tx
			.select()
			.from(proposalsLog)
			.where(inArray(proposalsLog.id, ids))
			.orderBy(proposalsLog.id)
			.for("update");
		const [operation] = await tx
			.select()
			.from(debitOperations)
			.where(eq(debitOperations.id, operationId));
		if (
			!operation ||
			operation.status === "completed" ||
			operation.status === "needs_reconciliation" ||
			operation.status === "cancelled"
		)
			return;
		const invalid = members.filter(({ entry, source }) =>
			entry.attemptId !== null
				? attempts.find((attempt) => attempt.id === entry.attemptId)?.status !== "eligible"
				: !logs.some(
						(log) =>
							log.id === entry.proposalId &&
							log.status === "settleFailed" &&
							(log.rejectionReason === null || log.rejectionReason === "SettlementReverted") &&
							log.settlementTxHash === source.reason,
					),
		);
		if (invalid.length) {
			if (operation.rawTransaction || operation.operatorNonce !== null) {
				await tx
					.update(debitOperations)
					.set({
						status: "needs_reconciliation",
						lastError: "Penalty source changed after signing",
					})
					.where(eq(debitOperations.id, operationId));
			} else {
				await tx
					.update(debitOperations)
					.set({ status: "cancelled" })
					.where(eq(debitOperations.id, operationId));
				await tx
					.update(penaltyEntries)
					.set({ collectionOperationId: null })
					.where(eq(penaltyEntries.collectionOperationId, operationId));
				await tx
					.update(penaltyEntries)
					.set({ closed: true })
					.where(
						inArray(
							penaltyEntries.id,
							invalid.map((member) => member.entry.id),
						),
					);
			}
			return;
		}
		const landed = await collect(store.rowToDebitOperation(operation));
		if (!landed) {
			const [current] = await tx
				.select()
				.from(debitOperations)
				.where(eq(debitOperations.id, operationId));
			if (current?.status === "needs_reconciliation" && attemptIds.length)
				await tx
					.update(settlementAttempts)
					.set({
						status: "needs_reconciliation",
						reconciliationReason: RETRY_RECONCILIATION_REASON,
					})
					.where(inArray(settlementAttempts.id, attemptIds));
			return;
		}
		let remaining = landed.collectedAmount;
		for (const { entry, source } of members) {
			const requestedAmount = BigInt(source.amount);
			const amount = remaining < requestedAmount ? remaining : requestedAmount;
			remaining -= amount;
			const log = logs.find((row) => row.id === entry.proposalId);
			if (!log) throw new Error("Penalty attribution disappeared");
			await tx
				.update(proposals)
				.set({ penaltyTxHash: landed.hash })
				.where(eq(proposals.id, entry.proposalId));
			await tx
				.update(proposalsLog)
				.set({ penaltyTxHash: landed.hash })
				.where(eq(proposalsLog.id, entry.proposalId));
			if (entry.attemptId !== null)
				await tx
					.update(settlementAttempts)
					.set({ status: "debited", penaltyTxHash: landed.hash })
					.where(eq(settlementAttempts.id, entry.attemptId));
			if (source.id !== operationId)
				await tx
					.update(debitOperations)
					.set({
						status: "completed",
						transactionHash: landed.hash,
						collectedAmount: amount.toString(),
						shortfall: (requestedAmount - amount).toString(),
					})
					.where(eq(debitOperations.id, source.id));
			const common = {
				proposalId: log.id,
				subSolver: log.subSolver as Address,
				orderUid: log.orderUid,
				amount,
				requestedAmount,
				shortfall: requestedAmount - amount,
				penaltyTxHash: landed.hash,
			};
			const event: AuditEvent = {
				idempotencyKey: `penalty-entry-${entry.id}`,
				occurredAt: new Date(),
				kind:
					entry.attemptId === null
						? { type: "penalized", ...common, settlementTxHash: log.settlementTxHash as Hex }
						: { type: "nonSettlementDebited", ...common },
			};
			await tx
				.update(penaltyEntries)
				.set({
					closed: true,
					auditEvent: JSON.parse(
						JSON.stringify(event, (_key, value) =>
							typeof value === "bigint" ? value.toString() : value,
						),
					),
				})
				.where(eq(penaltyEntries.id, entry.id));
		}
		const completed = await tx
			.update(debitOperations)
			.set({ status: "completed", leaseOwner: null, leaseExpiresAt: null, nextRetryAt: null })
			.where(and(eq(debitOperations.id, operationId), eq(debitOperations.leaseOwner, landed.owner)))
			.returning();
		if (!completed.length) throw new Error("Penalty operation lease changed before finalization");
	});
}

export async function runPenaltyCollections(config: {
	db: Db;
	minCollateral: bigint;
	effectiveBalance?: (address: Address) => Promise<bigint>;
	collect: (operation: DebitOperation) => Promise<PenaltyCollection | null>;
	audit: (event: AuditEvent) => void | Promise<void>;
	onError?: (error: unknown) => void;
}) {
	const { db } = config;
	const subSolvers = await db
		.selectDistinct({ address: debitOperations.subSolver })
		.from(penaltyEntries)
		.innerJoin(debitOperations, eq(debitOperations.id, penaltyEntries.sourceOperationId))
		.where(eq(penaltyEntries.closed, false));
	for (const { address } of subSolvers) {
		const effective = await config.effectiveBalance?.(address as Address);
		await reservePenaltyBatch(db, address as Address, config.minCollateral, effective);
	}
	const batches = await db
		.selectDistinct({ id: penaltyEntries.collectionOperationId })
		.from(penaltyEntries)
		.where(
			and(
				eq(penaltyEntries.closed, false),
				sql`${penaltyEntries.collectionOperationId} IS NOT NULL`,
			),
		);
	for (const batch of batches)
		if (batch.id !== null) {
			try {
				await collectPenaltyBatch(db, batch.id, config.collect);
			} catch (error) {
				if (!config.onError) throw error;
				config.onError(error);
			}
		}
	const outbox = await db
		.select()
		.from(penaltyEntries)
		.where(
			and(
				eq(penaltyEntries.closed, true),
				eq(penaltyEntries.auditEnqueued, false),
				sql`${penaltyEntries.auditEvent} IS NOT NULL`,
			),
		);
	for (const row of outbox) {
		try {
			const event = row.auditEvent as AuditEvent;
			const kind = event.kind;
			if (kind.type !== "penalized" && kind.type !== "nonSettlementDebited")
				throw new Error("Invalid penalty audit outbox");
			await config.audit({
				...event,
				occurredAt: new Date(event.occurredAt),
				kind: {
					...kind,
					amount: BigInt(kind.amount),
					requestedAmount: BigInt(kind.requestedAmount ?? 0),
					shortfall: BigInt(kind.shortfall ?? 0),
				},
			});
			await db
				.update(penaltyEntries)
				.set({ auditEnqueued: true })
				.where(eq(penaltyEntries.id, row.id));
		} catch (error) {
			if (!config.onError) throw error;
			config.onError(new Error(`Penalty audit event ${row.id} remains pending`, { cause: error }));
		}
	}
}

export async function hasAccumulatedPenalty(
	db: Db,
	sourceKind: string,
	sourceId: string,
): Promise<boolean> {
	const rows = await db
		.select({ id: penaltyEntries.id })
		.from(penaltyEntries)
		.innerJoin(debitOperations, eq(debitOperations.id, penaltyEntries.sourceOperationId))
		.where(and(eq(debitOperations.sourceKind, sourceKind), eq(debitOperations.sourceId, sourceId)))
		.limit(1);
	return rows.length > 0;
}
