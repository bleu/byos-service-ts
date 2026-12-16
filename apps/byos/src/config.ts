import { isSupportedEvmChain } from "@byos/common";
import { z } from "zod";
import type { RateLimitSettings } from "./infra/api/index.js";
import {
	DEFAULT_PROPOSAL_PAYLOAD_LIMITS,
	type ProposalPayloadLimits,
} from "./infra/api/proposal-limits.js";

const addressPattern = /^0x[0-9a-fA-F]{40}$/;

export const configSchema = z.object({
	/** Docker sets production for both production and staging deployments. */
	NODE_ENV: z.string().optional(),

	// Required
	DATABASE_URL: z.string(),
	REDIS_URL: z.string().default("redis://localhost:6379"),
	CHAIN_ID: z.coerce
		.number()
		.int()
		.refine(isSupportedEvmChain, "Must be an EVM chain supported by CoW Protocol"),
	/** TrampolineFactory address for this deployment. Required: BYOS needs it
	 * for EIP-712 domain construction even before an RPC is configured. */
	TRAMPOLINE_FACTORY: z.string().regex(addressPattern, "Must be a valid 0x-prefixed address"),

	// Listeners
	PUBLIC_ADDR_PORT: z.coerce.number().default(9585),
	INTERNAL_ADDR_PORT: z.coerce.number().default(9586),

	// Observability
	COW_EXPLORER_URL: z.string().url().default("https://explorer.cow.fi"),

	// Slack notifications
	SLACK_TOKEN: z.string().optional(),
	SLACK_CHANNEL: z.string().optional(),

	// Sub-solver forwarding
	SUBSOLVER_BEARER: z
		.string()
		.regex(/^[A-Za-z0-9._~+/-]+=*$/)
		.optional(),
	/** Comma-separated list of subsolver /solve endpoints to forward each auction to.
	 * Fire-and-forget: failures are logged at info level and never surface to the driver. */
	SUBSOLVERS_ENDPOINTS: z
		.string()
		.optional()
		.transform((v) => {
			if (!v) return [];
			return v
				.split(",")
				.map((u) => u.trim())
				.filter(Boolean);
		}),

	// Auth (required when NODE_ENV=production)
	SOLVE_BEARER_TOKEN: z.string().optional(),
	/** Comma-separated list of allowed sub-solver addresses (e.g. 0xabc...,0x123...).
	 * If absent or empty, all sub-solvers are admitted. */
	SUBSOLVER_WHITELIST: z
		.string()
		.optional()
		.transform((v) => {
			if (!v) return null;
			const addrs = v
				.split(",")
				.map((a) => a.trim().toLowerCase())
				.filter(Boolean);
			return addrs.length > 0 ? new Set(addrs) : null;
		}),

	// Chain connectivity
	RPC_URL: z.string(),
	/** Overrides the orderbook URL from `orderbookUrlFor`. Useful for barn/staging. */
	ORDERBOOK_URL: z.string().optional(),
	/** Escrow contract address for this deployment. Set once per chain by the
	 * operator who deployed the contract. */
	ESCROW_ADDRESS: z.string().regex(addressPattern, "Must be a valid 0x-prefixed address"),
	/** When set, used as the `from` address for simulation and skips the
	 * dummy-submitter state override — the address must already hold
	 * SUBMITTER_ROLE on the Escrow contract. Required when NODE_ENV=production. */
	SUBMITTER_ADDRESS: z
		.string()
		.regex(addressPattern, "Must be a valid 0x-prefixed address")
		.optional(),
	/** Optional override for local/custom FlashLoanRouter deployments. Otherwise
	 * resolved from CoW networks.json at startup, with the canonical address as fallback. */
	FLASH_LOAN_ROUTER: z
		.string()
		.regex(addressPattern, "Must be a valid 0x-prefixed address")
		.optional(),
	/** Overrides the settlement address from `settlementAddressFor`. */
	SETTLEMENT_ADDRESS: z
		.string()
		.regex(addressPattern, "Must be a valid 0x-prefixed address")
		.optional(),
	/** Minimum escrow collateral for this deployment, in wei. Defaults to 10^16
	 * (0.01 ETH-equivalent). Serves two roles:
	 * (1) Gate 1 floor: the sub-solver must hold at least this much escrow.
	 * (2) Per-proposal absolute penalty cap (c̄ from CIP-87): each proposal's
	 *     contribution to cumulative exposure is capped at this value, mirroring
	 *     the protocol's ~$20 USD absolute bound. Override with MIN_COLLATERAL when
	 *     deploying. */
	MIN_COLLATERAL: z
		.string()
		.regex(/^\d+$/, "Must be a decimal wei amount")
		.default("10000000000000000"),
	/** Fraction of each proposal's native sell value that counts toward the
	 * subsolver's cumulative penalty exposure, in basis points.
	 * Mirrors CIP-87's chain-specific ϕ parameter (e.g. 4 bps for uncorrelated
	 * pairs on Ethereum, 1 bps on BNB). One value per deployment — set via
	 * COLLATERAL_RATIO_BPS. Default: 4 bps. */
	COLLATERAL_RATIO_BPS: z.coerce.number().int().min(0).default(4),
	// Concurrency
	/** DB connection pool size. */
	VALIDATION_CONCURRENCY: z.coerce.number().int().min(3).default(50),

	// Proposal payload limits (bytes are decoded bytes for calldata).
	MAX_PROPOSAL_BODY_BYTES: z.coerce
		.number()
		.int()
		.positive()
		.max(Number.MAX_SAFE_INTEGER)
		.default(DEFAULT_PROPOSAL_PAYLOAD_LIMITS.bodyBytes),
	MAX_PROPOSAL_INTERACTIONS: z.coerce
		.number()
		.int()
		.positive()
		.max(Number.MAX_SAFE_INTEGER)
		.default(DEFAULT_PROPOSAL_PAYLOAD_LIMITS.interactions),
	MAX_INTERACTION_CALLDATA_BYTES: z.coerce
		.number()
		.int()
		.positive()
		.max(Number.MAX_SAFE_INTEGER)
		.default(DEFAULT_PROPOSAL_PAYLOAD_LIMITS.callDataBytes),
	MAX_PROPOSAL_CALLDATA_BYTES: z.coerce
		.number()
		.int()
		.positive()
		.max(Number.MAX_SAFE_INTEGER)
		.default(DEFAULT_PROPOSAL_PAYLOAD_LIMITS.totalCallDataBytes),
	MAX_PROPOSAL_U256_DIGITS: z.coerce
		.number()
		.int()
		.positive()
		.max(78)
		.default(DEFAULT_PROPOSAL_PAYLOAD_LIMITS.u256Digits),

	// Timing
	PENALTY_INTERVAL_SECS: z.coerce.number().default(12),
	RETENTION_SWEEP_INTERVAL_SECS: z.coerce.number().default(300),
	LOG_REDACTION_AFTER_SECS: z.coerce.number().default(604800), // 7 days
	MAX_PROPOSAL_LIFETIME_SECS: z.coerce.number().default(300),
	/** Average block duration in ms — used by the outcome worker to convert a
	 * wall-clock observation window to a block range. */
	BLOCK_DURATION_MS: z.coerce.number().int().positive().default(12000),
	/** How often the outcome worker runs, in seconds. */
	OUTCOME_WORKER_INTERVAL_SECS: z.coerce.number().int().positive().default(60),
	/** How many milliseconds before the driver-supplied deadline BYOS stops
	 * waiting for proposals and runs the selector. A small safety margin that
	 * accounts for serialisation and network round-trip back to the driver. */
	SELECTOR_BUFFER_MS: z.coerce.number().int().min(0).default(200),
	MIN_PROPOSAL_SCORE: z.string().default("0"),

	// Slippage protection (ADR-0019)
	/** Maximum allowed gap between minBuyAmount and quoteBuyAmount, in basis points. */
	MAX_PROPOSAL_SLIPPAGE_BPS: z.string().regex(/^\d+$/, "Must be a decimal integer").default("0"),
	/** Maximum allowed gap between minBuyAmount and quoteBuyAmount, in native token wei. */
	MAX_PROPOSAL_SLIPPAGE_NATIVE: z
		.string()
		.regex(/^\d+$/, "Must be a decimal wei amount")
		.default("0"),

	// Rate limiting (ADR-0015). All are operational tuning parameters —
	// the defaults are sized from the reference client's poll volume, not
	// from measured traffic. See COW-1265 before going public.
	//
	// Every count and duration here is an integer. Not cosmetic: these reach
	// BigInt() in the tier function and EXPIRE/SET EX/ZREMRANGEBYRANK in
	// Redis, all of which reject a fractional value at runtime rather than
	// at startup.
	RATE_LIMIT_WINDOW_SECS: z.coerce.number().int().positive().default(60),
	/** Loose in-app backstop behind the Cloudflare edge limit. */
	RATE_LIMIT_IP_PER_WINDOW: z.coerce.number().int().positive().default(6000),
	/** Escrow wei that buys one unit of throughput. Never derived from
	 * MIN_COLLATERAL, which may legitimately be "0". */
	RATE_UNIT_WEI: z
		.string()
		.regex(/^\d+$/, "Must be a decimal wei amount")
		.refine((v) => BigInt(v) > 0n, "Must be greater than zero")
		.default("100000000000000000"),
	RATE_PER_UNIT: z.coerce.number().int().positive().default(300),
	RATE_MIN_PER_WINDOW: z.coerce.number().int().positive().default(120),
	RATE_MAX_PER_WINDOW: z.coerce.number().int().positive().default(3000),

	// Request-path escrow balance cache
	BALANCE_REFRESH_INTERVAL_SECS: z.coerce.number().int().positive().default(60),
	BALANCE_EVICTION_SECS: z.coerce.number().int().positive().default(3600),
	BALANCE_NEGATIVE_TTL_SECS: z.coerce.number().int().positive().default(600),
	/**
	 * Cap on the refresh set. Load-bearing on RPC cost, not just memory: a tick
	 * makes `ceil(cap / BALANCE_REFRESH_BATCH_SIZE)` multicalls back to back, so
	 * at 10000/50 that is 200 requests per tick. Raising it past roughly
	 * `BALANCE_REFRESH_INTERVAL_SECS / per-request latency * batch size` means
	 * the tick cannot finish inside its own interval.
	 */
	BALANCE_ACTIVE_SET_MAX: z.coerce.number().int().positive().default(10_000),
	BALANCE_REFRESH_BATCH_SIZE: z.coerce.number().int().positive().default(50),

	// Operator (Track A penalty loop)
	OPERATOR_PRIVATE_KEY: z.string(),

	// Logging
	LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal"]).default("info"),
	JSON_LOGS: z
		.string()
		.transform((v) => v === "true")
		.default("false"),
});

