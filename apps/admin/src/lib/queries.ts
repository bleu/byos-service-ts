import {
	and,
	count,
	desc,
	eq,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	ne,
	or,
	sql,
} from "drizzle-orm";
import type { Db } from "./db";
import {
	auditEvents,
	bufferEntries,
	debitOperations,
	escrowIncidents,
	penaltyEntries,
	proposalsLog,
	settlementAttempts,
} from "./schema";

export interface DateRange {
	from: Date;
	to: Date;
}

// --- Overview ---

export interface OverviewStats {
	// Funnel (proposals created in range, by current status — always coherent)
	received: number;
	discarded: number;
	simFailed: number;
	sentToAuction: number;
	won: number;
	lost: number;
	settled: number;
	settleFailed: number;
	// Breakdown
	rejectionBreakdown: { reason: string; count: number }[];
	// Penalties & debits (event-time: financial events that occurred in range)
	penalizedCount: number;
	penalizedAmountWei: string;
	nonSettlementDebitedCount: number;
	bufferDebitedCount: number;
	debitShortfallWei: string;
}

export async function getOverviewStats(
	db: Db,
	range: DateRange,
	subSolver?: string,
): Promise<OverviewStats> {
	const { from, to } = range;
	const address = subSolver?.trim().toLowerCase();
	const proposalFilter = address ? sql`lower(${proposalsLog.subSolver}) = ${address}` : undefined;
	const auditFilter = address ? sql`lower(${auditEvents.subSolver}) = ${address}` : undefined;

	const [statusRows, rejectionRows, [penaltyStats]] = await Promise.all([
		db
			.select({ status: proposalsLog.status, count: count() })
			.from(proposalsLog)
			.where(and(gte(proposalsLog.createdAt, from), lt(proposalsLog.createdAt, to), proposalFilter))
			.groupBy(proposalsLog.status),

		db
			.select({ reason: proposalsLog.rejectionReason, count: count() })
			.from(proposalsLog)
			.where(
				and(
					gte(proposalsLog.createdAt, from),
					lt(proposalsLog.createdAt, to),
					isNotNull(proposalsLog.rejectionReason),
					proposalFilter,
				),
			)
			.groupBy(proposalsLog.rejectionReason),

		db
			.select({
				penalizedCount: sql<number>`COUNT(*) FILTER (WHERE event_type = 'penalized')`,
				penalizedAmount: sql<string>`COALESCE(SUM((payload->>'amount')::numeric) FILTER (WHERE event_type = 'penalized'), 0)::text`,
				nonSettlementDebitedCount: sql<number>`COUNT(*) FILTER (WHERE event_type = 'non_settlement_debited')`,
				debitShortfall: sql<string>`COALESCE(SUM((payload->>'shortfall')::numeric) FILTER (WHERE event_type IN ('penalized', 'non_settlement_debited', 'buffer_debited')), 0)::text`,
				bufferDebitedCount: sql<number>`COUNT(*) FILTER (WHERE event_type = 'buffer_debited')`,
			})
			.from(auditEvents)
			.where(and(gte(auditEvents.occurredAt, from), lt(auditEvents.occurredAt, to), auditFilter)),
	]);

	const byStatus = new Map(statusRows.map((r) => [r.status, r.count]));
	const simFailedCount = byStatus.get("simFailed") ?? 0;
	const rejectedCount = byStatus.get("rejected") ?? 0;
	const settledCount = byStatus.get("settled") ?? 0;
	const settleFailedCount = byStatus.get("settleFailed") ?? 0;
	const received = statusRows.reduce((acc, r) => acc + r.count, 0);
	const discarded = simFailedCount + rejectedCount;
	const sentToAuction = received - discarded;
	const won = settledCount + settleFailedCount;
	const lost = sentToAuction - won;

	return {
		received,
		discarded,
		simFailed: simFailedCount,
		sentToAuction,
		won,
		lost,
		settled: settledCount,
		settleFailed: settleFailedCount,
		rejectionBreakdown: rejectionRows.map((r) => ({
			reason: r.reason ?? "unknown",
			count: r.count,
		})),
		penalizedCount: Number(penaltyStats?.penalizedCount ?? 0),
		penalizedAmountWei: penaltyStats?.penalizedAmount ?? "0",
		nonSettlementDebitedCount: Number(penaltyStats?.nonSettlementDebitedCount ?? 0),
		bufferDebitedCount: Number(penaltyStats?.bufferDebitedCount ?? 0),
		debitShortfallWei: penaltyStats?.debitShortfall ?? "0",
	};
}

// --- Per-subsolver ---

export interface SubsolverStats {
	subSolver: string;
	// Activity columns — filtered by date range
	proposalsReceived: number;
	settled: number;
	settleFailed: number;
	rejected: number;
	penalized: number;
	// Lifetime financial columns
	penaltyCount: number;
	penalizedAmountWei: string;
	bufferBalanceWei: string;
}

