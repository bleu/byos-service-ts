import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";
import type { Logger } from "pino";
import { z } from "zod";
import { type TokenAllowlist, tokenAddressForMembership } from "../../domain/token-allowlist.js";
import { createTokenListDownloader, type DownloadTokenList, revisionSchema } from "./source.js";

const snapshotSchema = z.object({
	chainId: z.number().int().positive(),
	revision: revisionSchema,
	generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
	updatedAt: z.string().datetime(),
	addresses: z
		.array(z.string().regex(/^0x[0-9a-f]{40}$/))
		.min(1)
		.max(50_000),
	sourceFiles: z.array(z.string()).min(1).max(200),
});
export type TokenListSnapshot = z.infer<typeof snapshotSchema>;
export interface TokenListOptions {
	/** Injected for tests; production always uses the CoW repository. */
	download?: DownloadTokenList;
	prefix?: string;
}
export interface TokenListService extends TokenAllowlist {
	start(): Promise<void>;
	refresh(): Promise<void>;
	close(): Promise<void>;
}

const PUBLISH = `
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return nil end
local snapshot = cjson.decode(ARGV[2])
local old = redis.call('GET', KEYS[1])
local now = redis.call('TIME')
local generation = tonumber(now[1]) * 1000 + math.floor(tonumber(now[2]) / 1000)
if old then generation = math.max(generation, cjson.decode(old).generation + 1) end
snapshot.generation = generation
local data = cjson.encode(snapshot)
redis.call('SET', KEYS[1], data)
redis.call('PUBLISH', KEYS[3], data)
return data`;
const UNLOCK = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`;

/** Persisted snapshots survive process restarts; Pub/Sub keeps every replica's local set current. */
export function createTokenListService(
	redis: Redis,
	chainId: number,
	logger: Logger,
	options: TokenListOptions = {},
): TokenListService {
	const prefix = `${options.prefix ?? "byos:token-lists"}:${chainId}`;
	const key = `${prefix}:snapshot`;
	const lock = `${prefix}:refresh-lock`;
	const channel = `${prefix}:changed`;
	const download = options.download ?? createTokenListDownloader();
	let snapshot: TokenListSnapshot | undefined;
	let tokens = new Set<string>();
	let subscriber: Redis | undefined;
	let initialSnapshotReady: (() => void) | undefined;

	const parse = (raw: string) => {
		const parsed = snapshotSchema.parse(JSON.parse(raw));
		if (parsed.chainId !== chainId) throw new Error("Token-list snapshot chain mismatch");
		return parsed;
	};
	const apply = (incoming: TokenListSnapshot) => {
		if (snapshot && incoming.generation <= snapshot.generation) return;
		tokens = new Set(incoming.addresses);
		snapshot = incoming;
		initialSnapshotReady?.();
		logger.info(
			{ revision: incoming.revision, count: tokens.size, updatedAt: incoming.updatedAt },
			"token allowlist loaded",
		);
	};
	const reload = async () => {
		const raw = await redis.get(key);
		if (raw) apply(parse(raw));
	};
	const service: TokenListService = {
		allows: (address) => tokens.has(tokenAddressForMembership(chainId, address)),
		async refresh() {
			const owner = randomUUID();
			// Also serializes cold startup across replicas, outside the scheduled queue.
			if (!(await redis.set(lock, owner, "PX", 180_000, "NX"))) return;
			try {
				const raw = await redis.get(key);
				const current = raw ? parse(raw) : undefined;
				const result = await download(chainId, current?.revision);
				if (!result) {
					if (current) apply(current);
					return;
				}
				const candidate = snapshotSchema.parse({
					...result,
					chainId,
					generation: 1,
					updatedAt: new Date().toISOString(),
				});
				const published = await redis.eval(
					PUBLISH,
					3,
					key,
					lock,
					channel,
					owner,
					JSON.stringify(candidate),
				);
				if (typeof published !== "string")
					throw new Error("Token-list refresh lease expired before publication");
				apply(parse(published));
			} finally {
				await redis.eval(UNLOCK, 1, lock, owner);
			}
		},
		async start() {
			subscriber = redis.duplicate({ maxRetriesPerRequest: 1 });
			subscriber.on("error", (err) => logger.warn({ err }, "token-list subscriber unavailable"));
			subscriber.on("message", (_channel, data) => {
				try {
					apply(parse(data));
				} catch (err) {
					logger.error({ err }, "invalid token-list notification; retaining previous snapshot");
				}
			});
			// Subscribe before loading, also after reconnect: no gap where an update is missed.
			subscriber.on("ready", () => {
				void subscriber
					?.subscribe(channel)
					.then(reload)
					.catch((err) => logger.warn({ err }, "token-list replica resync failed"));
			});
			try {
				await subscriber.subscribe(channel);
				await reload();
				if (!snapshot) await service.refresh();
				await reload();
				if (!snapshot) {
					// Another cold replica may own the initial download. Its publication
					// wakes this process; the timeout bounds startup if that owner fails.
					await new Promise<void>((resolve, reject) => {
						const timeout = setTimeout(() => {
							initialSnapshotReady = undefined;
							reject(new Error("Token allowlist unavailable: no initial snapshot"));
						}, 125_000);
						initialSnapshotReady = () => {
							clearTimeout(timeout);
							initialSnapshotReady = undefined;
							resolve();
						};
					});
				}
			} catch (err) {
				await service.close();
				throw err;
			}
		},
		async close() {
			subscriber?.disconnect();
			subscriber = undefined;
		},
	};
	return service;
}
