import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, afterEach, expect, it } from "vitest";
import { createRedisAuctionStateBackend } from "../auction-state.js";

const redis = new Redis(process.env.BYOS_TEST_REDIS_URL ?? "redis://localhost:6379");
const prefix = `byos:test:auction:${randomUUID()}`;
afterEach(async () => {
	const keys = await redis.keys(`${prefix}:*`);
	if (keys.length) await redis.del(...keys);
});
afterAll(async () => {
	await redis.quit();
});
function state(auctionId: number) {
	return { auctionId, orders: new Map(), prices: new Map(), gasPrice: 1n };
}
it("keeps the newer auction when an older request arrives or cleans up", async () => {
	const first = createRedisAuctionStateBackend(redis, prefix);
	const second = createRedisAuctionStateBackend(redis, prefix);
	expect(await first.set(state(10))).toBe(true);
	expect(await second.set(state(11))).toBe(true);
	expect(await first.set(state(10))).toBe(false);
	await first.clearIfOwned(10);
	expect((await first.get())?.auctionId).toBe(11);
	await second.clearIfOwned(11);
	expect(await first.get()).toBeNull();
	expect(await first.set(state(10))).toBe(false);
});
it("forwards a given auction once across replicas and rejects stale forwarding", async () => {
	const first = createRedisAuctionStateBackend(redis, prefix);
	const second = createRedisAuctionStateBackend(redis, prefix);
	await first.set(state(20));
	const claims = await Promise.all([first.claimForwarding?.(20), second.claimForwarding?.(20)]);
	expect(claims.filter(Boolean)).toHaveLength(1);
	await second.set(state(21));
	expect(await first.claimForwarding?.(19)).toBe(false);
	expect(await second.claimForwarding?.(21)).toBe(true);
});
