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
	 * Buy-token increase at settlement during simulation (Executed._delta).
	 * Null for proposals validated before this feature or that failed before simulation.
	 */
	simulationBuyAmount: bigint | null;
}

/**
 * Price sell-order over-delivery halfway between the signed quote and observed
 * settlement delivery, rounded down. Under-delivery uses the observed amount.
 * Legacy rows without a simulation retain their quote fallback.
 * Buy orders fix the output: capping at the quote avoids reducing user input
 * below the sell amount consumed by a route that over-delivers buy tokens.
 */
export function buyAmountForPricing(
	proposal: Pick<Proposal, "simulationBuyAmount" | "quoteBuyAmount">,
	isSellOrder: boolean,
): bigint {
	const simulated = proposal.simulationBuyAmount ?? proposal.quoteBuyAmount;
	if (simulated <= proposal.quoteBuyAmount) return simulated;
	if (!isSellOrder) return proposal.quoteBuyAmount;
	return proposal.quoteBuyAmount + (simulated - proposal.quoteBuyAmount) / 2n;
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
