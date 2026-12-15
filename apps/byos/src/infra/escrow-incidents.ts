import { and, eq, ne, notExists, sql } from "drizzle-orm";
import type { Logger } from "pino";
import type { Hex } from "viem";
import type { Db } from "../db/index.js";
import { debitOperations, escrowIncidents } from "../db/schema.js";
import type { DebitEscrow } from "../domain/penalty.js";
import * as store from "./storage.js";

export interface EscrowIncidentConfig {
	db: Db;
	operator: DebitEscrow;
	workerId: string;
	logger: Logger;
	notifyIncident?: (text: string, id: string) => Promise<void>;
}

/** A mined revert is terminal for these bytes. Receipt detail recovery is independent. */
export async function recordRevertedDebit(
	config: EscrowIncidentConfig,
	operationId: number,
	owner: string,
	hash: Hex,
) {
	await config.db.transaction(async (tx) => {
		const [operation] = await tx
			.update(debitOperations)
			.set({
				status: "needs_reconciliation",
				leaseOwner: null,
				leaseExpiresAt: null,
				nextRetryAt: null,
				lastError: "Confirmed debit reverted; manual reconciliation required",
			})
			.where(and(eq(debitOperations.id, operationId), eq(debitOperations.leaseOwner, owner)))
			.returning();
		if (!operation) return;
		await tx
			.insert(escrowIncidents)
			.values({
				operationId,
				subSolver: operation.subSolver,
				kind: "debit_reverted",
				status: "needs_reconciliation",
				details: { transactionHash: hash, evidencePending: true },
			})
			.onConflictDoNothing();
	});
	await runEscrowIncidents(config);
}

async function recoverPause(config: EscrowIncidentConfig) {
	const { db, operator, workerId } = config;
	const paused = operator.paused?.bind(operator);
	const signPause = operator.signPause?.bind(operator);
	const transactionOutcome = operator.transactionOutcome?.bind(operator);
	if (!paused || !signPause || !transactionOutcome) return;
	// One global control operation for all concurrent shortfalls. Its signed bytes
	// commit on independent connections, so losing this lock cannot erase them.
	await db.transaction(async (control) => {
		const lock = await control.execute<{ acquired: boolean }>(
			sql`SELECT pg_try_advisory_xact_lock(7346221) AS acquired`,
		);
		if (!lock[0]?.acquired) return;
		const pending = await db
			.select()
			.from(escrowIncidents)
			.where(
				and(
					eq(escrowIncidents.kind, "collection_shortfall"),
					eq(escrowIncidents.status, "pause_required"),
				),
			)
			.orderBy(escrowIncidents.id);
		const first = pending[0];
		if (!first) return;
		const existing = await db
			.select()
			.from(debitOperations)
			.where(
				and(
					eq(debitOperations.sourceKind, "escrow-pause"),
					ne(debitOperations.status, "completed"),
				),
			)
			.orderBy(debitOperations.id);
		let action = existing[0] ? store.rowToDebitOperation(existing[0]) : undefined;
		// Do not abandon a reserved nonce or signed bytes just because another action
		// paused first. Such operations still need receipt/nonce reconciliation.
		if (!action && (await paused())) {
			for (const incident of pending)
				await db
					.update(escrowIncidents)
					.set({ status: "pause_confirmed", updatedAt: sql`now()` })
					.where(eq(escrowIncidents.id, incident.id));
			return;
		}
		action ??= await store.createDebitOperation(db, {
			sourceKind: "escrow-pause",
			sourceId: `incident:${first.id}`,
			subSolver: first.subSolver as `0x${string}`,
			amount: 0n,
			reason: `0x${"00".repeat(32)}`,
		});
		for (const incident of pending)
			await db
				.update(escrowIncidents)
				.set({ pauseOperationId: action.id })
				.where(eq(escrowIncidents.id, incident.id));
		const mark = async (status: string) => {
			for (const incident of pending)
				await db
					.update(escrowIncidents)
					.set({ status, updatedAt: sql`now()` })
					.where(eq(escrowIncidents.id, incident.id));
		};
		if (action.status === "needs_reconciliation") {
			await mark("pause_needs_reconciliation");
			return;
		}
		const claimed = await store.claimDebitOperation(db, action.id, workerId, 60);
		if (!claimed) return;
		try {
			let raw = claimed.rawTransaction;
			let hash = claimed.transactionHash;
			if (!raw || !hash) {
				const context = await operator.nonceContext?.();
				const nonce = context
					? await store.reserveOperatorNonce(
							db,
							action.id,
							workerId,
							context.key,
							context.pendingNonce,
						)
					: undefined;
				await control.execute(sql`SELECT 1`);
				const signed = await signPause(nonce);
				if (
					!(await store.persistSignedDebit(
						db,
						action.id,
						workerId,
						signed.rawTransaction,
						signed.hash,
					))
				)
					return;
				raw = signed.rawTransaction;
				hash = signed.hash;
			}
			let outcome = await transactionOutcome(hash);
			if (outcome === null) {
				const returned = await operator.broadcastSignedDebit(raw);
				if (returned.toLowerCase() !== hash.toLowerCase())
					throw new Error("Unexpected pause broadcast hash");
				outcome = await transactionOutcome(hash);
			}
			if (outcome === "succeeded") {
				if (!(await store.completeDebitOperation(db, action.id, workerId)))
					throw new Error("Pause lease changed before completion");
				await mark("pause_confirmed");
			} else if (outcome === "reverted") {
				await db
					.update(debitOperations)
					.set({
						status: "needs_reconciliation",
						leaseOwner: null,
						leaseExpiresAt: null,
						lastError: "Pause transaction reverted; manual reconciliation required",
					})
					.where(and(eq(debitOperations.id, action.id), eq(debitOperations.leaseOwner, workerId)));
				await mark("pause_needs_reconciliation");
			} else throw new Error("Pause outcome is not yet known");
		} catch (error) {
			await store.recordDebitFailure(
				db,
				action.id,
				workerId,
				error instanceof Error ? error.message : String(error),
			);
			if ((await store.debitOperationStatus(db, action.id)) === "needs_reconciliation")
				await mark("pause_needs_reconciliation");
			config.logger.error({ err: error, operationId: action.id }, "escrow pause requires recovery");
		}
	});
}