export async function getSubsolverStats(db: Db, range: DateRange): Promise<SubsolverStats[]> {
	const { from, to } = range;

	const fromIso = from.toISOString();
	const toIso = to.toISOString();

	// All subsolvers ever seen, with activity counts filtered to the date range.
	const activityRows = await db
		.select({
			subSolver: auditEvents.subSolver,
			proposalsReceived: sql<number>`COUNT(*) FILTER (WHERE event_type = 'received' AND occurred_at >= ${fromIso}::timestamptz AND occurred_at < ${toIso}::timestamptz)`,
			settled: sql<number>`COUNT(*) FILTER (WHERE event_type = 'settled' AND occurred_at >= ${fromIso}::timestamptz AND occurred_at < ${toIso}::timestamptz)`,
			settleFailed: sql<number>`COUNT(*) FILTER (WHERE event_type = 'settle_failed' AND occurred_at >= ${fromIso}::timestamptz AND occurred_at < ${toIso}::timestamptz)`,
			rejected: sql<number>`COUNT(*) FILTER (WHERE event_type = 'rejected' AND occurred_at >= ${fromIso}::timestamptz AND occurred_at < ${toIso}::timestamptz)`,
			penalized: sql<number>`COUNT(*) FILTER (WHERE event_type IN ('penalized', 'non_settlement_debited') AND occurred_at >= ${fromIso}::timestamptz AND occurred_at < ${toIso}::timestamptz)`,
		})
		.from(auditEvents)
		.groupBy(auditEvents.subSolver);

	// Lifetime penalty totals per subsolver (proposals_log rows that have been debited).
	const penaltyRows = await db
		.select({
			subSolver: proposalsLog.subSolver,
			penaltyCount: sql<number>`COUNT(*)`,
			penalizedAmountWei: sql<string>`COALESCE(SUM((${auditEvents.payload}->>'amount')::numeric), 0)::text`,
		})
		.from(proposalsLog)
		.leftJoin(
			auditEvents,
			and(eq(auditEvents.proposalId, proposalsLog.id), eq(auditEvents.eventType, "penalized")),
		)
		.where(isNotNull(proposalsLog.penaltyTxHash))
		.groupBy(proposalsLog.subSolver);

	// Lifetime uncleared buffer balance per subsolver.
	const bufferRows = await db
		.select({
			subSolver: bufferEntries.subSolver,
			bufferBalanceWei: sql<string>`COALESCE(SUM(CAST(${bufferEntries.nativeTokenAmount} AS numeric)), 0)::text`,
		})
		.from(bufferEntries)
		.where(eq(bufferEntries.cleared, false))
		.groupBy(bufferEntries.subSolver);

	const penaltyBySubsolver = new Map(penaltyRows.map((r) => [r.subSolver, r]));
	const bufferBySubsolver = new Map(bufferRows.map((r) => [r.subSolver, r]));

	return activityRows
		.map((r) => {
			const p = penaltyBySubsolver.get(r.subSolver);
			const b = bufferBySubsolver.get(r.subSolver);
			return {
				subSolver: r.subSolver,
				proposalsReceived: Number(r.proposalsReceived),
				settled: Number(r.settled),
				settleFailed: Number(r.settleFailed),
				rejected: Number(r.rejected),
				penalized: Number(r.penalized),
				penaltyCount: Number(p?.penaltyCount ?? 0),
				penalizedAmountWei: p?.penalizedAmountWei ?? "0",
				bufferBalanceWei: b?.bufferBalanceWei ?? "0",
			};
		})
		.sort((a, b) => b.proposalsReceived - a.proposalsReceived);
}

// --- Proposals list ---

export interface ProposalListItem {
	id: number;
	subSolver: string;
	orderUid: string;
	status: string;
	rejectionReason: string | null;
	settlementTxHash: string | null;
	simulationFailureParams: unknown | null;
	createdAt: Date;
	statusChangedAt: Date;
}

export interface ProposalListOptions {
	orderUid?: string;
	subSolver?: string;
	status?: string;
	page: number;
	limit: number;
}

