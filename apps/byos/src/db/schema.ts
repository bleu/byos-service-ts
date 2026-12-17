import { sql } from "drizzle-orm";
import {
	bigint,
	bigserial,
	boolean,
	check,
	index,
	integer,
	jsonb,
	pgTable,
	text,
	timestamp,
	uniqueIndex,
} from "drizzle-orm/pg-core";

// --- service state ---

/**
 * Singleton state shared by every active BYOS replica.  The primary key
 * deliberately fixes the table to one row rather than relying on callers to
 * agree on a magic key.
 */
export const serviceState = pgTable(
	"service_state",
	{
		id: integer().primaryKey().default(1),
		latestAuctionGasPrice: text("latest_auction_gas_price"),
		latestAuctionGasPriceAt: timestamp("latest_auction_gas_price_at", { withTimezone: true }),
	},
	(table) => [check("service_state_singleton", sql`${table.id} = 1`)],
);

// --- operator nonces ---

export const operatorNonces = pgTable("operator_nonces", {
	id: text().primaryKey(),
	nextNonce: bigint("next_nonce", { mode: "number" }).notNull(),
});

// --- debit operations ---

export const debitOperations = pgTable(
	"debit_operations",
	{
		id: bigserial({ mode: "number" }).primaryKey(),
		sourceKind: text("source_kind").notNull(),
		sourceId: text("source_id").notNull(),
		subSolver: text("sub_solver").notNull(),
		amount: text().notNull(),
		collectedAmount: text("collected_amount"),
		shortfall: text(),
		reason: text().notNull(),
		status: text().notNull().default("pending"),
		leaseOwner: text("lease_owner"),
		leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
		attemptCount: bigint("attempt_count", { mode: "number" }).notNull().default(0),
		lastError: text("last_error"),
		nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
		operatorKey: text("operator_key"),
		operatorNonce: bigint("operator_nonce", { mode: "number" }),
		rawTransaction: text("raw_transaction"),
		transactionHash: text("transaction_hash"),
		auditEvent: jsonb("audit_event"),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		uniqueIndex("debit_operations_source_idx").on(
			table.sourceKind,
			sql`byos_source_digest(${table.sourceId})`,
		),
		uniqueIndex("debit_operations_operator_nonce_idx").on(table.operatorKey, table.operatorNonce),
		index("debit_operations_audit_pending_idx")
			.on(table.id)
			.where(sql`${table.auditEvent} IS NOT NULL`),
		index("debit_operations_source_kind_status_idx").on(table.sourceKind, table.status),
	],
);

// --- proposals ---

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
		simulationFailureParams: jsonb("simulation_failure_params"),
		sellTokenRefPrice: text("sell_token_ref_price"),
		validationSellTokenRefPrice: text("validation_sell_token_ref_price"),
		buyTokenRefPrice: text("buy_token_ref_price"),
		settlementPenaltyCap: text("settlement_penalty_cap"),
		surplusTokenRefPrice: text("surplus_token_ref_price"),
		auctionGasPrice: text("auction_gas_price"),
		clearingPrices: jsonb("clearing_prices"),
		simulationBuyAmount: text("simulation_buy_amount"),
		auctionId: bigint("auction_id", { mode: "number" }),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		index("proposals_order_uid_status_idx").on(table.orderUid, table.status),
		index("proposals_sub_solver_status_idx").on(table.subSolver, table.status),
		index("proposals_status_status_changed_at_idx").on(table.status, table.statusChangedAt),
		index("proposals_auction_id_status_idx").on(table.auctionId, table.status),
	],
);

// --- proposals_log ---
// Permanent mirror of proposals: one row per proposal (PK = proposals.id),
// never deleted, kept in sync by the sync_proposal_to_log trigger.
// Admin dashboard reads from here so swept proposals remain visible forever.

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
		simulationFailureParams: jsonb("simulation_failure_params"),
		sellTokenRefPrice: text("sell_token_ref_price"),
		validationSellTokenRefPrice: text("validation_sell_token_ref_price"),
		buyTokenRefPrice: text("buy_token_ref_price"),
		settlementPenaltyCap: text("settlement_penalty_cap"),
		surplusTokenRefPrice: text("surplus_token_ref_price"),
		auctionGasPrice: text("auction_gas_price"),
		clearingPrices: jsonb("clearing_prices"),
		simulationBuyAmount: text("simulation_buy_amount"),
		auctionId: bigint("auction_id", { mode: "number" }),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		statusChangedAt: timestamp("status_changed_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		index("proposals_log_created_at_idx").on(table.createdAt),
		index("proposals_log_sub_solver_idx").on(table.subSolver),
		index("proposals_log_status_idx").on(table.status),
	],
);

// --- audit_events ---