/** Pause recovery runs even when notification delivery is unavailable. */
export async function runEscrowIncidents(config: EscrowIncidentConfig) {
	const stalled = await config.db
		.select()
		.from(debitOperations)
		.where(
			and(
				eq(debitOperations.status, "needs_reconciliation"),
				ne(debitOperations.sourceKind, "escrow-pause"),
				notExists(
					config.db
						.select({ id: escrowIncidents.id })
						.from(escrowIncidents)
						.where(eq(escrowIncidents.operationId, debitOperations.id)),
				),
				sql`NOT EXISTS (SELECT 1 FROM penalty_entries p WHERE p.source_operation_id = ${debitOperations.id} AND p.collection_operation_id <> ${debitOperations.id})`,
			),
		);
	for (const operation of stalled)
		await config.db
			.insert(escrowIncidents)
			.values({
				operationId: operation.id,
				kind: "debit_reconciliation",
				subSolver: operation.subSolver,
				status: "needs_reconciliation",
				details: {
					transactionHash: operation.transactionHash,
					requestedAmount: operation.amount,
					lastError: operation.lastError,
				},
			})
			.onConflictDoNothing();

	try {
		await recoverPause(config);
	} catch (error) {
		config.logger.error({ err: error }, "escrow pause response deferred");
	}
	const incidents = await config.db.select().from(escrowIncidents).orderBy(escrowIncidents.id);
	for (const incident of incidents) {
		let details = incident.details as Record<string, unknown>;
		if (
			incident.kind === "debit_reverted" &&
			details.evidencePending &&
			config.operator.transactionEvidence
		) {
			try {
				details = {
					...(await config.operator.transactionEvidence(details.transactionHash as Hex)),
					evidencePending: false,
				};
				await config.db
					.update(escrowIncidents)
					.set({ details })
					.where(eq(escrowIncidents.id, incident.id));
			} catch (error) {
				config.logger.warn(
					{ err: error, incidentId: incident.id },
					"debit failure evidence recovery deferred",
				);
			}
		}
		const key = `${incident.status}-${details.evidencePending ? "pending" : "ready"}`;
		if (incident.notificationKey === key || !config.notifyIncident) continue;
		const text = [
			incident.kind === "collection_shortfall"
				? "Escrow collection shortfall: global pause requested"
				: incident.kind === "debit_reverted"
					? "Escrow debit reverted: manual reconciliation required"
					: "Escrow debit needs manual reconciliation",
			`Sub-solver: ${incident.subSolver}`,
			"Amounts are native-token wei.",
			`Incident: ${incident.id}`,
			`Response: ${incident.status}`,
			...(incident.pauseOperationId ? [`Pause operation: ${incident.pauseOperationId}`] : []),
			...Object.entries(details).map(([name, value]) => `${name}: ${String(value)}`),
			"Unpause is manual. BYOS bidding continues under normal collateral checks.",
		].join("\n");
		try {
			await config.notifyIncident(text, `escrow-incident-${incident.id}-${key}`);
			await config.db
				.update(escrowIncidents)
				.set({ notificationKey: key })
				.where(eq(escrowIncidents.id, incident.id));
		} catch (error) {
			config.logger.error(
				{ err: error, incidentId: incident.id },
				"escrow incident notification deferred",
			);
		}
	}
}