export async function listProposals(
	db: Db,
	opts: ProposalListOptions,
): Promise<{ items: ProposalListItem[]; total: number }> {
	const { orderUid, subSolver, status, page, limit } = opts;
	const offset = (page - 1) * limit;

	const conditions = [];
	const normalizedOrderUid = orderUid?.trim().toLowerCase();
	if (normalizedOrderUid) conditions.push(eq(proposalsLog.orderUid, normalizedOrderUid));
	if (subSolver) conditions.push(eq(proposalsLog.subSolver, subSolver.toLowerCase()));
	if (status) conditions.push(eq(proposalsLog.status, status));

	const where = conditions.length > 0 ? and(...conditions) : undefined;

	const [items, totalRows] = await Promise.all([
		db
			.select({
				id: proposalsLog.id,
				subSolver: proposalsLog.subSolver,
				orderUid: proposalsLog.orderUid,
				status: proposalsLog.status,
				rejectionReason: proposalsLog.rejectionReason,
				settlementTxHash: proposalsLog.settlementTxHash,
				simulationFailureParams: proposalsLog.simulationFailureParams,
				createdAt: proposalsLog.createdAt,
				statusChangedAt: proposalsLog.statusChangedAt,
			})
			.from(proposalsLog)
			.where(where)
			.orderBy(desc(proposalsLog.createdAt))
			.limit(limit)
			.offset(offset),

		db.select({ count: count() }).from(proposalsLog).where(where),
	]);

	return { items, total: totalRows[0]?.count ?? 0 };
}

// --- Proposal detail ---

export interface AuditEventRow {
	id: number;
	eventType: string;
	payload: unknown;
	occurredAt: Date;
	recordedAt: Date;
}

export interface ProposalDetail {
	proposal: ProposalListItem & {
		sellToken: string;
		buyToken: string;
		sellAmount: string;
		minBuyAmount: string;
		gasLimit: string | null;
		gasUsed: number | null;
		estimatedGas: string | null;
		penaltyTxHash: string | null;
		simulationFailureParams: unknown | null;
	};
	auditTrail: AuditEventRow[];
}

export async function getProposalDetail(db: Db, id: number): Promise<ProposalDetail | null> {
	const [proposal] = await db
		.select({
			id: proposalsLog.id,
			subSolver: proposalsLog.subSolver,
			orderUid: proposalsLog.orderUid,
			status: proposalsLog.status,
			rejectionReason: proposalsLog.rejectionReason,
			createdAt: proposalsLog.createdAt,
			statusChangedAt: proposalsLog.statusChangedAt,
			sellToken: proposalsLog.sellToken,
			buyToken: proposalsLog.buyToken,
			sellAmount: proposalsLog.sellAmount,
			minBuyAmount: proposalsLog.minBuyAmount,
			gasLimit: proposalsLog.gasLimit,
			gasUsed: proposalsLog.gasUsed,
			estimatedGas: proposalsLog.estimatedGas,
			settlementTxHash: proposalsLog.settlementTxHash,
			penaltyTxHash: proposalsLog.penaltyTxHash,
			simulationFailureParams: proposalsLog.simulationFailureParams,
		})
		.from(proposalsLog)
		.where(eq(proposalsLog.id, id));

	if (!proposal) return null;

	const trail = await db
		.select({
			id: auditEvents.id,
			eventType: auditEvents.eventType,
			payload: auditEvents.payload,
			occurredAt: auditEvents.occurredAt,
			recordedAt: auditEvents.recordedAt,
		})
		.from(auditEvents)
		.where(eq(auditEvents.proposalId, id))
		.orderBy(auditEvents.occurredAt);

	return { proposal, auditTrail: trail };
}

// --- Pending penalties ---

export async function getPendingPenaltiesCount(db: Db): Promise<number> {
	const [row] = await db
		.select({ count: count() })
		.from(proposalsLog)
		.where(and(eq(proposalsLog.status, "settleFailed"), isNull(proposalsLog.penaltyTxHash)));
	const [nonSettlement] = await db
		.select({ count: count() })
		.from(settlementAttempts)
		.where(eq(settlementAttempts.status, "eligible"));
	return (row?.count ?? 0) + (nonSettlement?.count ?? 0);
}

export async function getEscrowIncidents(db: Db, subSolver?: string) {
	return db
		.select()
		.from(escrowIncidents)
		.where(subSolver ? eq(escrowIncidents.subSolver, subSolver.trim().toLowerCase()) : undefined)
		.orderBy(desc(escrowIncidents.createdAt))
		.limit(100);
}

/** Recorded sources only; eligible evidence not yet accumulated is shown by admission accounting. */
export async function getRecordedPenaltyBalances(db: Db, subSolver?: string) {
	return db
		.select({
			subSolver: debitOperations.subSolver,
			amount: sql<string>`SUM(${debitOperations.amount}::numeric)::text`,
			sources: count(),
		})
		.from(debitOperations)
		.leftJoin(penaltyEntries, eq(penaltyEntries.sourceOperationId, debitOperations.id))
		.where(
			and(
				inArray(debitOperations.sourceKind, ["revert", "non-settlement"]),
				ne(debitOperations.status, "completed"),
				ne(debitOperations.status, "cancelled"),
				or(isNull(penaltyEntries.id), eq(penaltyEntries.closed, false)),
				subSolver ? eq(debitOperations.subSolver, subSolver.trim().toLowerCase()) : undefined,
			),
		)
		.groupBy(debitOperations.subSolver);
}
