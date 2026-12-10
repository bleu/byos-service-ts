import { BUY_ETH_ADDRESS } from "@byos/common";
import {
	type BuyTokenSweep,
	type CandidateOrder,
	encodeBuyTokenSweep,
	type RouteProvider,
} from "@byos/subsolver-core";
import {
	type Address,
	encodeFunctionData,
	erc20Abi,
	formatUnits,
	isAddress,
	maxUint256,
	zeroAddress,
} from "viem";
import { base } from "viem/chains";
import { z } from "zod";
import { aggregatorBatchRouterAbi } from "./abis/aggregator-batch-router.js";

export const FRONTIER_VAULT = "0xFF00009C1A83Ec25434522ef355b99e9a70000FF" as const;
export const FRONTIER_BATCH_ROUTER = "0x143326662A8D4F1dB8bf96f71163183954947430" as const;
const BPS = 10_000n;
const nativeMarker = BUY_ETH_ADDRESS.toLowerCase();

const address = z
	.string()
	.refine((value) => isAddress(value, { strict: false }) && value.toLowerCase() !== zeroAddress)
	.transform((value) => value.toLowerCase() as Address);
const amount = z
	.string()
	.regex(/^\d{1,78}$/)
	.transform(BigInt)
	.refine((value) => value <= maxUint256);
const responseSchema = z.object({
	errors: z.array(z.unknown()).optional(),
	data: z
		.object({
			sorGetSwapPaths: z
				.object({
					protocolVersion: z.number().int(),
					swapAmountRaw: amount,
					returnAmountRaw: amount,
					tokenIn: address.or(z.literal("")),
					tokenOut: address.or(z.literal("")),
					swaps: z.array(z.object({ userData: z.string() })),
					paths: z.array(
						z.object({
							protocolVersion: z.number().int(),
							inputAmountRaw: amount,
							outputAmountRaw: amount,
							pools: z.array(address).min(1),
							isBuffer: z.array(z.boolean()),
							tokens: z.array(z.object({ address })),
						}),
					),
				})
				.nullable(),
		})
		.optional(),
});

const query = `
	query FrontierSwapPaths(
		$chain: GqlChain!,
		$swapAmount: AmountHumanReadable!,
		$swapType: GqlSorSwapType!,
		$tokenIn: String!,
		$tokenOut: String!
	) {
		sorGetSwapPaths(
			chain: $chain, swapAmount: $swapAmount, swapType: $swapType,
			tokenIn: $tokenIn, tokenOut: $tokenOut
		) {
			protocolVersion swapAmountRaw returnAmountRaw tokenIn tokenOut
			swaps { userData }
			paths {
				protocolVersion inputAmountRaw outputAmountRaw pools isBuffer tokens { address }
			}
		}
	}
`;

interface FrontierProviderOptions {
	endpoint: string;
	timeoutMs: number;
	slippageBps: number;
	proposalTtlSeconds: number;
	trampoline: Address;
	settlement: Address;
	sweep: BuyTokenSweep;
	readDecimals: (token: Address) => Promise<number>;
}

