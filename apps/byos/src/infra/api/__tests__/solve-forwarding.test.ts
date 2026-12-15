import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nativeBuyAuctionOrder } from "../../blockchain/__tests__/fixtures/native-buy-order.js";
import type { SolveConfig } from "../solve.js";
import { createSolveRoute } from "../solve.js";

vi.mock("../../storage.js", () => ({
	publishAuctionGasPrice: vi.fn(async () => {}),
}));
afterEach(() => vi.unstubAllGlobals());

describe("sub-solver forwarding", () => {
	it("forwards the raw auction with the shared bearer token", async () => {
		const fetch = vi.fn(async () => new Response("{}"));
		vi.stubGlobal("fetch", fetch);
		const app = createSolveRoute({
			db: {} as SolveConfig["db"],
			candidateStore: {} as SolveConfig["candidateStore"],
			validator: {} as SolveConfig["validator"],
			onAuditEvent: () => {},
			subsolvingEndpoints: ["http://subsolver:3001"],
			subsolverBearer: "shared-secret",
		});
		const auction = {
			id: "1",
			tokens: {},
			orders: [],
			effectiveGasPrice: "1",
			deadline: new Date().toISOString(),
		};
		const response = await app.request("/solve", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(auction),
		});
		expect(response.status).toBe(200);
		expect(fetch).toHaveBeenCalledWith("http://subsolver:3001/solve", {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer shared-secret" },
			body: JSON.stringify(auction),
			redirect: "error",
			signal: expect.any(AbortSignal),
		});
		await app.request("/solve", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(auction),
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	});
});

it("does not select cached candidates for unsupported bundle orders", async () => {
	const app = createSolveRoute({
		db: {} as SolveConfig["db"],
		candidateStore: {
			getAll: () => [{ orderUid: nativeBuyAuctionOrder.uid }],
		} as unknown as SolveConfig["candidateStore"],
		validator: {} as SolveConfig["validator"],
		onAuditEvent: () => {},
	});
	const response = await app.request("/solve", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			tokens: {},
			effectiveGasPrice: "1",
			deadline: new Date().toISOString(),
			orders: [
				{
					...nativeBuyAuctionOrder,
					wrappers: [{ address: nativeBuyAuctionOrder.sellToken, data: "0x", isOmittable: false }],
				},
			],
		}),
	});
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({ solutions: [] });
});

it("does not follow a forwarding redirect to an internal listener", async () => {
	let targetCalls = 0;
	const target = createServer((_req, res) => {
		targetCalls++;
		res.end("{}");
	});
	await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
	const targetAddress = target.address();
	if (!targetAddress || typeof targetAddress === "string")
		throw new Error("missing target address");
	let redirected!: () => void;
	const received = new Promise<void>((resolve) => {
		redirected = resolve;
	});
	const redirect = createServer((_req, res) => {
		res.writeHead(307, { Location: `http://127.0.0.1:${targetAddress.port}/solve` });
		res.end();
		redirected();
	});
	await new Promise<void>((resolve) => redirect.listen(0, "127.0.0.1", resolve));
	const address = redirect.address();
	if (!address || typeof address === "string") throw new Error("missing redirect address");
	try {
		const app = createSolveRoute({
			db: {} as SolveConfig["db"],
			candidateStore: {} as SolveConfig["candidateStore"],
			validator: {} as SolveConfig["validator"],
			onAuditEvent: () => {},
			subsolvingEndpoints: [`http://127.0.0.1:${address.port}`],
			subsolverBearer: "test",
		});
		await app.request("/solve", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				id: "55",
				tokens: {},
				orders: [],
				effectiveGasPrice: "1",
				deadline: new Date(Date.now() + 2000).toISOString(),
			}),
		});
		await received;
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(targetCalls).toBe(0);
	} finally {
		redirect.closeAllConnections();
		target.closeAllConnections();
		await Promise.all([
			new Promise<void>((resolve) => redirect.close(() => resolve())),
			new Promise<void>((resolve) => target.close(() => resolve())),
		]);
	}
});
