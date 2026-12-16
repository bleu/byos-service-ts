import type { Eip1271Verifier } from "@byos/common";
import { Hono } from "hono";
import type { Logger } from "pino";
import type { Address } from "viem";
import type { Db } from "../../db/index.js";
import type { AuditEvent } from "../../domain/audit.js";
import type { BalanceCache } from "../../domain/balance-cache.js";
import { unknownBalances } from "../../domain/balance-cache.js";
import type { RateLimiter, TierParams } from "../../domain/rate-limit.js";
import { allowAll } from "../../domain/rate-limit.js";
import type { TokenAllowlist } from "../../domain/token-allowlist.js";
import type { ValidateProposal } from "../../domain/validator.js";
import type { CandidateStore } from "../candidate-store.js";
import { errorHandler } from "./error.js";
import { bearerAuth, ipRateLimit } from "./middleware.js";
import { createNotifyRoute } from "./notify.js";
import type { ProposalPayloadLimits } from "./proposal-limits.js";
import { createPublicRoutes } from "./routes.js";
import { createSolveRoute } from "./solve.js";

/** Rate-limit knobs, all operational tuning parameters (ADR-0015). */
export interface RateLimitSettings {
	windowSecs: number;
	ipPerWindow: number;
	tier: TierParams;
	/** Escrow floor below which a known signer is rejected synchronously. */
	floorWei: bigint;
}

export interface AppContext {
	db: Db;
	chainId: number;
	trampolineFactory: Address;
	maxProposalLifetimeSecs: number;
	cL: bigint;
	collateralRatioBps?: bigint;
	validator: ValidateProposal;
	candidateStore: CandidateStore;
	/** Production supplies the shared snapshot; isolated test apps may omit it. */
	tokenAllowlist?: TokenAllowlist;
	solveBearerToken?: string;
	selectorBufferMs?: number;
	onAuditEvent: (event: AuditEvent) => void;
	logger?: Logger;
	/** Subsolver /solve endpoints to forward each auction to (fire-and-forget). */
	subsolvingEndpoints?: string[];
	subsolverBearer?: string;
}

/**
 * What the public listener needs on top of the shared context. The internal
 * listener is driver-facing and never rate limited, so it does not carry these.
 */
export interface PublicAppContext extends AppContext {
	proposalLimits?: ProposalPayloadLimits;
	/** Defaults to the allowAll stub, so tests need no Redis. */
	rateLimiter?: RateLimiter;
	/** Defaults to the unknownBalances stub, admitting everyone at the
	 * lowest tier. */
	balances?: BalanceCache;
	/**
	 * Required rather than defaulted. The Zod schema in config.ts owns these
	 * numbers, and a second copy lived here until it drifted from the schema on
	 * `floorWei` inside a single PR. Build one with `rateLimitsFromConfig`.
	 */
	rateLimits: RateLimitSettings;
	/** If set, only sub-solvers in this set (lowercase) are admitted. */
	subsolverWhitelist?: Set<string> | null;
	/**
	 * EIP-1271 contract signature verifier. Required to serve proposals from
	 * contract sub-solvers. When absent, any proposal carrying `subSolverAddress`
	 * that fails ECDSA is rejected with 503 Eip1271NotAvailable. See ADR-0020.
	 */
	verifyEip1271?: Eip1271Verifier;
}

/** Creates the public Hono app (sub-solver facing, port 9585). */
export function createPublicApp(ctx: PublicAppContext): Hono {
	const app = new Hono();
	app.onError(errorHandler);

	const limiter = ctx.rateLimiter ?? allowAll;
	const limits = ctx.rateLimits;

	// Layer 1b only. The primary per-IP limit lives at the Cloudflare edge,
	// and never touches the internal listener, which is latency-critical.
	app.use(
		"*",
		ipRateLimit({
			limiter,
			limit: limits.ipPerWindow,
			windowSecs: limits.windowSecs,
			exemptPaths: ["/healthz", "/openapi.yaml"],
			logger: ctx.logger,
		}),
	);

	const routes = createPublicRoutes({
		proposalLimits: ctx.proposalLimits,
		db: ctx.db,
		chainId: ctx.chainId,
		trampolineFactory: ctx.trampolineFactory,
		maxProposalLifetimeSecs: ctx.maxProposalLifetimeSecs,
		cL: ctx.cL,
		onAuditEvent: ctx.onAuditEvent,
		validator: ctx.validator,
		candidateStore: ctx.candidateStore,
		tokenAllowlist: ctx.tokenAllowlist,
		subsolverWhitelist: ctx.subsolverWhitelist,
		verifyEip1271: ctx.verifyEip1271,
		logger: ctx.logger,
		signerLimit: {
			limiter,
			balances: ctx.balances ?? unknownBalances,
			tier: limits.tier,
			windowSecs: limits.windowSecs,
			floorWei: limits.floorWei,
			logger: ctx.logger,
		},
	});

	app.route("/", routes);
	return app;
}

/** Creates the internal Hono app (driver facing, port 9586). */
export function createInternalApp(ctx: AppContext): Hono {
	const app = new Hono();
	app.onError(errorHandler);

	app.get("/healthz", (c) => c.json({ status: "ok" }));

	const solve = createSolveRoute({
		chainId: ctx.chainId,
		minCollateral: ctx.cL,
		collateralRatioBps: ctx.collateralRatioBps,
		db: ctx.db,
		candidateStore: ctx.candidateStore,
		tokenAllowlist: ctx.tokenAllowlist,
		validator: ctx.validator,
		onAuditEvent: ctx.onAuditEvent,
		selectorBufferMs: ctx.selectorBufferMs,
		subsolvingEndpoints: ctx.subsolvingEndpoints,
		subsolverBearer: ctx.subsolverBearer,
		logger: ctx.logger,
	});

	const notify = createNotifyRoute({
		db: ctx.db,
		onAuditEvent: ctx.onAuditEvent,
		logger: ctx.logger,
	});

	// Apply bearer auth if configured
	if (ctx.solveBearerToken) {
		const auth = bearerAuth(ctx.solveBearerToken);
		app.use("/solve", auth);
		app.use("/notify", auth);
	}

	app.route("/", solve);
	app.route("/", notify);

	return app;
}
