// Read-only schema for the admin dashboard. Mirrors the byos DB schema —
// keep in sync when tables used by the admin queries change.
import { sql } from "drizzle-orm";
import {
	bigint,
	bigserial,
	boolean,
	index,
	jsonb,
	pgTable,
	text,
	timestamp,
} from "drizzle-orm/pg-core";

export const proposals = pgTable(
	"proposals",
	{
		id: bigserial({ mode: "number" }).primaryKey(),
		subSolver: text("sub_solver").notNull(),
		orderUid: text("order_uid").notNull(),
		orderUidHash: text("order_uid_hash").notNull(),
		sellAmount: text("sell_amount").notNull(),
		minBuyAmount: text("min_buy_amount").notNull(),
		quoteBuyAmount: text("quote_buy_amount").notNull(),
		gasLimit: text("gas_limit"),
		sellToken: text("sell_token").notNull(),
		buyToken: text("buy_token").notNull(),
		interactions: jsonb().notNull(),
		interactionsHash: text("interactions_hash").notNull(),
		validUntil: text("valid_until").notNull(),
		nonce: text().notNull(),
		signature: text().notNull(),
		status: text().notNull(),
		rejectionReason: text("rejection_reason"),
		gasUsed: bigint("gas_used", { mode: "number" }),
		estimatedGas: text("estimated_gas"),
		trampoline: text(),
		settlementTxHash: text("settlement_tx_hash"),
		penaltyTxHash: text("penalty_tx_hash"),
		pendingCancellation: boolean("pending_cancellation").notNull().default(false),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		index("proposals_order_uid_status_idx").on(table.orderUid, table.status),
		index("proposals_sub_solver_status_idx").on(table.subSolver, table.status),
		index("proposals_status_status_changed_at_idx").on(table.status, table.statusChangedAt),
	],
);

// Permanent mirror of proposals — rows are never deleted.
// Admin dashboard reads from here instead of proposals so swept rows remain visible.
export const proposalsLog = pgTable(
	"proposals_log",
	{
		id: bigint({ mode: "number" }).primaryKey().notNull(),
		subSolver: text("sub_solver").notNull(),
		orderUid: text("order_uid").notNull(),
		orderUidHash: text("order_uid_hash").notNull(),
		sellAmount: text("sell_amount").notNull(),
		minBuyAmount: text("min_buy_amount").notNull(),
		quoteBuyAmount: text("quote_buy_amount").notNull(),
		gasLimit: text("gas_limit"),
		sellToken: text("sell_token").notNull(),
		buyToken: text("buy_token").notNull(),
		interactions: jsonb().notNull(),
		interactionsHash: text("interactions_hash").notNull(),
		validUntil: text("valid_until").notNull(),
		nonce: text().notNull(),
		signature: text().notNull(),
		status: text().notNull(),
		rejectionReason: text("rejection_reason"),
		gasUsed: bigint("gas_used", { mode: "number" }),
		estimatedGas: text("estimated_gas"),
		trampoline: text(),
		settlementTxHash: text("settlement_tx_hash"),
		penaltyTxHash: text("penalty_tx_hash"),
		pendingCancellation: boolean("pending_cancellation").notNull().default(false),
		simulationFailureParams: jsonb("simulation_failure_params"),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		index("proposals_log_created_at_idx").on(table.createdAt),
		index("proposals_log_sub_solver_idx").on(table.subSolver),
		index("proposals_log_status_idx").on(table.status),
	],
);

export const auditEvents = pgTable(
	"audit_events",
	{
		id: bigserial({ mode: "number" }).primaryKey(),
		proposalId: bigint("proposal_id", { mode: "number" }).notNull(),
		eventType: text("event_type").notNull(),
		subSolver: text("sub_solver").notNull(),
		orderUid: text("order_uid").notNull(),
		settlementTxHash: text("settlement_tx_hash"),
		payload: jsonb().notNull(),
		occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
		recordedAt: timestamp("recorded_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		index("audit_events_proposal_id_idx").on(table.proposalId),
		index("audit_events_order_uid_idx").on(table.orderUid),
		index("audit_events_sub_solver_idx").on(table.subSolver),
		index("audit_events_settlement_tx_hash_idx")
			.on(table.settlementTxHash)
			.where(sql`settlement_tx_hash IS NOT NULL`),
	],
);

export const bufferEntries = pgTable(
	"buffer_entries",
	{
		id: bigserial({ mode: "number" }).primaryKey(),
		subSolver: text("sub_solver").notNull(),
		proposalId: bigint("proposal_id", { mode: "number" }).notNull(),
		orderUid: text("order_uid").notNull(),
		delta: text().notNull(),
		gap: text().notNull(),
		buyToken: text("buy_token").notNull(),
		nativeTokenAmount: text("native_token_amount").notNull(),
		cleared: boolean().notNull().default(false),
		clearTxHash: text("clear_tx_hash"),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		index("buffer_entries_sub_solver_cleared_idx").on(table.subSolver, table.cleared),
		index("buffer_entries_proposal_id_idx").on(table.proposalId),
	],
);

/** Financial queue, independent of operational proposal losses. */
export const settlementAttempts = pgTable("settlement_attempts", {
	id: bigserial({ mode: "number" }).primaryKey(),
	status: text().notNull(),
});

export const escrowIncidents = pgTable("escrow_incidents", {
	id: bigserial({ mode: "number" }).primaryKey(),
	operationId: bigint("operation_id", { mode: "number" }).notNull(),
	kind: text().notNull(),
	subSolver: text("sub_solver").notNull(),
	status: text().notNull(),
	details: jsonb().notNull(),
	pauseOperationId: bigint("pause_operation_id", { mode: "number" }),
	createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

export const debitOperations = pgTable("debit_operations", {
	id: bigserial({ mode: "number" }).primaryKey(),
	sourceKind: text("source_kind").notNull(),
	subSolver: text("sub_solver").notNull(),
	amount: text().notNull(),
	status: text().notNull(),
});
export const penaltyEntries = pgTable("penalty_entries", {
	id: bigserial({ mode: "number" }).primaryKey(),
	sourceOperationId: bigint("source_operation_id", { mode: "number" }).notNull(),
	closed: boolean().notNull(),
});
