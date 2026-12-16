import { Queue } from "bullmq";
import { Redis } from "ioredis";

export function createRedisConnection(url: string): Redis {
	return new Redis(url, { maxRetriesPerRequest: null });
}

/**
 * Connection for the request path — the rate limiter and the balance cache.
 *
 * Deliberately not the BullMQ connection above. BullMQ needs
 * `maxRetriesPerRequest: null` for its blocking commands, and that setting
 * disables ioredis' retry-count-driven flush of the offline queue: a command
 * issued while the socket is down then waits for a reconnect instead of
 * failing. On the request path that turns a Redis outage into a hung
 * request rather than the 503 ADR-0015 specifies, so here the offline queue
 * is off and every command is bounded.
 */
export function createRequestPathRedisConnection(url: string): Redis {
	return new Redis(url, {
		enableOfflineQueue: false,
		commandTimeout: REQUEST_PATH_COMMAND_TIMEOUT_MS,
	});
}

/** Bound on a single request-path Redis command. Well above a healthy
 * round trip, well below anything a caller would wait for. */
const REQUEST_PATH_COMMAND_TIMEOUT_MS = 250;

export interface Queues {
	retention: Queue;
	penalty: Queue;
	audit: Queue;
	balanceRefresh: Queue;
	slackNotification: Queue;
	outcome: Queue;
	tokenListRefresh: Queue;
}

const PREFIX = "byos";

// Operational history is diagnostic; durable audit evidence lives in Postgres.
export const OPERATIONAL_JOB_RETENTION = {
	removeOnComplete: { age: 24 * 3600, count: 100 },
	removeOnFail: { age: 7 * 24 * 3600, count: 1000 },
};

export function createQueues(connection: Redis, prefix = PREFIX): Queues {
	return {
		retention: new Queue("retention", {
			connection,
			prefix,
			defaultJobOptions: OPERATIONAL_JOB_RETENTION,
		}),
		penalty: new Queue("penalty", {
			connection,
			prefix,
			defaultJobOptions: OPERATIONAL_JOB_RETENTION,
		}),
		audit: new Queue("audit", {
			connection,
			prefix,
			defaultJobOptions: { removeOnComplete: true, removeOnFail: false },
		}),
		balanceRefresh: new Queue("balance-refresh", {
			connection,
			prefix,
			defaultJobOptions: OPERATIONAL_JOB_RETENTION,
		}),
		slackNotification: new Queue("slack-notification", {
			connection,
			prefix,
			defaultJobOptions: OPERATIONAL_JOB_RETENTION,
		}),
		tokenListRefresh: new Queue("token-list-refresh", {
			connection,
			prefix,
			defaultJobOptions: {
				...OPERATIONAL_JOB_RETENTION,
				attempts: 3,
				backoff: { type: "exponential", delay: 60_000 },
			},
		}),
		outcome: new Queue("outcome", {
			connection,
			prefix,
			defaultJobOptions: OPERATIONAL_JOB_RETENTION,
		}),
	};
}

export interface JobSchedulerConfig {
	retentionSweepIntervalSecs: number;
	penaltyIntervalSecs: number;
	balanceRefreshIntervalSecs: number;
	/** How often the outcome worker checks for stale submitted proposals. */
	outcomeCheckIntervalSecs: number;
	tokenListRefreshIntervalSecs: number;
}

export async function setupJobSchedulers(
	queues: Queues,
	config: JobSchedulerConfig,
): Promise<void> {
	await queues.tokenListRefresh.setGlobalConcurrency(1);
	await queues.tokenListRefresh.upsertJobScheduler("token-list-refresh-tick", {
		every: config.tokenListRefreshIntervalSecs * 1000,
	});

	await queues.retention.upsertJobScheduler("retention-sweep", {
		every: config.retentionSweepIntervalSecs * 1000,
	});

	await queues.penalty.upsertJobScheduler("penalty-tick", {
		every: config.penaltyIntervalSecs * 1000,
	});

	await queues.balanceRefresh.upsertJobScheduler("balance-refresh-tick", {
		every: config.balanceRefreshIntervalSecs * 1000,
	});

	await queues.outcome.upsertJobScheduler("outcome-check-tick", {
		every: config.outcomeCheckIntervalSecs * 1000,
	});
}
