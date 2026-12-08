import {
	DEFAULT_CORRELATED_SLIPPAGE_BPS,
	DEFAULT_SIGNIFICANT_NATIVE_TOKEN_WEI,
} from "@byos/subsolver-core";
import { type Address, isAddress, zeroAddress } from "viem";
import { z } from "zod";

const addressSchema = z.string().refine(isAddress, { message: "must be a valid address" });

const envSchema = z.object({
	SIMULATION_CONCURRENCY: z.coerce.number().int().positive().default(32),
	SIGNIFICANT_NATIVE_TOKEN_WEI: z
		.string()
		.regex(/^\d+$/, "Must be a nonnegative decimal wei amount")
		.default(DEFAULT_SIGNIFICANT_NATIVE_TOKEN_WEI.toString())
		.transform(BigInt),
	DISCOVERY_URL: z.string().optional(),
	DISCOVERY_METHOD: z.enum(["orderbook", "aws", "solve"]),
	BYOS_URL: z.string(),
	RPC_URL: z.string(),
	SUBSOLVER_PRIVATE_KEY: z.string(),
	CHAIN_ID: z.coerce.number().int().positive(),
	TRAMPOLINE_FACTORY: addressSchema,
	BINANCE_API_KEY: z.string(),
	BINANCE_SECRET_KEY: z.string(),
	GPV2_SETTLEMENT: addressSchema,
	SHOULD_SWEEP_BUY_TOKENS: z.enum(["true", "false"]).default("true"),
	WEIROLL_CONTRACT: addressSchema
		.refine((value) => value !== zeroAddress, {
			message: "must not be the zero address",
		})
		.optional(),
	BINANCE_SLIPPAGE_BPS: z.coerce.number().int().min(0).max(10_000).default(50),
	CORRELATED_SLIPPAGE_BPS: z.coerce
		.number()
		.int()
		.min(0)
		.max(10_000)
		.default(DEFAULT_CORRELATED_SLIPPAGE_BPS),
	BINANCE_QUOTE_CONCURRENCY: z.coerce.number().int().positive().default(32),
	BYOS_REQUESTS_PER_MINUTE: z.coerce.number().int().positive().default(100),
	BYOS_READ_RESERVE: z.coerce.number().int().nonnegative().default(10),
	PROPOSAL_REFRESH_INTERVAL_SECONDS: z.coerce.number().int().positive().default(15),
	PROPOSAL_TTL_SECONDS: z.coerce.number().int().positive().default(60),
	POLL_INTERVAL_SECONDS: z.coerce.number().int().nonnegative().default(2),
	CLOSE_TO_EXECUTION_TOP_N: z.coerce.number().int().positive().default(20),
	SUBSOLVER_BEARER: z
		.string()
		.regex(/^[A-Za-z0-9._~+/-]+=*$/)
		.optional(),
	SOLVE_PORT: z.coerce.number().int().positive().default(3001),
	JSON_LOGS: z.enum(["true", "false"]).optional(),
	LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
});

interface BaseConfig {
	simulationConcurrency: number;
	significantNativeTokenWei: bigint;
	solvePort: number;
	discoveryUrl: string;
	byosUrl: string;
	rpcUrl: string;
	privateKey: `0x${string}`;
	logLevel: string;
	jsonLogs: boolean;
	chainId: number;
	trampolineFactory: Address;
	binanceApiKey: string;
	binanceSecretKey: string;
	gpv2Settlement: Address;
	shouldSweepBuyTokens: boolean;
	weirollContract?: Address;
	binanceSlippageBps: number;
	correlatedSlippageBps: number;
	binanceQuoteConcurrency: number;
	byosRequestsPerMinute: number;
	byosReadReserve: number;
	proposalRefreshIntervalSeconds: number;
	proposalTtlSeconds: number;
	pollIntervalSeconds: number;
	closeToExecutionTopN: number;
}

