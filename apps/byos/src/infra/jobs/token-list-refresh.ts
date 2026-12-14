import { Worker } from "bullmq";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import type { TokenListService } from "../token-lists/service.js";

export function createTokenListRefreshWorker(
	connection: Redis,
	tokens: TokenListService,
	logger: Logger,
): Worker {
	const worker = new Worker("token-list-refresh", async () => tokens.refresh(), {
		connection,
		prefix: "byos",
		concurrency: 1,
	});
	worker.on("failed", (_job, err) =>
		logger.error({ err }, "token-list refresh failed; retaining previous snapshot"),
	);
	worker.on("error", (err) => logger.error({ err }, "token-list worker error"));
	return worker;
}
