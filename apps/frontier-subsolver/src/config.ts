import { settlementAddressFor } from "@byos/common";
import { isAddress, zeroAddress } from "viem";
import { base } from "viem/chains";
import { z } from "zod";

const address = z
	.string()
	.refine(isAddress, "must be a valid address")
	.refine((value) => value !== zeroAddress, "must not be the zero address");
const positiveInt = z.coerce.number().int().positive();
const httpUrl = z
	.string()
	.url()
	.regex(/^https?:\/\//, "must be an HTTP(S) URL");

const envSchema = z.object({
	CHAIN_ID: z.coerce.number().pipe(z.literal(base.id)).default(base.id),
	DISCOVERY_METHOD: z.enum(["orderbook", "aws", "solve"]),
	DISCOVERY_URL: httpUrl.optional(),
	SUBSOLVER_BEARER: z
		.string()
		.regex(/^[A-Za-z0-9._~+/-]+=*$/)
		.optional(),
	SOLVE_PORT: positiveInt.max(65535).default(3001),
	BYOS_URL: httpUrl,
	RPC_URL: httpUrl,
	SUBSOLVER_PRIVATE_KEY: z.string().regex(/^0x[0-9a-fA-F]{64}$/),
	TRAMPOLINE_FACTORY: address,
	GPV2_SETTLEMENT: address.default(settlementAddressFor(base.id)),
	WEIROLL_CONTRACT: address.default("0xF75584eF6673aD213a685a1B58Cc0330B8eA22Cf"),
	FRONTIER_GRAPHQL_URL: httpUrl.default("https://api.frontier.fi/graphql"),
	FRONTIER_TIMEOUT_MS: positiveInt.max(2_147_483_647).default(5_000),
	FRONTIER_SLIPPAGE_BPS: z.coerce.number().int().min(0).max(9_999).default(50),
	FRONTIER_QUOTE_CONCURRENCY: positiveInt.default(8),
	SIMULATION_CONCURRENCY: positiveInt.default(32),
	BYOS_REQUESTS_PER_MINUTE: positiveInt.default(100),
	BYOS_READ_RESERVE: z.coerce.number().int().nonnegative().default(10),
	PROPOSAL_REFRESH_INTERVAL_SECONDS: positiveInt.default(15),
	PROPOSAL_TTL_SECONDS: positiveInt.default(60),
	POLL_INTERVAL_SECONDS: positiveInt.default(2),
	CLOSE_TO_EXECUTION_TOP_N: positiveInt.default(20),
	JSON_LOGS: z.enum(["true", "false"]).optional(),
	LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
});

export function parseConfig(env: Record<string, string | undefined> = process.env) {
	const parsed = envSchema.safeParse(env);
	if (!parsed.success) {
		const errors = parsed.error.issues.map(
			({ path, message }) => `  ${path.join(".")}: ${message}`,
		);
		throw new Error(`Invalid configuration:\n${errors.join("\n")}`);
	}
	const value = parsed.data;
	if (value.BYOS_READ_RESERVE >= value.BYOS_REQUESTS_PER_MINUTE) {
		throw new Error("BYOS_READ_RESERVE must be lower than BYOS_REQUESTS_PER_MINUTE");
	}
	const config = {
		chainId: value.CHAIN_ID,
		solvePort: value.SOLVE_PORT,
		byosUrl: value.BYOS_URL,
		rpcUrl: value.RPC_URL,
		privateKey: value.SUBSOLVER_PRIVATE_KEY as `0x${string}`,
		trampolineFactory: value.TRAMPOLINE_FACTORY,
		settlement: value.GPV2_SETTLEMENT,
		weirollRouter: value.WEIROLL_CONTRACT,
		frontierUrl: value.FRONTIER_GRAPHQL_URL,
		timeoutMs: value.FRONTIER_TIMEOUT_MS,
		slippageBps: value.FRONTIER_SLIPPAGE_BPS,
		quoteConcurrency: value.FRONTIER_QUOTE_CONCURRENCY,
		simulationConcurrency: value.SIMULATION_CONCURRENCY,
		byosRequestsPerMinute: value.BYOS_REQUESTS_PER_MINUTE,
		byosReadReserve: value.BYOS_READ_RESERVE,
		proposalRefreshIntervalSeconds: value.PROPOSAL_REFRESH_INTERVAL_SECONDS,
		proposalTtlSeconds: value.PROPOSAL_TTL_SECONDS,
		pollIntervalSeconds: value.POLL_INTERVAL_SECONDS,
		closeToExecutionTopN: value.CLOSE_TO_EXECUTION_TOP_N,
		jsonLogs:
			value.JSON_LOGS === "true" ||
			(value.JSON_LOGS === undefined && env.NODE_ENV === "production"),
		logLevel: value.LOG_LEVEL,
	};
	if (value.DISCOVERY_METHOD === "solve") {
		if (!value.SUBSOLVER_BEARER)
			throw new Error("SUBSOLVER_BEARER is required for solve discovery");
		return {
			...config,
			discoveryMethod: value.DISCOVERY_METHOD,
			subsolverBearer: value.SUBSOLVER_BEARER,
		};
	}
	if (!value.DISCOVERY_URL)
		throw new Error("DISCOVERY_URL is required for orderbook and aws discovery");
	return { ...config, discoveryMethod: value.DISCOVERY_METHOD, discoveryUrl: value.DISCOVERY_URL };
}
