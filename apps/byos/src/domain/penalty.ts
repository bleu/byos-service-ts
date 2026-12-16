import type { Address, Hex } from "viem";
import type { Proposal } from "./proposal.js";

/** The signed terms a settled proposal's Executed event must carry. */
export type ExecutedExpectation = Pick<
	Proposal,
	"subSolver" | "orderUidHash" | "minBuyAmount" | "quoteBuyAmount" | "gasLimit"
> & { trampoline?: Address | null };

/** Amounts emitted by the Escrow for a confirmed debit. */
export interface DebitCollection {
	collectedAmount: bigint;
	shortfall: bigint;
}

export type DebitOutcome = ({ status: "succeeded" } & DebitCollection) | "reverted" | null;

/** The chain edge the penalty loop drives — Rust's DebitEscrow trait. */
export interface DebitEscrow {
	paused?: () => Promise<boolean>;
	signPause?: (nonce?: number) => Promise<{ rawTransaction: Hex; hash: Hex }>;
	transactionOutcome?: (hash: Hex) => Promise<"succeeded" | "reverted" | null>;
	transactionEvidence?: (hash: Hex) => Promise<{
		transactionHash: Hex;
		blockNumber: string;
		blockTimestamp: string;
		calldata: Hex;
		from: Address;
		to: Address | null;
	}>;

	settlementCost(txHash: Hex): Promise<bigint>;
	effectiveBalance?: (subSolver: Address) => Promise<bigint>;
	/** Prepare RPC-dependent transaction fields before durably allocating a nonce. */
	prepareDebit?: (
		subSolver: Address,
		amount: bigint,
		reason: Hex,
	) => Promise<(nonce: number) => Promise<{ rawTransaction: Hex; hash: Hex }>>;
	/** Production operators reserve a nonce durably before signing. */
	nonceContext?: () => Promise<{ key: string; pendingNonce: number }>;
	/** Sign without broadcasting. The worker durably records these exact bytes first. */
	signDebit: (
		subSolver: Address,
		amount: bigint,
		reason: Hex,
		nonce?: number,
	) => Promise<{ rawTransaction: Hex; hash: Hex }>;
	/** Broadcast previously persisted bytes; callers must never construct a replacement transaction. */
	broadcastSignedDebit: (rawTransaction: Hex) => Promise<Hex>;
	/** Returns null while the node cannot yet establish an outcome. */
	debitOutcome: (hash: Hex, expected: { subSolver: Address; reason: Hex }) => Promise<DebitOutcome>;
	/** Delivered amount from the sub-solver's own Trampoline; any other emitter is ignored. */
	readExecutedDelta(txHash: Hex, expected: ExecutedExpectation): Promise<bigint>;
}

/** Reverted settlement debit = settlement's on-chain cost + c_l. */
export function revertDebit(settlementCost: bigint, cL: bigint): bigint {
	return settlementCost + cL;
}

/** Fixed gas allowance for the driver's cancellation self-transfer. */
export const NON_SETTLEMENT_GAS = 25_000n;

/** Non-settlement debit uses the auction gas price, frozen with the bid. */
export function nonSettlementDebit(cL: bigint, gasPrice: bigint): bigint {
	return cL + NON_SETTLEMENT_GAS * gasPrice;
}

const ETHER = 10n ** 18n;

/**
 * Converts a buy-token gap to ETH using the auction reference price.
 *
 * The result feeds into the buffer ledger. Positive entries (under-delivery)
 * accumulate until the outstanding balance exceeds MIN_COLLATERAL / 5, then the full balance
 * is debited from escrow. Negative entries (over-delivery) offset future
 * shortfalls but are never paid out.
 */
export function bufferDebit(gap: bigint, refPrice: bigint): bigint {
	return (gap * refPrice) / ETHER;
}