const refinedConfigSchema = configSchema.superRefine((cfg, ctx) => {
	for (const field of ["MAX_PROPOSAL_SLIPPAGE_BPS", "MAX_PROPOSAL_SLIPPAGE_NATIVE"] as const) {
		if (BigInt(cfg[field]) !== 0n)
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: [field],
				message: "must be zero for the v1 slippage policy",
			});
	}

	if (cfg.NODE_ENV === "production") {
		if (!cfg.SOLVE_BEARER_TOKEN?.trim()) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["SOLVE_BEARER_TOKEN"],
				message: "must be nonblank when NODE_ENV is production",
			});
		}
		if (!cfg.SUBMITTER_ADDRESS) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["SUBMITTER_ADDRESS"],
				message: "required when NODE_ENV is production",
			});
		}
	}

	if (cfg.SUBSOLVERS_ENDPOINTS.length > 0 && !cfg.SUBSOLVER_BEARER) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			path: ["SUBSOLVER_BEARER"],
			message: "required when SUBSOLVERS_ENDPOINTS is configured",
		});
	}
	if (cfg.RATE_MIN_PER_WINDOW > cfg.RATE_MAX_PER_WINDOW) {
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			path: ["RATE_MIN_PER_WINDOW"],
			message: "must not exceed RATE_MAX_PER_WINDOW",
		});
	}
});

