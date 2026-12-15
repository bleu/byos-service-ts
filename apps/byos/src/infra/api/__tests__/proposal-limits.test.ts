import { request } from "node:http";
import { serve } from "@hono/node-server";
import { describe, expect, it, vi } from "vitest";
import { parseConfig, proposalLimitsFromConfig } from "../../../config.js";
import { CandidateStore } from "../../candidate-store.js";
import { createPublicApp, type PublicAppContext } from "../index.js";
import { DEFAULT_PROPOSAL_PAYLOAD_LIMITS } from "../proposal-limits.js";

const interaction = {
	target: "0x1111111111111111111111111111111111111111",
	value: "0",
	callData: "0xdead",
};
const proposal = {
	subSolverAddress: interaction.target,
	orderUid: `0x${"ab".repeat(56)}`,
	sellToken: interaction.target,
	buyToken: "0x2222222222222222222222222222222222222222",
	sellAmount: "1000",
	minBuyAmount: "990",
	quoteBuyAmount: "990",
	gasLimit: "1000000",
	interactions: [interaction],
	validUntil: "2000000000",
	nonce: "0",
	signature: `0x${"00".repeat(65)}`,
};

function testApp(proposalLimits?: PublicAppContext["proposalLimits"]) {
	const validate = vi.fn();
	const ctx: PublicAppContext = {
		proposalLimits,
		db: {} as PublicAppContext["db"],
		chainId: 1,
		apiDomain: { chainId: 1 },
		proposalDomain: async () => ({ chainId: 1 }),
		verifyEip1271: async () => false,
		trampolineFactory: "0x00000000000000000000000000000000000fac70",
		maxProposalLifetimeSecs: 300,
		cL: 10n ** 16n,
		validator: { validate },
		candidateStore: new CandidateStore(),
		onAuditEvent: vi.fn(),
		rateLimits: {
			windowSecs: 60,
			ipPerWindow: 6000,
			tier: { rateUnitWei: 10n ** 17n, ratePerUnit: 300, minRate: 120, maxRate: 3000 },
			floorWei: 10n ** 16n,
		},
	};
	return { app: createPublicApp(ctx), validate };
}

describe("proposal payload limits", () => {
	it("rejects oversized bodies before JSON parsing", async () => {
		const { app, validate } = testApp();
		const res = await app.request("/proposals", { method: "POST", body: "x".repeat(262145) });
		expect(res.status).toBe(413);
		expect(validate).not.toHaveBeenCalled();
	});

	it("counts streamed bytes even with an understated Content-Length", async () => {
		const { app } = testApp();
		const chunk = new Uint8Array(65536).fill(32);
		const request = new Request("http://localhost/proposals", {
			method: "POST",
			headers: { "Content-Length": "1" },
			body: new ReadableStream({
				start(controller) {
					for (let i = 0; i < 5; i++) controller.enqueue(chunk);
					controller.close();
				},
			}),
			duplex: "half",
		} as RequestInit);
		expect((await app.request(request)).status).toBe(413);
	});

	it("returns 400 for malformed JSON", async () => {
		const { app } = testApp();
		expect((await app.request("/proposals", { method: "POST", body: "{" })).status).toBe(400);
	});

	it.each([
		["interactions", { interactions: Array.from({ length: 33 }, () => ({})) }],
		[
			"interactions.0.callData",
			{ interactions: [{ ...interaction, callData: `0x${"ab".repeat(16385)}` }] },
		],
		[
			"interactions",
			{
				interactions: Array.from({ length: 5 }, () => ({
					...interaction,
					callData: `0x${"ab".repeat(16384)}`,
				})),
			},
		],
		["sellAmount", { sellAmount: "1".repeat(79) }],
		["interactions.0.value", { interactions: [{ ...interaction, value: "1".repeat(79) }] }],
	])("rejects excessive %s before signature recovery", async (field, overrides) => {
		const { app, validate } = testApp();
		const res = await app.request("/proposals", {
			method: "POST",
			body: JSON.stringify({ ...proposal, ...overrides }),
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ kind: "BadRequest", description: `invalid ${field}` });
		expect(validate).not.toHaveBeenCalled();
	});

	it("honors environment overrides at API ingestion", async () => {
		const config = parseConfig({
			DATABASE_URL: "postgres://unused/test",
			CHAIN_ID: "1",
			TRAMPOLINE_FACTORY: interaction.target,
			RPC_URL: "http://localhost:8545",
			ESCROW_ADDRESS: interaction.target,
			OPERATOR_PRIVATE_KEY: `0x${"11".repeat(32)}`,
			MAX_PROPOSAL_INTERACTIONS: "1",
			MAX_INTERACTION_CALLDATA_BYTES: "1",
		});
		const { app } = testApp(proposalLimitsFromConfig(config));
		const response = await app.request("/proposals", {
			method: "POST",
			body: JSON.stringify(proposal),
		});
		expect(await response.json()).toMatchObject({ description: "invalid interactions.0.callData" });
	});

	it("allows exact interaction and calldata boundaries through to signature recovery", async () => {
		const { app } = testApp();
		const interactions = Array.from({ length: 32 }, (_, i) => ({
			...interaction,
			callData: i < 4 ? `0x${"ab".repeat(16384)}` : "0x",
		}));
		const res = await app.request("/proposals", {
			method: "POST",
			body: JSON.stringify({ ...proposal, interactions }),
		});
		expect(await res.json()).toMatchObject({ kind: "SignatureRecoveryFailed" });
	});
});