export function createFrontierProvider(options: FrontierProviderOptions): RouteProvider {
	const decimalsByToken = new Map<Address, Promise<number>>();
	const protectedBps = BPS - BigInt(options.slippageBps);

	function tokenDecimals(token: Address): Promise<number> {
		const cached = decimalsByToken.get(token);
		if (cached) return cached;
		const pending = options.readDecimals(token).catch((error: unknown) => {
			decimalsByToken.delete(token);
			throw error;
		});
		decimalsByToken.set(token, pending);
		return pending;
	}

	async function quote(order: CandidateOrder) {
		const tokenIn = order.sellToken.toLowerCase() as Address;
		const tokenOut = order.buyToken.toLowerCase() as Address;
		if (
			order.chainId !== base.id ||
			order.remainingSell <= 0n ||
			tokenIn === tokenOut ||
			[tokenIn, tokenOut].some((token) => token === nativeMarker || token === zeroAddress)
		)
			return null;

		const decimals = await tokenDecimals(tokenIn);
		const response = await fetch(options.endpoint, {
			method: "POST",
			headers: { "content-type": "application/json" },
			signal: AbortSignal.timeout(options.timeoutMs),
			body: JSON.stringify({
				query,
				variables: {
					chain: "BASE",
					swapType: "EXACT_IN",
					swapAmount: formatUnits(order.remainingSell, decimals),
					tokenIn,
					tokenOut,
				},
			}),
		});
		if (!response.ok) throw new Error(`Frontier GraphQL returned HTTP ${response.status}`);
		const result = responseSchema.safeParse(await response.json());
		if (!result.success || result.data.errors?.length || !result.data.data) {
			throw new Error("Frontier GraphQL returned an invalid quote response");
		}
		const swap = result.data.data.sorGetSwapPaths;
		if (!swap || swap.paths.length === 0) return null;
		if (
			swap.protocolVersion !== 3 ||
			swap.tokenIn !== tokenIn ||
			swap.tokenOut !== tokenOut ||
			swap.swapAmountRaw !== order.remainingSell ||
			swap.swaps.some(({ userData }) => userData !== "0x")
		)
			throw new Error("Frontier quote does not match the requested V3 exact-in swap");

		let input = 0n;
		let output = 0n;
		let minBuyAmount = 0n;
		const paths = swap.paths.map((path) => {
			if (
				path.protocolVersion !== 3 ||
				path.inputAmountRaw === 0n ||
				path.outputAmountRaw === 0n ||
				path.tokens.length !== path.pools.length + 1 ||
				path.isBuffer.length !== path.pools.length ||
				path.tokens[0]?.address !== tokenIn ||
				path.tokens.at(-1)?.address !== tokenOut ||
				path.tokens.some(({ address }) => address === nativeMarker) ||
				path.pools.some((pool) => pool === nativeMarker)
			)
				throw new Error("Frontier quote contains an invalid V3 path");

			const minAmountOut = (path.outputAmountRaw * protectedBps) / BPS;
			input += path.inputAmountRaw;
			output += path.outputAmountRaw;
			minBuyAmount += minAmountOut;
			const steps = path.pools.map((pool, index) => {
				const tokenOut = path.tokens[index + 1]?.address;
				const isBuffer = path.isBuffer[index];
				if (!tokenOut || isBuffer === undefined) throw new Error("Incomplete Frontier path step");
				return { pool, tokenOut, isBuffer };
			});
			return { tokenIn, steps, exactAmountIn: path.inputAmountRaw, minAmountOut };
		});
		if (input !== swap.swapAmountRaw || output !== swap.returnAmountRaw) {
			throw new Error("Frontier split-path amounts do not match the quoted totals");
		}
		if (minBuyAmount === 0n || minBuyAmount < order.scaledLimitBuy) return null;

		const validUntil = BigInt(Math.floor(Date.now() / 1000) + options.proposalTtlSeconds);
		return {
			validUntil,
			expectedBuyAmount: output,
			minBuyAmount,
			quoteBuyAmount: minBuyAmount,
			interactions: [
				// The Vault credits prepayment by balance delta. The Trampoline reverts the
				// entire route if the subsequent swap or output sweep fails.
				{
					target: tokenIn,
					value: 0n,
					callData: encodeFunctionData({
						abi: erc20Abi,
						functionName: "transfer",
						args: [FRONTIER_VAULT, input],
					}),
				},
				{
					target: FRONTIER_BATCH_ROUTER,
					value: 0n,
					callData: encodeFunctionData({
						abi: aggregatorBatchRouterAbi,
						functionName: "swapExactIn",
						args: [paths, validUntil, "0x"],
					}),
				},
				...encodeBuyTokenSweep(options.sweep, tokenOut, options.trampoline, options.settlement),
			],
		};
	}

	return { name: "frontier", quote };
}