export const auditEvents = pgTable(
	"audit_events",
	{
		id: bigserial({ mode: "number" }).primaryKey(),
		dedupKey: text("dedup_key").unique(),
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

// --- buffer_entries ---
// Per-proposal ledger for the quoteBuyAmount-vs-delivered gap. Positive native_token_amount
// means under-delivery (debit); negative means over-delivery (credit).
// Debits are slashed automatically when the outstanding balance exceeds MIN_COLLATERAL / 5.
// Credits offset future shortfalls but are never paid out.

export const deliveryObservations = pgTable(
	"delivery_observations",
	{
		proposalId: bigint("proposal_id", { mode: "number" })
			.primaryKey()
			.references(() => proposalsLog.id),
		delta: text(),
		completed: boolean().notNull().default(false),
	},
	(table) => [
		index("delivery_observations_pending_idx")
			.on(table.proposalId)
			.where(sql`NOT ${table.completed}`),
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
		uniqueIndex("buffer_entries_proposal_id_idx").on(table.proposalId),
	],
);

// Financial eligibility is separate from a proposal's operational status.
export const settlementAttempts = pgTable(
	"settlement_attempts",
	{
		id: bigserial({ mode: "number" }).primaryKey(),
		attemptKey: text("attempt_key").notNull().unique(),
		auctionId: bigint("auction_id", { mode: "number" }).notNull(),
		subSolver: text("sub_solver").notNull(),
		proposalId: bigint("proposal_id", { mode: "number" }).notNull(),
		orderUid: text("order_uid").notNull(),
		penaltyCap: text("penalty_cap"),
		auctionGasPrice: text("auction_gas_price"),
		amount: text(),
		policyVersion: text("policy_version").notNull(),
		startedAt: timestamp("started_at", { withTimezone: true }),
		abandonedAt: timestamp("abandoned_at", { withTimezone: true }),
		abandonmentKind: text("abandonment_kind"),
		outcome: text(),
		status: text().notNull().default("awaiting_evidence"),
		reconciliationReason: text("reconciliation_reason"),
		penaltyTxHash: text("penalty_tx_hash"),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		index("settlement_attempts_status_idx").on(table.status),
		check(
			"settlement_attempt_eligibility",
			sql`${table.status} <> 'eligible' OR (${table.startedAt} IS NOT NULL AND ${table.abandonedAt} IS NOT NULL AND ${table.abandonmentKind} IS NOT NULL AND ${table.abandonmentKind} IN ('cancelled', 'expired', 'fail') AND ${table.amount} IS NOT NULL AND ${table.penaltyCap} IS NOT NULL AND ${table.outcome} IS NULL AND ${table.amount}::numeric > 0 AND CASE ${table.policyVersion}
        WHEN 'confirmed-abandonment-v1' THEN ${table.amount}::numeric = trunc(${table.penaltyCap}::numeric / 10)
        WHEN 'confirmed-abandonment-v2' THEN ${table.auctionGasPrice} IS NOT NULL
          AND ${table.auctionGasPrice} ~ '^[0-9]+$' AND ${table.penaltyCap} ~ '^[0-9]+$'
          AND ${table.amount}::numeric = ${table.penaltyCap}::numeric + 25000 * ${table.auctionGasPrice}::numeric
        ELSE false END)`,
		),
	],
);

export const settlementAttemptMembers = pgTable("settlement_attempt_members", {
	attemptId: bigint("attempt_id", { mode: "number" })
		.notNull()
		.references(() => settlementAttempts.id),
	proposalId: bigint("proposal_id", { mode: "number" }).primaryKey(),
});

export const settlementNotifications = pgTable(
	"settlement_notifications",
	{
		id: bigserial({ mode: "number" }).primaryKey(),
		attemptId: bigint("attempt_id", { mode: "number" })
			.notNull()
			.references(() => settlementAttempts.id),
		kind: text().notNull(),
		transactionHash: text("transaction_hash").notNull().default(""),
		payload: jsonb().notNull(),
		solutionKey: text("solution_key").notNull(),
		receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => [
		uniqueIndex("settlement_notifications_evidence_idx").on(
			table.attemptId,
			table.kind,
			table.transactionHash,
			table.solutionKey,
		),
	],
);

// Source liabilities are immutable. Collection membership is separate from delivery accounting.
export const penaltyEntries = pgTable(
	"penalty_entries",
	{
		id: bigserial({ mode: "number" }).primaryKey(),
		sourceOperationId: bigint("source_operation_id", { mode: "number" })
			.notNull()
			.unique()
			.references(() => debitOperations.id),
		proposalId: bigint("proposal_id", { mode: "number" })
			.notNull()
			.references(() => proposalsLog.id),
		attemptId: bigint("attempt_id", { mode: "number" }).references(() => settlementAttempts.id),
		collectionOperationId: bigint("collection_operation_id", { mode: "number" }).references(
			() => debitOperations.id,
		),
		closed: boolean().notNull().default(false),
		auditEvent: jsonb("audit_event"),
		auditEnqueued: boolean("audit_enqueued").notNull().default(false),
	},
	(table) => [
		index("penalty_entries_collection_idx").on(table.collectionOperationId, table.closed),
	],
);

export const collateralState = pgTable("collateral_state", {
	subSolver: text("sub_solver").primaryKey(),
	revision: bigint({ mode: "number" }).notNull().default(1),
	updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const escrowIncidents = pgTable("escrow_incidents", {
	id: bigserial({ mode: "number" }).primaryKey(),
	operationId: bigint("operation_id", { mode: "number" })
		.notNull()
		.unique()
		.references(() => debitOperations.id),
	kind: text().notNull(),
	subSolver: text("sub_solver").notNull(),
	status: text().notNull(),
	details: jsonb().notNull(),
	notificationKey: text("notification_key").notNull().default(""),
	pauseOperationId: bigint("pause_operation_id", { mode: "number" }).references(
		() => debitOperations.id,
	),
	createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
	updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