/** Exercise the production Node adapter rather than Hono's in-process Request. */
async function withHttpServer(
	run: (url: string, validate: ReturnType<typeof vi.fn>) => Promise<void>,
) {
	const { app, validate } = testApp({ ...DEFAULT_PROPOSAL_PAYLOAD_LIMITS, bodyBytes: 1024 });
	let server: ReturnType<typeof serve>;
	const url = await new Promise<string>((resolve) => {
		server = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 }, (info) =>
			resolve(`http://127.0.0.1:${info.port}`),
		);
	});
	try {
		await run(url, validate);
	} finally {
		await new Promise<void>((resolve, reject) => {
			server.close((err) => (err ? reject(err) : resolve()));
			if ("closeAllConnections" in server) server.closeAllConnections();
		});
	}
}

describe("proposal limits over HTTP", () => {
	it("rejects a chunked body before the sender finishes and continues serving requests", async () => {
		await withHttpServer(async (url, validate) => {
			const response = await new Promise<{
				status: number | undefined;
				body: string;
				requestEnded: boolean;
			}>((resolve, reject) => {
				const req = request(
					`${url}/proposals`,
					{ method: "POST", headers: { "Transfer-Encoding": "chunked" } },
					(res) => {
						let body = "";
						res.setEncoding("utf8");
						res.on("data", (chunk: string) => {
							body += chunk;
						});
						res.on("error", reject);
						res.on("end", () => {
							resolve({ status: res.statusCode, body, requestEnded: req.writableEnded });
							req.end();
						});
					},
				);
				req.on("error", reject);
				req.setTimeout(2000, () =>
					req.destroy(new Error("server did not reject oversized stream")),
				);
				req.write(Buffer.alloc(512, 32));
				req.write(Buffer.alloc(513, 32));
				// Deliberately do not call end: the limit must not wait for EOF.
			});
			expect(response.status).toBe(413);
			expect(JSON.parse(response.body)).toMatchObject({ kind: "PayloadTooLarge" });
			expect(response.requestEnded).toBe(false);
			expect(validate).not.toHaveBeenCalled();
			expect((await fetch(`${url}/healthz`)).status).toBe(200);
			const following = await fetch(`${url}/proposals`, { method: "POST", body: "{" });
			expect(following.status).toBe(400);
			expect(await following.json()).toMatchObject({ kind: "BadRequest" });
		});
	});

	it("rejects an oversized Content-Length before reading the body", async () => {
		await withHttpServer(async (url, validate) => {
			const status = await new Promise<number | undefined>((resolve, reject) => {
				const req = request(
					`${url}/proposals`,
					{ method: "POST", headers: { "Content-Length": "1025" } },
					(res) => {
						res.resume();
						res.on("end", () => {
							resolve(res.statusCode);
							req.end();
						});
						res.on("error", reject);
					},
				);
				req.on("error", reject);
				req.setTimeout(2000, () => req.destroy(new Error("server waited for oversized body")));
				req.flushHeaders();
			});
			expect(status).toBe(413);
			expect(validate).not.toHaveBeenCalled();
		});
	});

	it("accepts the exact byte boundary for parsing and counts UTF-8 bytes", async () => {
		await withHttpServer(async (url, validate) => {
			const atLimit = await fetch(`${url}/proposals`, {
				method: "POST",
				body: `${" ".repeat(1023)}{`,
			});
			expect(atLimit.status).toBe(400);
			expect(await atLimit.json()).toMatchObject({
				kind: "BadRequest",
				description: "Malformed JSON",
			});
			const multibyte = await fetch(`${url}/proposals`, {
				method: "POST",
				body: JSON.stringify("é".repeat(512)),
			});
			expect(multibyte.status).toBe(413);
			expect(await multibyte.json()).toMatchObject({ kind: "PayloadTooLarge" });
			expect(validate).not.toHaveBeenCalled();
		});
	});
});
