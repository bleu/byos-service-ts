import {
	byosDomain,
	type ContractInteraction,
	computeInteractionsHash,
	hashProposalData,
	type Proposal,
	proposalDataTypes,
} from "@byos/common";
import { type Address, keccak256, type TypedDataDomain } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";
import { CandidateStore } from "../../candidate-store.js";
import { createPublicApp, type PublicAppContext } from "../index.js";

const account = privateKeyToAccount(`0x${"11".repeat(32)}`);
const factory: Address = `0x${"22".repeat(20)}`;
const instance: Address = `0x${"33".repeat(20)}`;
const apiDomain = byosDomain(1, factory);
const domain = byosDomain(1, instance);
const interactions: ContractInteraction[] = [];
const proposal: Proposal = {
	orderUidHash: keccak256(`0x${"00".repeat(56)}`),
	sellToken: factory,
	buyToken: instance,
	sellAmount: 1n,
	minBuyAmount: 1n,
	quoteBuyAmount: 1n,
	gasLimit: 1_000_000n,
	validUntil: 0n,
	nonce: 0n,
};
const body = {
	orderUid: `0x${"00".repeat(56)}`,
	subSolverAddress: account.address,
	sellToken: factory,
	buyToken: instance,
	sellAmount: "1",
	minBuyAmount: "1",
	quoteBuyAmount: "1",
	gasLimit: "1000000",
	interactions,
	validUntil: "0",
	nonce: "0",
};

async function sign(signingDomain: TypedDataDomain) {
	return account.signTypedData({
		domain: signingDomain,
		types: proposalDataTypes,
		primaryType: "ProposalData",
		message: { ...proposal, interactionsHash: computeInteractionsHash(interactions) },
	});
}

function testApp() {
	const proposalDomain = vi.fn().mockResolvedValue(domain);
	const verifyEip1271 = vi.fn().mockResolvedValue(false);
	const validate = vi.fn();
	const config: PublicAppContext = {
		db: {} as PublicAppContext["db"],
		chainId: 1,
		trampolineFactory: factory,
		apiDomain,
		proposalDomain,
		verifyEip1271,
		maxProposalLifetimeSecs: 300,
		cL: 1n,
		validator: { validate },
		candidateStore: new CandidateStore(),
		onAuditEvent: vi.fn(),
		rateLimits: {
			windowSecs: 60,
			ipPerWindow: 6000,
			floorWei: 0n,
			tier: { rateUnitWei: 1n, ratePerUnit: 300, minRate: 120, maxRate: 3000 },
		},
	};
	const app = createPublicApp(config);
	return {
		proposalDomain,
		verifyEip1271,
		validate,
		post: (overrides: Record<string, unknown>) =>
			app.request("/proposals", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ ...body, ...overrides }),
			}),
	};
}

describe("proposal instance domains", () => {
	it("requires the identity before attempting domain discovery", async () => {
		const app = testApp();
		const response = await app.post({ signature: await sign(domain), subSolverAddress: undefined });
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			kind: "BadRequest",
			description: "invalid subSolverAddress",
		});
		expect(app.proposalDomain).not.toHaveBeenCalled();
	});

	it.each([apiDomain, byosDomain(1, `0x${"44".repeat(20)}`)])(
		"rejects a signature for another verifying contract",
		async (otherDomain) => {
			const app = testApp();
			const response = await app.post({ signature: await sign(otherDomain) });
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ kind: "SignatureRecoveryFailed" });
			expect(app.validate).not.toHaveBeenCalled();
		},
	);

	it("accepts an EOA signature only against its resolved instance before checking expiry", async () => {
		const app = testApp();
		const response = await app.post({ signature: await sign(domain) });
		expect(await response.json()).toMatchObject({ kind: "ProposalExpired" });
		expect(app.proposalDomain).toHaveBeenCalledWith(account.address.toLowerCase());
		expect(app.verifyEip1271).not.toHaveBeenCalled();
	});

	it("passes the instance-scoped digest to EIP-1271", async () => {
		const app = testApp();
		app.verifyEip1271.mockResolvedValueOnce(true);
		const response = await app.post({ signature: "0xdead" });
		expect(await response.json()).toMatchObject({ kind: "ProposalExpired" });
		expect(app.verifyEip1271).toHaveBeenCalledWith(
			account.address.toLowerCase(),
			hashProposalData(domain, proposal, computeInteractionsHash(interactions)),
			"0xdead",
		);
	});

	it("fails closed when instance discovery is unavailable", async () => {
		const app = testApp();
		app.proposalDomain.mockRejectedValueOnce(new Error("RPC unavailable"));
		const response = await app.post({ signature: "0xdead" });
		expect(response.status).toBe(503);
		expect(await response.json()).toMatchObject({ kind: "ServiceUnavailable" });
		expect(app.verifyEip1271).not.toHaveBeenCalled();
		expect(app.validate).not.toHaveBeenCalled();
	});
});