export type Config = z.infer<typeof configSchema>;

export function parseConfig(env: Record<string, string | undefined> = process.env): Config {
	const result = refinedConfigSchema.safeParse(env);
	if (!result.success) {
		const errors = result.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
		throw new Error(`Invalid configuration:\n${errors}`);
	}
	return result.data;
}

export function safeConfigForLogging(config: Config): Record<string, unknown> {
	return {
		...config,
		DATABASE_URL: "<redacted>",
		REDIS_URL: "<redacted>",
		RPC_URL: config.RPC_URL ? "<redacted>" : undefined,
		SUBSOLVER_BEARER: config.SUBSOLVER_BEARER ? "<redacted>" : undefined,
		SOLVE_BEARER_TOKEN: config.SOLVE_BEARER_TOKEN ? "<redacted>" : undefined,
		OPERATOR_PRIVATE_KEY: config.OPERATOR_PRIVATE_KEY ? "<redacted>" : undefined,
		SLACK_TOKEN: config.SLACK_TOKEN ? "<redacted>" : undefined,
	};
}

/**
 * Rate limit settings from config. The schema above owns every number, so the
 * app and the tests read them from one place rather than each keeping a copy —
 * a second copy in `infra/api/index.ts` drifted from this one within a single
 * PR, on `floorWei`.
 *
 * `floorWei` is not a config field: it is the resolved collateral floor, which
 * comes from the chain unless MIN_COLLATERAL overrides it.
 */
export function rateLimitsFromConfig(config: Config, floorWei: bigint): RateLimitSettings {
	return {
		windowSecs: config.RATE_LIMIT_WINDOW_SECS,
		ipPerWindow: config.RATE_LIMIT_IP_PER_WINDOW,
		tier: {
			rateUnitWei: BigInt(config.RATE_UNIT_WEI),
			ratePerUnit: config.RATE_PER_UNIT,
			minRate: config.RATE_MIN_PER_WINDOW,
			maxRate: config.RATE_MAX_PER_WINDOW,
		},
		floorWei,
	};
}

export function proposalLimitsFromConfig(config: Config): ProposalPayloadLimits {
	return {
		bodyBytes: config.MAX_PROPOSAL_BODY_BYTES,
		interactions: config.MAX_PROPOSAL_INTERACTIONS,
		callDataBytes: config.MAX_INTERACTION_CALLDATA_BYTES,
		totalCallDataBytes: config.MAX_PROPOSAL_CALLDATA_BYTES,
		u256Digits: config.MAX_PROPOSAL_U256_DIGITS,
	};
}
