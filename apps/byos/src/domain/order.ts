import {
	BUY_ETH_ADDRESS,
	type CowOrder,
	type FlashloanHint,
	OrderKind,
	type OrderStatus,
	type RejectionReason,
	type SettlementInteraction,
	wrappedNativeTokenFor,
} from "@byos/common";
import { parseEther } from "viem";
import type { Proposal } from "./proposal.js";

const NATIVE_PRICE_SCALE = parseEther("1");

export type { OrderStatus };

/** Immutable orderbook order with its pre/post hook interactions. */
export interface OrderRecord {
	order: CowOrder;
	preInteractions: SettlementInteraction[];
	postInteractions: SettlementInteraction[];
	/** True if both sell and buy token balances are erc20 (not Balancer vault). */
	erc20Balances: boolean;
	status: OrderStatus;
	/** Flash loan hint from the driver's appData, if present. */
	flashloanHint?: FlashloanHint;
	/** General Atomic Bundles are outside the supported simulation envelope. */
	hasSettlementWrappers?: boolean;
}

/** Compare addresses as the driver does: native and wrapped native share an asset. */
export function isSameAssetOrder(
	order: { sellToken: string; buyToken: string },
	chainId?: number,
): boolean {
	const wrapped = wrappedNativeTokenFor(chainId)?.toLowerCase();
	const normalize = (token: string) => {
		const address = token.toLowerCase();
		return address === BUY_ETH_ADDRESS.toLowerCase() ? (wrapped ?? address) : address;
	};
	return normalize(order.sellToken) === normalize(order.buyToken);
}

/**
 * Validates the proposal against the order's envelope constraints.
 * Returns null if the proposal passes, or a RejectionReason if it fails.
 */
export function checkEnvelope(
	record: OrderRecord,
	proposal: Proposal,
	chainId?: number,
): RejectionReason | null {
	if (isSameAssetOrder(record.order, chainId)) return "NoSameAssetOrders";
	if (record.hasSettlementWrappers || !record.erc20Balances) {
		return "UnsupportedOrder";
	}
	// Token pair must match the order — prevents cross-pair signature reuse
	if (
		proposal.sellToken.toLowerCase() !== record.order.sellToken.toLowerCase() ||
		proposal.buyToken.toLowerCase() !== record.order.buyToken.toLowerCase()
	) {
		return "TokenMismatch";
	}
	// Structural invariant: minBuyAmount must not exceed quoteBuyAmount
	if (proposal.minBuyAmount > proposal.quoteBuyAmount) {
		return "AmountMismatch";
	}
	if (record.order.partiallyFillable) {
		return checkPartialFill(record.order, proposal);
	}
	return checkFillOrKill(record.order, proposal);
}

/**
 * Checks that the gap between minBuyAmount and quoteBuyAmount is within the
 * configured limits. Only applies to sell orders — buy orders always enforce
 * minBuyAmount == quoteBuyAmount in checkEnvelope.
 *
 * Rejects if EITHER cap is exceeded:
 *   - bps cap:    gap * 10000 > quoteBuyAmount * maxSlippageBps
 *   - native cap: gap * nativePrice / NATIVE_PRICE_SCALE > maxSlippageNative
 */
export function checkProposalSlippage(
	record: OrderRecord,
	proposal: Proposal,
	nativePrice: bigint,
	maxSlippageBps: bigint,
	maxSlippageNative: bigint,
): RejectionReason | null {
	if (record.order.kind !== OrderKind.SELL) return null;

	const gap = proposal.quoteBuyAmount - proposal.minBuyAmount;
	if (gap <= 0n) return null;

	if (gap * 10000n > proposal.quoteBuyAmount * maxSlippageBps) {
		return "ProposedSlippageOutrange";
	}

	if (gap * nativePrice > maxSlippageNative * NATIVE_PRICE_SCALE) {
		return "ProposedSlippageOutrange";
	}

	return null;
}

function checkFillOrKill(order: CowOrder, proposal: Proposal): RejectionReason | null {
	if (order.kind === OrderKind.SELL) {
		if (proposal.sellAmount !== order.sellAmount) {
			return "AmountMismatch";
		}
		// minBuyAmount must be at least the order's limit
		if (proposal.minBuyAmount < order.buyAmount) {
			return "AmountMismatch";
		}
	} else {
		// Buy orders: minBuyAmount must equal quoteBuyAmount
		if (proposal.minBuyAmount !== proposal.quoteBuyAmount) {
			return "AmountMismatch";
		}
		if (proposal.quoteBuyAmount !== order.buyAmount) {
			return "AmountMismatch";
		}
	}
	return null;
}

function checkPartialFill(order: CowOrder, proposal: Proposal): RejectionReason | null {
	if (order.kind === OrderKind.SELL) {
		if (proposal.sellAmount === 0n || proposal.sellAmount > order.sellAmount) {
			return "AmountMismatch";
		}
		// Limit price check uses quoteBuyAmount: proposal_maxBuy * order_sell >= proposal_sell * order_buy
		if (proposal.quoteBuyAmount * order.sellAmount < proposal.sellAmount * order.buyAmount) {
			return "AmountMismatch";
		}
		// minBuyAmount must also beat the scaled limit price
		if (proposal.minBuyAmount * order.sellAmount < proposal.sellAmount * order.buyAmount) {
			return "AmountMismatch";
		}
	} else {
		// Buy orders: minBuyAmount must equal quoteBuyAmount
		if (proposal.minBuyAmount !== proposal.quoteBuyAmount) {
			return "AmountMismatch";
		}
		if (proposal.quoteBuyAmount === 0n || proposal.quoteBuyAmount > order.buyAmount) {
			return "AmountMismatch";
		}
		if (proposal.sellAmount === 0n) {
			return "AmountMismatch";
		}
		// Limit price check: proposal_sell * order_buy <= proposal_maxBuy * order_sell
		if (proposal.sellAmount * order.buyAmount > proposal.quoteBuyAmount * order.sellAmount) {
			return "AmountMismatch";
		}
	}
	return null;
}
