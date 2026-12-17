import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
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

const PAUSE_RETRY_DELAY_SECONDS = 12;
const PAUSE_REVERTED = "Pause transaction reverted; manual reconciliation required";

const pauseRequired = and(
	eq(escrowIncidents.kind, "collection_shortfall"),
	eq(escrowIncidents.status, "pause_required"),
);

function markPauseIncidents(db: Pick<Db, "update">, pauseId: number, status: string) {
	return db
		.update(escrowIncidents)
		.set({ status, updatedAt: sql`now()` })
		.where(and(pauseRequired, eq(escrowIncidents.pauseOperationId, pauseId)));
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
		// A legacy worker could complete a pause and crash before updating its incidents.
		// Recheck current Escrow state before confirming any such stranded incidents.
		await db
			.update(escrowIncidents)
			.set({ pauseOperationId: null })
			.where(
				and(
					pauseRequired,
					sql`EXISTS (
						SELECT 1 FROM ${debitOperations}
						WHERE ${debitOperations.id} = ${escrowIncidents.pauseOperationId}
						AND ${debitOperations.status} = 'completed'
					)`,
				),
			);

		await db
			.update(escrowIncidents)
			.set({ status: "pause_needs_reconciliation", updatedAt: sql`now()` })
			.where(
				and(
					pauseRequired,
					sql`EXISTS (
						SELECT 1 FROM ${debitOperations}
						WHERE ${debitOperations.id} = ${escrowIncidents.pauseOperationId}
						AND ${debitOperations.status} = 'needs_reconciliation'
						AND ${debitOperations.lastError} = ${PAUSE_REVERTED}
					)`,
				),
			);

		const [existing] = await db
			.select()
			.from(debitOperations)
			.where(
				and(
					eq(debitOperations.sourceKind, "escrow-pause"),
					inArray(debitOperations.status, ["pending", "broadcasting", "needs_reconciliation"]),
					sql`${debitOperations.lastError} IS DISTINCT FROM ${PAUSE_REVERTED}`,
				),
			)
			.orderBy(debitOperations.id)
			.limit(1);
		if (existing?.status === "needs_reconciliation") {
			await markPauseIncidents(db, existing.id, "pause_needs_reconciliation");
			return;
		}

		let pauseId = existing?.id;
		if (pauseId === undefined) {
			const pending = await db
				.select({ id: escrowIncidents.id, subSolver: escrowIncidents.subSolver })
				.from(escrowIncidents)
				.where(and(pauseRequired, isNull(escrowIncidents.pauseOperationId)))
				.orderBy(escrowIncidents.id);
			const first = pending[0];
			if (!first) return;
			const members = inArray(
				escrowIncidents.id,
				pending.map((incident) => incident.id),
			);
			if (await paused()) {
				await db
					.update(escrowIncidents)
					.set({ status: "pause_confirmed", updatedAt: sql`now()` })
					.where(members);
				return;
			}
			pauseId = await db.transaction(async (tx) => {
				const action = await store.createDebitOperation(tx, {
					sourceKind: "escrow-pause",
					sourceId: `pause:incident:${first.id}`,
					subSolver: first.subSolver as `0x${string}`,
					amount: 0n,
					reason: `0x${"00".repeat(32)}`,
				});
				await tx.update(escrowIncidents).set({ pauseOperationId: action.id }).where(members);
				return action.id;
			});
		}

		const claimed = await store.claimDebitOperation(db, pauseId, workerId, 60);
		if (!claimed) return;
		try {
			let raw = claimed.rawTransaction;
			let hash = claimed.transactionHash;
			if (!raw || !hash) {
				const context = await operator.nonceContext?.();
				const nonce = context
					? await store.reserveOperatorNonce(
							db,
							pauseId,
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
						pauseId,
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
			if (outcome === null) throw new Error("Pause outcome is not yet known");
			await db.transaction(async (tx) => {
				if (outcome === "succeeded") {
					if (!(await store.completeDebitOperation(tx, pauseId, workerId)))
						throw new Error("Pause lease changed before completion");
					await markPauseIncidents(tx, pauseId, "pause_confirmed");
					return;
				}
				const [reverted] = await tx
					.update(debitOperations)
					.set({
						status: "needs_reconciliation",
						leaseOwner: null,
						leaseExpiresAt: null,
						nextRetryAt: null,
						lastError: PAUSE_REVERTED,
						updatedAt: sql`now()`,
					})
					.where(and(eq(debitOperations.id, pauseId), eq(debitOperations.leaseOwner, workerId)))
					.returning({ id: debitOperations.id });
				if (!reverted) throw new Error("Pause lease changed before recording revert");
				await markPauseIncidents(tx, pauseId, "pause_needs_reconciliation");
			});
		} catch (error) {
			await db.transaction(async (tx) => {
				const status = await store.recordDebitFailure(
					tx,
					pauseId,
					workerId,
					error instanceof Error ? error.message : String(error),
					PAUSE_RETRY_DELAY_SECONDS,
				);
				if (status === "needs_reconciliation")
					await markPauseIncidents(tx, pauseId, "pause_needs_reconciliation");
			});
			config.logger.error({ err: error, operationId: pauseId }, "escrow pause requires recovery");
		}
	});
}

/** Pause recovery runs even when notification delivery is unavailable. */
export async function runEscrowIncidents(config: EscrowIncidentConfig) {
	try {
		await recoverPause(config);
	} catch (error) {
		config.logger.error({ err: error }, "escrow pause response deferred");
	}
	const evidencePending = sql`${escrowIncidents.details} @> '{"evidencePending": true}'::jsonb`;
	const needsEvidence = config.operator.transactionEvidence
		? and(eq(escrowIncidents.kind, "debit_reverted"), evidencePending)
		: undefined;
	const needsNotification = config.notifyIncident
		? sql`${escrowIncidents.notificationKey} <> ${escrowIncidents.status} ||
			CASE WHEN ${evidencePending} THEN '-pending' ELSE '-ready' END`
		: undefined;
	if (!needsEvidence && !needsNotification) return;
	const incidents = await config.db
		.select()
		.from(escrowIncidents)
		.where(or(needsEvidence, needsNotification))
		.orderBy(escrowIncidents.id);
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
				: "Escrow debit reverted: manual reconciliation required",
			`Sub-solver: ${incident.subSolver}`,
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
