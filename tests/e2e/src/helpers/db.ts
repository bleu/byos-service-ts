/** Read-only access to BYOS financial bookkeeping, exposed by docker-compose.e2e.yml. */
import postgres from "postgres";
import type { Address } from "viem";

const sql = postgres(
	process.env.BYOS_DATABASE_URL ?? "postgres://postgres:postgres@localhost:15432/byos",
	{ max: 2, idle_timeout: 5 },
);

export function closeDb(): Promise<void> {
	return sql.end();
}

interface DebitOperationRow {
	id: string;
	amount: string;
	status: string;
	collectedAmount: string | null;
	shortfall: string | null;
}

/** The debit operation that broadcast a transaction. */
export async function debitOperationByHash(hash: string): Promise<DebitOperationRow | undefined> {
	const [row] = await sql<DebitOperationRow[]>`
		SELECT id::text, amount, status, collected_amount AS "collectedAmount", shortfall
		FROM debit_operations WHERE lower(transaction_hash) = ${hash.toLowerCase()}`;
	return row;
}

/** Penalty ledger entries for a proposal, with their closed flag. */
export async function penaltyEntries(
	proposalId: number,
): Promise<{ closed: boolean; collectionOperationId: string | null }[]> {
	return sql`
		SELECT closed, collection_operation_id::text AS "collectionOperationId"
		FROM penalty_entries WHERE proposal_id = ${proposalId}`;
}

/** The frozen penalty cap (c_l) a submitted bid reserved. */
export async function settlementPenaltyCap(proposalId: number): Promise<bigint> {
	// Live bids sit in proposals; they move to proposals_log once resolved.
	const [row] = await sql<{ cap: string | null }[]>`
		SELECT settlement_penalty_cap AS cap FROM proposals WHERE id = ${proposalId}
		UNION ALL
		SELECT settlement_penalty_cap AS cap FROM proposals_log WHERE id = ${proposalId}
		LIMIT 1`;
	if (!row?.cap) throw new Error(`Proposal ${proposalId} has no frozen penalty cap`);
	return BigInt(row.cap);
}

interface EscrowIncidentRow {
	kind: string;
	status: string;
	operationId: string;
}

/** Escrow incidents for one sub-solver, oldest first. */
export async function escrowIncidents(subSolver: Address): Promise<EscrowIncidentRow[]> {
	return sql<EscrowIncidentRow[]>`
		SELECT kind, status, operation_id::text AS "operationId"
		FROM escrow_incidents WHERE sub_solver = ${subSolver.toLowerCase()} ORDER BY id`;
}

/** The auction a bid or flushed candidate belonged to. */
export async function proposalAuctionId(proposalId: number): Promise<number | null> {
	const [row] = await sql<{ auctionId: string | null }[]>`
		SELECT auction_id::text AS "auctionId" FROM proposals WHERE id = ${proposalId}
		UNION ALL
		SELECT auction_id::text AS "auctionId" FROM proposals_log WHERE id = ${proposalId}
		LIMIT 1`;
	return row?.auctionId == null ? null : Number(row.auctionId);
}
