import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import pino from "pino";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { createTokenListService, type TokenListService } from "../service.js";
import type { DownloadedTokenList } from "../source.js";

const redis = new Redis(process.env.BYOS_TEST_REDIS_URL ?? "redis://localhost:6379", {
	maxRetriesPerRequest: null,
});
const logger = pino({ level: "silent" });
const A = `0x${"ab".repeat(20)}`;
const B = `0x${"cd".repeat(20)}`;
const prefix = `byos:test:token-list-service:${randomUUID()}`;
const services: TokenListService[] = [];
let counter = 0;
const data = (addresses = [A], revision = "a"): DownloadedTokenList => ({
	addresses,
	revision: revision.repeat(40),
	sourceFiles: ["src/public/CowSwap.json"],
});
function setup() {
	const namespace = `${prefix}:${counter++}`;
	const download = vi.fn(async (): Promise<DownloadedTokenList | null> => data());
	const service = createTokenListService(redis, 56, logger, { prefix: namespace, download });
	services.push(service);
	return {
		service,
		download,
		namespace,
		key: `${namespace}:56:snapshot`,
		channel: `${namespace}:56:changed`,
		lock: `${namespace}:56:refresh-lock`,
	};
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const service of services.splice(0)) await service.close();
});
afterAll(async () => {
	const keys = await redis.keys(`${prefix}:*`);
	if (keys.length) await redis.del(...keys);
	await redis.quit();
});

it("fails closed before initialization and when no initial snapshot can be obtained", async () => {
	const { service, download } = setup();
	expect(service.allows(A)).toBe(false);
	download.mockRejectedValue(new Error("upstream unavailable"));
	await expect(service.start()).rejects.toThrow("upstream unavailable");
	expect(service.allows(A)).toBe(false);
});

it("publishes atomically, updates replicas, and restores the persisted snapshot without upstream", async () => {
	const { service, download, namespace, key, channel } = setup();
	await service.start();
	const original = await redis.get(key);
	const unused = vi.fn(async () => {
		throw new Error("no upstream");
	});
	const replica = createTokenListService(redis, 56, logger, {
		prefix: namespace,
		download: unused,
	});
	services.push(replica);
	await replica.start();
	expect(unused).not.toHaveBeenCalled();
	expect(replica.allows(A.toUpperCase().replace("0X", "0x"))).toBe(true);
	download.mockResolvedValue(data([B], "b"));
	await service.refresh();
	await expect.poll(() => replica.allows(B)).toBe(true);
	expect(replica.allows(A)).toBe(false);
	// An older event arriving late must never roll a replica back.
	const errors = vi.spyOn(logger, "error");
	await redis.publish(channel, original ?? "{}");
	await redis.publish(channel, "not json");
	await expect.poll(() => errors.mock.calls.length).toBe(2);
	errors.mockRestore();
	await expect.poll(() => replica.allows(B)).toBe(true);
	expect(replica.allows(A)).toBe(false);
	await replica.close();
	const restarted = createTokenListService(redis, 56, logger, {
		prefix: namespace,
		download: unused,
	});
	services.push(restarted);
	await restarted.start();
	expect(restarted.allows(B)).toBe(true);
	expect(restarted.allows(A)).toBe(false);
});

it("retains the previous snapshot after download failure or invalid replacement", async () => {
	const { service, download, key } = setup();
	await service.start();
	const original = await redis.get(key);
	download.mockRejectedValueOnce(new Error("HTTP 503"));
	await expect(service.refresh()).rejects.toThrow("HTTP 503");
	download.mockResolvedValueOnce(data([]));
	await expect(service.refresh()).rejects.toThrow();
	expect(await redis.get(key)).toBe(original);
	expect(service.allows(A)).toBe(true);
	download.mockResolvedValueOnce(null);
	await service.refresh();
	expect(download).toHaveBeenLastCalledWith(56, "a".repeat(40));
	expect(await redis.get(key)).toBe(original);
});

it("serializes refreshes across replicas and refuses publication after losing its lease", async () => {
	const { service, download, namespace, key, lock } = setup();
	await service.start();
	const original = await redis.get(key);
	let finish: ((value: DownloadedTokenList) => void) | undefined;
	download.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	const pending = service.refresh();
	await expect.poll(() => finish !== undefined).toBe(true);
	const otherDownload = vi.fn(async () => data([B], "c"));
	const replica = createTokenListService(redis, 56, logger, {
		prefix: namespace,
		download: otherDownload,
	});
	services.push(replica);
	await replica.refresh();
	expect(otherDownload).not.toHaveBeenCalled();
	await redis.set(lock, "new-owner", "PX", 10_000);
	finish?.(data([B], "b"));
	await expect(pending).rejects.toThrow("lease expired");
	expect(await redis.get(key)).toBe(original);
	expect(await redis.get(lock)).toBe("new-owner");
	expect(service.allows(B)).toBe(false);
});

it("resynchronizes a replica that missed notifications while disconnected", async () => {
	const { service, download, namespace } = setup();
	await service.start();
	const duplicates = vi.spyOn(redis, "duplicate");
	const replica = createTokenListService(redis, 56, logger, { prefix: namespace });
	services.push(replica);
	await replica.start();
	const subscriber = duplicates.mock.results[0]?.value;
	duplicates.mockRestore();
	if (!subscriber) throw new Error("Subscriber was not created");
	subscriber.disconnect();
	download.mockResolvedValueOnce(data([B], "b"));
	await service.refresh();
	expect(replica.allows(B)).toBe(false);
	await subscriber.connect();
	await expect.poll(() => replica.allows(B)).toBe(true);
	expect(replica.allows(A)).toBe(false);
});

it("waits for the first snapshot when another cold replica owns the download", async () => {
	const { service, download, namespace } = setup();
	let finish: ((value: DownloadedTokenList) => void) | undefined;
	download.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	const first = service.start();
	await expect.poll(() => finish !== undefined).toBe(true);
	const otherDownload = vi.fn(async () => data([B], "b"));
	const replica = createTokenListService(redis, 56, logger, {
		prefix: namespace,
		download: otherDownload,
	});
	services.push(replica);
	const refresh = vi.spyOn(replica, "refresh");
	const second = replica.start();
	await expect.poll(() => refresh.mock.results.length).toBe(1);
	await refresh.mock.results[0]?.value;
	// Both may subscribe concurrently; the download still has one owner.
	finish?.(data());
	await Promise.all([first, second]);
	expect(otherDownload).not.toHaveBeenCalled();
	expect(service.allows(A)).toBe(true);
	expect(replica.allows(A)).toBe(true);
});
