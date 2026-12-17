import "dotenv/config";
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { makeEip1271Verifier, makeProposalDomainResolver, readByosDomain } from "@byos/common";
import { serve } from "@hono/node-server";
import pino from "pino";
import { parseConfig, proposalLimitsFromConfig } from "./config.js";
import { buildContext } from "./context.js";
import { createInternalApp, createPublicApp } from "./infra/api/index.js";
import { CandidateStore } from "./infra/candidate-store.js";
import { slackMessage } from "./infra/formatters.js";
import { createAuditWorker, enqueueAuditEvent } from "./infra/jobs/audit-worker.js";
import { createBalanceRefreshWorker } from "./infra/jobs/balance-refresh.js";
import { createOutcomeWorker } from "./infra/jobs/outcome-worker.js";
import { createPenaltyWorker } from "./infra/jobs/penalty.js";
import { createRetentionWorker } from "./infra/jobs/retention.js";
import { createSlackWorker, enqueueSlackNotification } from "./infra/jobs/slack-worker.js";

async function main() {
	// 1. Parse config (fail-fast)
	const config = parseConfig();

	// 2. Init logger
	const logger = pino({
		level: config.LOG_LEVEL,
		...(config.JSON_LOGS ? {} : { transport: { target: "pino-pretty" } }),
	});

	// 3. Build context (DB + Redis + blockchain clients + queues)
	const ctx = await buildContext(config, logger);

	// 4. Create Hono apps
	const cL = config.MIN_COLLATERAL ? BigInt(config.MIN_COLLATERAL) : undefined;
	if (cL === undefined) {
		throw new Error("MIN_COLLATERAL is required for buffer accounting");
	}

	// Singleton in-memory candidate store — shared between public and internal apps.
	const candidateStore = new CandidateStore();

	const apiDomain = await readByosDomain(ctx.publicClient, ctx.trampolineFactory);
	const publicApp = createPublicApp({
		apiDomain,
		proposalDomain: makeProposalDomainResolver(ctx.publicClient, ctx.trampolineFactory),
		verifyEip1271: makeEip1271Verifier(ctx.publicClient),
		proposalLimits: proposalLimitsFromConfig(config),
		db: ctx.db,
		chainId: config.CHAIN_ID,
		trampolineFactory: ctx.trampolineFactory,
		maxProposalLifetimeSecs: config.MAX_PROPOSAL_LIFETIME_SECS,
		cL,
		validator: ctx.validator,
		candidateStore,
		solveBearerToken: config.SOLVE_BEARER_TOKEN,
		onAuditEvent: ctx.onAuditEvent,
		logger,
		rateLimiter: ctx.rateLimiter,
		balances: ctx.balances,
		rateLimits: ctx.rateLimits,
		subsolverWhitelist: config.SUBSOLVER_WHITELIST,
	});

	const internalApp = createInternalApp({
		collateralRatioBps: BigInt(config.COLLATERAL_RATIO_BPS),
		db: ctx.db,
		chainId: config.CHAIN_ID,
		trampolineFactory: ctx.trampolineFactory,
		maxProposalLifetimeSecs: config.MAX_PROPOSAL_LIFETIME_SECS,
		cL,
		validator: ctx.validator,
		candidateStore,
		solveBearerToken: config.SOLVE_BEARER_TOKEN,
		selectorBufferMs: config.SELECTOR_BUFFER_MS,
		subsolvingEndpoints: config.SUBSOLVERS_ENDPOINTS,
		subsolverBearer: config.SUBSOLVER_BEARER,
		onAuditEvent: ctx.onAuditEvent,
		logger,
	});

	// 5. Start HTTP servers
	const publicServer = serve({ fetch: publicApp.fetch, port: config.PUBLIC_ADDR_PORT }, (info) =>
		logger.info(`public API listening on :${info.port}`),
	);

	const internalServer = serve(
		{ fetch: internalApp.fetch, port: config.INTERNAL_ADDR_PORT },
		(info) => logger.info(`internal API listening on :${info.port}`),
	);

	// 6. Start BullMQ workers
	const slackMisconfigured =
		(config.SLACK_TOKEN && !config.SLACK_CHANNEL) || (!config.SLACK_TOKEN && config.SLACK_CHANNEL);
	if (slackMisconfigured) {
		logger.warn(
			"SLACK_TOKEN and SLACK_CHANNEL must both be set to enable Slack notifications — disabling",
		);
	}
	const slackWorker =
		config.SLACK_TOKEN && config.SLACK_CHANNEL
			? createSlackWorker(ctx.redis, config.SLACK_TOKEN, config.SLACK_CHANNEL, logger)
			: null;

	const auditWorker = createAuditWorker(
		ctx.redis,
		ctx.db,
		logger,
		slackWorker
			? {
					slackQueue: ctx.queues.slackNotification,
					redis: ctx.redis,
					chainId: config.CHAIN_ID,
					cowExplorerUrl: config.COW_EXPLORER_URL,
				}
			: undefined,
	);

	const retentionWorker = createRetentionWorker(ctx.redis, {
		db: ctx.db,
		logRedactionAfterSecs: config.LOG_REDACTION_AFTER_SECS,
		logger: logger.child({ worker: "retention" }),
	});

	const balanceRefreshWorker = createBalanceRefreshWorker(ctx.redis, ctx.balanceRefresh);

	const penaltyWorker = createPenaltyWorker(ctx.redis, {
		db: ctx.db,
		operator: ctx.operator,
		collateralRatioBps: BigInt(config.COLLATERAL_RATIO_BPS),
		minCollateral: ctx.minCollateralWei,
		workerId: `penalty-${randomUUID()}`,
		onAuditEvent: ctx.onAuditEvent,
		enqueueFinancialAudit: (event) => enqueueAuditEvent(ctx.queues.audit, event),
		notifyIncident:
			config.SLACK_TOKEN && config.SLACK_CHANNEL
				? async (text, id) => {
						await ctx.queues.slackNotification.add(
							"escrow-incident",
							{ text: `Chain ${config.CHAIN_ID}\n${text}` },
							{
								jobId: id,
								attempts: 5,
								backoff: { type: "exponential", delay: 2000 },
								removeOnComplete: { age: 7 * 24 * 3600, count: 1000 },
								removeOnFail: false,
							},
						);
					}
				: undefined,
		logger: logger.child({ worker: "penalty" }),
	});

	const outcomeWorker = createOutcomeWorker(ctx.redis, {
		db: ctx.db,
		publicClient: ctx.publicClient,
		settlementAddress: ctx.settlementAddress,
		blockDurationMs: config.BLOCK_DURATION_MS,
		onAuditEvent: ctx.onAuditEvent,
		logger: logger.child({ worker: "outcome" }),
	});

	const workers = [
		auditWorker,
		retentionWorker,
		balanceRefreshWorker,
		penaltyWorker,
		outcomeWorker,
		slackWorker,
	].filter(Boolean) as import("bullmq").Worker[];

	// Enqueue startup notification — routed through the queue for retry semantics,
	// not through the audit trail (no domain event for "process started").
	if (config.SLACK_TOKEN && config.SLACK_CHANNEL) {
		enqueueSlackNotification(
			ctx.queues.slackNotification,
			slackMessage(config.CHAIN_ID, "🚀 BYOS service started"),
		).catch((err) => logger.warn({ err }, "failed to enqueue startup slack notification"));
	}

	// 7. Graceful shutdown
	const shutdown = async (signal: string) => {
		logger.info({ signal }, "shutting down");

		// Close HTTP servers
		await Promise.all([
			new Promise<void>((resolve) => (publicServer as Server).close(() => resolve())),
			new Promise<void>((resolve) => (internalServer as Server).close(() => resolve())),
		]);
		logger.info("http servers closed");

		// Close non-audit workers first (they may emit audit events during teardown)
		const nonAuditWorkers = workers.filter((w) => w !== auditWorker);
		await Promise.all(nonAuditWorkers.map((w) => w.close()));
		logger.info("background workers closed");

		// Drain the audit backlog before closing: worker.close() only finishes
		// the job in hand, and events still queued in Redis would not reach
		// Postgres until the next boot — or ever, if the deploy recreates the
		// Redis volume. Unbounded on purpose, like the Rust writer: exiting
		// with evidence unflushed is worse than a hanging shutdown.
		const auditBacklog = async () => {
			const counts = await ctx.queues.audit.getJobCounts("waiting", "active", "delayed");
			return (counts.waiting ?? 0) + (counts.active ?? 0) + (counts.delayed ?? 0);
		};
		let backlog = await auditBacklog();
		if (backlog > 0) {
			logger.info({ backlog }, "draining audit queue");
		}
		while (backlog > 0) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			backlog = await auditBacklog();
		}
		await auditWorker.close();
		logger.info("audit worker drained");

		// Close queues
		await Promise.all([
			ctx.queues.retention.close(),
			ctx.queues.penalty.close(),
			ctx.queues.audit.close(),
			ctx.queues.balanceRefresh.close(),
			ctx.queues.slackNotification.close(),
			ctx.queues.outcome.close(),
		]);

		// Close Redis
		await Promise.all([ctx.redis.quit(), ctx.requestRedis.quit()]);
		logger.info("redis disconnected");

		// Close DB
		await ctx.dbClient.end();
		logger.info("database disconnected");

		process.exit(0);
	};

	process.on("SIGTERM", () => shutdown("SIGTERM"));
	process.on("SIGINT", () => shutdown("SIGINT"));
}

main().catch((err) => {
	console.error("fatal:", err);
	process.exit(1);
});
