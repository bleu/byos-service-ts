import type { SettlementInteraction } from "@byos/common";
import type { Address, Hex } from "viem";
import { parseEther } from "viem";
import { simulationContext } from "./route-bidder.js";

export interface OrderbookOrder {
	uid: Hex;
	preInteractions?: SettlementInteraction[];
	postInteractions?: SettlementInteraction[];
	requiresWrapper?: boolean;
	sellToken: Address;
	buyToken: Address;
	sellAmount: bigint;
	buyAmount: bigint;
	kind: "sell" | "buy";
	fullSellAmount: bigint;
	fullBuyAmount: bigint;
	/** Limit-price heuristic in native-token units, for quote prioritization. */
	estimatedNativeSurplus: bigint;
	nativeBuyValue: bigint;
	nativeSellValue: bigint;
	/** Unix seconds; set by AWS client, undefined for others. */
	createdAt?: number;
}

interface AuctionOrderDto {
	preInteractions?: { target: string; value: string; callData: string }[];
	postInteractions?: { target: string; value: string; callData: string }[];
	flashloanHint?: unknown;
	wrappers?: unknown[];
	uid: string;
	sellToken: string;
	buyToken: string;
	sellAmount: string;
	buyAmount: string;
	fullSellAmount?: string;
	fullBuyAmount?: string;
	kind: string;
	sellTokenBalance: string;
	buyTokenBalance: string;
	created?: number;
}

export interface AuctionDto {
	prices?: Record<string, string>;
	orders: AuctionOrderDto[];
	tokens?: Record<string, { referencePrice?: string | null }>;
}

const NATIVE_PRICE_SCALE = parseEther("1");

function nativeValue(amount: bigint, referencePrice: string | null | undefined): bigint {
	return referencePrice ? (amount * BigInt(referencePrice)) / NATIVE_PRICE_SCALE : 0n;
}

export function toOrderbookOrders(auction: AuctionDto): OrderbookOrder[] {
	return auction.orders
		.filter((order) => order.sellTokenBalance === "erc20" && order.buyTokenBalance === "erc20")
		.map((order) => {
			const nativeBuyValue = nativeValue(
				BigInt(order.buyAmount),
				auction.tokens?.[order.buyToken]?.referencePrice ?? auction.prices?.[order.buyToken],
			);
			const nativeSellValue = nativeValue(
				BigInt(order.sellAmount),
				auction.tokens?.[order.sellToken]?.referencePrice ?? auction.prices?.[order.sellToken],
			);
			return {
				uid: order.uid as Hex,
				...simulationContext(order),
				sellToken: order.sellToken as Address,
				buyToken: order.buyToken as Address,
				sellAmount: BigInt(order.sellAmount),
				buyAmount: BigInt(order.buyAmount),
				fullSellAmount: BigInt(order.fullSellAmount ?? order.sellAmount),
				fullBuyAmount: BigInt(order.fullBuyAmount ?? order.buyAmount),
				estimatedNativeSurplus: nativeBuyValue - nativeSellValue,
				nativeBuyValue,
				nativeSellValue,
				createdAt: order.created,
				kind: order.kind as "sell" | "buy",
			};
		});
}

/** Reusable CoW auction polling client, normalized at the wire boundary. */
export class OrderbookClient {
	private readonly baseUrl: string;

	constructor(baseUrl: string) {
		this.baseUrl = baseUrl.replace(/\/+$/, "");
	}

	async solvableOrders(): Promise<OrderbookOrder[]> {
		const response = await fetch(`${this.baseUrl}/api/v1/auction`);
		if (!response.ok) throw new Error(`orderbook ${response.status}: ${await response.text()}`);
		return toOrderbookOrders((await response.json()) as AuctionDto);
	}
}
