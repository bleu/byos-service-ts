export const DEFAULT_SIGNIFICANT_NATIVE_TOKEN_WEI = 10n ** 18n;

type Address = `0x${string}`;
type ContractInteraction = { target: Address; value: bigint; callData: `0x${string}` };

/** An order candidate normalized by the shared polling pipeline. */
export interface CandidateOrder {
	uid: string;
	chainId: number;
	sellToken: Address;
	buyToken: Address;
	remainingSell: bigint;
	scaledLimitBuy: bigint;
	/** Remaining sell amount valued in native wei using auction reference prices. */
	nativeSellValue?: bigint;
}

/** A route a provider has quoted but not yet signed or submitted. */
export interface ProviderRoute {
	/** Measured execute-body budget; discovery uses a bounded provisional budget. */
	gasLimit?: bigint;
	quoteBuyAmount: bigint;
	/** Advertised output before slippage, used only to shortlist routes. */
	expectedBuyAmount?: bigint;
	minBuyAmount: bigint;
	interactions: ContractInteraction[];
}

/**
 * Provider boundary for the reusable sub-solver pipeline. Implementations may
 * fail an individual order without interrupting the rest of a polling batch.
 */
export interface RouteProvider {
	readonly name: string;
	/** Streams provider-selected alternatives without a batch barrier. */
	streamRoutes?(
		order: CandidateOrder,
		onRoute: (route: ProviderRoute) => Promise<void>,
	): Promise<void>;
	quote(order: CandidateOrder): Promise<ProviderRoute | null>;
	/** Independently executable alternatives for the same order. */
	quoteMany?(order: CandidateOrder): Promise<ProviderRoute[]>;
}

export interface QuoteResult {
	order: CandidateOrder;
	route: ProviderRoute | null;
	error?: unknown;
}

/**
 * Quotes independent orders with bounded all-settled concurrency and hands each
 * order's results to `onResult` as soon as that order is quoted, so a slow
 * order never holds back the submission of routes that are already ready.
 * Provider failures are deliberately isolated: one bad order cannot suppress
 * an otherwise valid batch.
 */
export async function streamQuotes(
	provider: RouteProvider,
	orders: readonly CandidateOrder[],
	onResult: (result: QuoteResult) => Promise<void>,
	concurrency = 32,
	significantNativeTokenWei = DEFAULT_SIGNIFICANT_NATIVE_TOKEN_WEI,
): Promise<void> {
	if (!Number.isInteger(concurrency) || concurrency < 1) {
		throw new Error("quote concurrency must be a positive integer");
	}
	if (significantNativeTokenWei < 0n)
		throw new Error("Significant native-token threshold cannot be negative");
	let cursor = 0;
	const worker = async () => {
		while (true) {
			const order = orders[cursor++];
			if (!order) return;
			if (provider.streamRoutes) {
				let emitted = false;
				try {
					await provider.streamRoutes(order, async (route) => {
						emitted = true;
						await onResult({ order, route });
					});
					if (!emitted) await onResult({ order, route: null });
				} catch (error) {
					await onResult({ order, route: null, error });
				}
				continue;
			}
			let results: QuoteResult[];
			try {
				const routes =
					provider.quoteMany && (order.nativeSellValue ?? 0n) > significantNativeTokenWei
						? await provider.quoteMany(order)
						: [await provider.quote(order)];
				results = routes.some((route) => route !== null)
					? routes
							.filter((route): route is ProviderRoute => route !== null)
							.sort((a, b) => {
								const left = a.expectedBuyAmount ?? a.quoteBuyAmount;
								const right = b.expectedBuyAmount ?? b.quoteBuyAmount;
								return left === right ? 0 : left > right ? -1 : 1;
							})
							.slice(0, 3)
							.map((route) => ({ order, route }))
					: [{ order, route: null }];
			} catch (error) {
				results = [{ order, route: null, error }];
			}
			for (const result of results) await onResult(result);
		}
	};
	await Promise.all(Array.from({ length: Math.min(concurrency, orders.length) }, worker));
}

/** Collects every result, in input order, for consumers that need the full batch. */
export async function quoteBatch(
	provider: RouteProvider,
	orders: readonly CandidateOrder[],
	concurrency = 32,
	significantNativeTokenWei = DEFAULT_SIGNIFICANT_NATIVE_TOKEN_WEI,
): Promise<QuoteResult[]> {
	const results = new Map<CandidateOrder, QuoteResult[]>();
	await streamQuotes(
		provider,
		orders,
		async (result) => {
			const group = results.get(result.order) ?? [];
			group.push(result);
			results.set(result.order, group);
		},
		concurrency,
		significantNativeTokenWei,
	);
	return orders.flatMap((order) => results.get(order) ?? []);
}
