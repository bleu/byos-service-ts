import type { Queue } from "bullmq";
import { Worker } from "bullmq";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { Db } from "../../db/index.js";
import type { AuditEvent, AuditKind } from "../../domain/audit.js";
import { insertAuditEvent } from "../audit.js";
import type { SlackFormatterContext } from "../formatters.js";
import { buildNotification } from "../notifications.js";
import { enqueueSlackNotification } from "./slack-worker.js";

interface SerializedAuditEvent {
	idempotencyKey?: string;
	occurredAt: string;
	kind: AuditKind;
}

/**
 * BullMQ stores job data via JSON.stringify, which throws on bigint — the
 * amount fields of penalized/nonSettlementDebited and the proposal embedded
 * in received would make the enqueue reject and lose the event. Bigints
 * become decimal strings; insertAuditEvent only ever calls toString() on
 * them, so the worker side reads the converted kind unchanged.
 */
export function serializeAuditKind(kind: AuditKind): AuditKind {
	return JSON.parse(
		JSON.stringify(kind, (_key, value) => (typeof value === "bigint" ? value.toString() : value)),
	);
}

interface SlackOpts {
	slackQueue: Queue;
	redis: Redis;
	chainId: number;
	cowExplorerUrl: string;
}

/** Creates a BullMQ worker that drains audit events to Postgres. */
export function createAuditWorker(
	connection: Redis,
	db: Db,
	logger: Logger,
	slack?: SlackOpts,
): Worker {
	return new Worker(
		"audit",
		async (job) => {
			const data = job.data as SerializedAuditEvent;
			const event: AuditEvent = {
				occurredAt: new Date(data.occurredAt),
				kind: data.kind,
				idempotencyKey: data.idempotencyKey,
			};
			await insertAuditEvent(db, event);

			// Dispatch Slack notifications after successful persistence
			if (slack) {
				try {
					const ctx: SlackFormatterContext = {
						chainId: slack.chainId,
						cowExplorerUrl: slack.cowExplorerUrl,
					};
					const text = await buildNotification(slack.redis, event.kind, ctx);
					if (text) {
						await enqueueSlackNotification(slack.slackQueue, text);
					}
				} catch (err) {
					// Notification failure must never fail the audit job
					logger.warn({ err }, "failed to enqueue slack notification");
				}
			}
		},
		{
			connection,
			prefix: "byos",
			concurrency: 5,
		},
	);
}

/** Enqueues an audit event to the durable BullMQ queue. */
export async function enqueueAuditEvent(
	auditQueue: import("bullmq").Queue,
	event: AuditEvent,
): Promise<void> {
	await auditQueue.add(
		"audit-event",
		{
			occurredAt: event.occurredAt.toISOString(),
			...(event.idempotencyKey ? { idempotencyKey: event.idempotencyKey } : {}),
			kind: serializeAuditKind(event.kind),
		} satisfies SerializedAuditEvent,
		{
			...(event.idempotencyKey ? { jobId: event.idempotencyKey } : {}),
			attempts: 20,
			backoff: { type: "exponential", delay: 100 },
			removeOnComplete: true,
			// A failed job may be the only surviving copy of an unpersisted event.
			removeOnFail: false,
		},
	);
}
