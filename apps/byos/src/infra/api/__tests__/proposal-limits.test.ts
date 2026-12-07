import { describe, expect, it, vi } from "vitest";
import { parseConfig, proposalLimitsFromConfig } from "../../../config.js";
import { CandidateStore } from "../../candidate-store.js";
import { createPublicApp, type PublicAppContext } from "../index.js";

const interaction = {
	target: "0x1111111111111111111111111111111111111111",
	value: "0",
	callData: "0xdead",
};
const proposal = {
	orderUid: `0x${"ab".repeat(56)}`,
	sellToken: interaction.target,
	buyToken: "0x2222222222222222222222222222222222222222",
	sellAmount: "1000",
	minBuyAmount: "990",
	quoteBuyAmount: "990",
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