export type Config =
	| (BaseConfig & { discoveryMethod: "orderbook" })
	| (BaseConfig & { discoveryMethod: "aws" })
	| (BaseConfig & { discoveryMethod: "solve"; subsolverBearer: string });

export function parseConfig(env: Record<string, string | undefined> = process.env): Config {
	const result = envSchema.safeParse(env);
	if (!result.success) {
		const errors = result.error.issues
			.map((issue) => `  ${issue.path.join(".")}: ${issue.message}`)
			.join("\n");
		throw new Error(`Invalid configuration:\n${errors}`);
	}
	if (result.data.BYOS_READ_RESERVE >= result.data.BYOS_REQUESTS_PER_MINUTE) {
		throw new Error("BYOS_READ_RESERVE must be lower than BYOS_REQUESTS_PER_MINUTE");
	}
	if (result.data.DISCOVERY_METHOD !== "solve" && !result.data.DISCOVERY_URL) {
		throw new Error("DISCOVERY_URL is required for orderbook and aws discovery methods");
	}
	if (result.data.SHOULD_SWEEP_BUY_TOKENS === "true" && !result.data.WEIROLL_CONTRACT) {
		throw new Error("WEIROLL_CONTRACT is required when SHOULD_SWEEP_BUY_TOKENS=true (the default)");
	}
	const base = {
		simulationConcurrency: result.data.SIMULATION_CONCURRENCY,
		significantNativeTokenWei: result.data.SIGNIFICANT_NATIVE_TOKEN_WEI,
		solvePort: result.data.SOLVE_PORT,
		discoveryUrl: result.data.DISCOVERY_URL ?? "",
		byosUrl: result.data.BYOS_URL,
		rpcUrl: result.data.RPC_URL,
		privateKey: result.data.SUBSOLVER_PRIVATE_KEY as `0x${string}`,
		logLevel: result.data.LOG_LEVEL,
		jsonLogs:
			result.data.JSON_LOGS === "true" ||
			(result.data.JSON_LOGS === undefined && env.NODE_ENV === "production"),
		chainId: result.data.CHAIN_ID,
		trampolineFactory: result.data.TRAMPOLINE_FACTORY as Address,
		binanceApiKey: result.data.BINANCE_API_KEY,
		binanceSecretKey: result.data.BINANCE_SECRET_KEY,
		gpv2Settlement: result.data.GPV2_SETTLEMENT as Address,
		shouldSweepBuyTokens: result.data.SHOULD_SWEEP_BUY_TOKENS === "true",
		weirollContract: result.data.WEIROLL_CONTRACT as Address | undefined,
		binanceSlippageBps: result.data.BINANCE_SLIPPAGE_BPS,
		correlatedSlippageBps: result.data.CORRELATED_SLIPPAGE_BPS,
		binanceQuoteConcurrency: result.data.BINANCE_QUOTE_CONCURRENCY,
		byosRequestsPerMinute: result.data.BYOS_REQUESTS_PER_MINUTE,
		byosReadReserve: result.data.BYOS_READ_RESERVE,
		proposalRefreshIntervalSeconds: result.data.PROPOSAL_REFRESH_INTERVAL_SECONDS,
		proposalTtlSeconds: result.data.PROPOSAL_TTL_SECONDS,
		pollIntervalSeconds: result.data.POLL_INTERVAL_SECONDS,
		closeToExecutionTopN: result.data.CLOSE_TO_EXECUTION_TOP_N,
	};
	if (result.data.DISCOVERY_METHOD === "aws") {
		return { ...base, discoveryMethod: "aws" as const };
	}
	if (result.data.DISCOVERY_METHOD === "solve") {
		if (!result.data.SUBSOLVER_BEARER)
			throw new Error("SUBSOLVER_BEARER is required for solve discovery");
		return {
			...base,
			discoveryMethod: "solve" as const,
			subsolverBearer: result.data.SUBSOLVER_BEARER,
		};
	}
	return { ...base, discoveryMethod: "orderbook" as const };
}
