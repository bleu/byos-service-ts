import type { ContractInteraction, Status } from "@byos/common";
import type { Address, Hex } from "viem";
import { hexToBytes } from "viem";

// Re-export Status as ProposalStatus for domain clarity
export type ProposalStatus = Status;

/** Domain proposal — the full internal representation post-ingestion. */
export interface Proposal {
	id: number;
	subSolver: Address;
	auctionId: number | null;
	orderUid: string;
	orderUidHash: Hex;
	sellAmount: bigint;
	minBuyAmount: bigint;
	quoteBuyAmount: bigint;
	gasLimit: bigint | null;
	sellToken: Address;
	buyToken: Address;
	interactions: ContractInteraction[];
	interactionsHash: Hex;
	validUntil: bigint;
	nonce: bigint;
	signature: Hex;
	status: ProposalStatus;
	rejectionReason: string | null;
	gasUsed: bigint | null;
	/** Settlement gas priced using the signed execute-body allowance, before the buffer. */
	estimatedGas: bigint | null;
	trampoline: Address | null;
	settlementTxHash: Hex | null;
	penaltyTxHash: Hex | null;
	simulationFailureParams: unknown | null;
	createdAt: Date;
	statusChangedAt: Date;
	/** Frozen cap for the attributed settlement; null on pre-policy rows. */
	settlementPenaltyCap?: bigint | null;
	sellTokenRefPrice: string | null;
	/** Auction-time buy-token reference price, stored before the solution is returned. */
	buyTokenRefPrice: string | null;
	surplusTokenRefPrice: string | null;
	auctionGasPrice: string | null;
	/** Clearing prices map at settlement time: { [tokenAddress]: decimalString } */
	clearingPrices: Record<string, string> | null;
	/**
	 * Buy token amount received by the trampoline during simulation (Executed._delta).
	 * Null for proposals validated before this feature or that failed before simulation.
	 */
	simulationBuyAmount: bigint | null;
}

/**
 * The effective buy amount for scoring and clearing price computation.
 * Uses simulationBuyAmount when it is lower than quoteBuyAmount — the simulation
 * is the source of truth for what the route actually delivered, so we never
 * promise more than we observed. Falls back to quoteBuyAmount when simulationBuyAmount
 * is null (pre-feature proposals or proposals that failed before simulation).
 */
export function effectiveBuyAmount(proposal: Proposal): bigint {
	if (
		proposal.simulationBuyAmount !== null &&
		proposal.simulationBuyAmount < proposal.quoteBuyAmount
	) {
		return proposal.simulationBuyAmount;
	}
	return proposal.quoteBuyAmount;
}

/** What the driver reported about a settlement. */
export type SettlementOutcome =
	| { kind: "started" }
	| { kind: "succeeded"; txHash: Hex }
	| { kind: "reverted"; txHash: Hex }
	| { kind: "cancelled" }
	| { kind: "abandoned" };

/** Whether this outcome should trigger an escrow charge. */
export function isChargeable(outcome: SettlementOutcome): boolean {
	return (
		outcome.kind === "reverted" || outcome.kind === "abandoned" || outcome.kind === "cancelled"
	);
}

/** Parse and validate a 56-byte order UID hex string. */
export function parseOrderUid(hex: string): Uint8Array {
	const normalized = hex.startsWith("0x") ? hex : `0x${hex}`;
	const bytes = hexToBytes(normalized as Hex);
	if (bytes.length !== 56) {
		throw new Error(`expected 56 bytes, got ${bytes.length}`);
	}
	return bytes;
}
