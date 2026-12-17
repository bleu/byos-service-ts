/**
 * Integration tests for competition-aware status transitions.
 *
 * (i) SubsolverOutbid: when /solve selects one sub-solver's proposal,
 *     all other active proposals for the same orderUid are immediately
 *     marked rejected: SubsolverOutbid.
 *
 * (ii) SolverOutbid: when estimateGas reverts with "GPv2: order filled",
 *      the proposal is marked rejected: SolverOutbid instead of simFailed.
 */

import type { Auction } from "@byos/byos/src/infra/api/types.js";
import * as store from "@byos/byos/src/infra/storage.js";
import { RejectionReason, signProposal } from "@byos/common";
import type { Address } from "viem";
import { type Hex, keccak256 } from "viem";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createTestApp,
	OTHER_SIGN_FN,
	OTHER_SIGNER_ACCOUNT,
	proposalDomainFor,
	readAuthHeader,
	signAndSubmitProposal,
	type TestApp,
} from "./helpers.js";

let app: TestApp;

beforeAll(async () => {
	app = await createTestApp();
});

afterAll(async () => {
	await app.ctx.cleanup();
});

const SELL_TOKEN = "0xb1f1ee126e9c96231cc3d3fad7c08b4cf873b1f1";
const BUY_TOKEN = "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48";

function solvableAuction(orderUid: string, overrides?: Partial<Auction>): Auction {
	return {
		id: "1",
		tokens: {
			[SELL_TOKEN]: {
				referencePrice: "1000000000000000000",
				availableBalance: "0",
				trusted: false,
			},
			[BUY_TOKEN]: { referencePrice: "1000000000000000000", availableBalance: "0", trusted: false },
		},
		orders: [
			{
				uid: orderUid,
				sellToken: SELL_TOKEN,
				buyToken: BUY_TOKEN,
				sellAmount: (10n ** 18n).toString(),
				fullSellAmount: (10n ** 18n).toString(),
				buyAmount: (10n ** 18n).toString(),
				fullBuyAmount: (10n ** 18n).toString(),
				validTo: 4294967295,
				kind: "sell",
				owner: "0x0000000000000000000000000000000000000000",
				partiallyFillable: false,
				preInteractions: [],
				postInteractions: [],
				sellTokenSource: "erc20",
				buyTokenDestination: "erc20",
				class: "limit",
				appData: `0x${"00".repeat(32)}`,
				signingScheme: "eip712",
				signature: "0x",
			},
		],
		effectiveGasPrice: "10000000000",
		deadline: new Date().toISOString(),
		...overrides,
	};
}

/** Submits a proposal from the default signer. After inline validation it is
 * stored as a candidate in the CandidateStore — ready for /solve. */
async function seedSimulatedProposal(nonce: bigint, orderUid: `0x${string}`): Promise<number> {
	const { response } = await signAndSubmitProposal(app.publicApp, {
		orderUid,
		nonce,
		sellAmount: 10n ** 18n,
		minBuyAmount: 2n * 10n ** 18n,
		quoteBuyAmount: 2n * 10n ** 18n,
		gasLimit: 1_000_000n,
	});
	const { id } = await response.json();
	return id;
}

/**
 * Submits a proposal from the OTHER signer (second sub-solver),
 * with slightly better pricing so it scores higher.
 */
async function seedSimulatedProposalOther(nonce: bigint, orderUid: `0x${string}`): Promise<number> {
	const sellToken = SELL_TOKEN as Address;
	const buyToken = BUY_TOKEN as Address;
	const sellAmount = 10n ** 18n;
	const minBuyAmount = 3n * 10n ** 18n;
	// Higher quoteBuyAmount = better score = wins the competition
	const quoteBuyAmount = 3n * 10n ** 18n;
	const now = BigInt(Math.floor(Date.now() / 1000));
	const validUntil = now + 240n;
	const interactions = [
		{
			target: "0x00000000000000000000000000000000000000dd" as Address,
			value: 0n,
			callData: "0xdead" as Hex,
		},
	];

	const orderUidHash = keccak256(orderUid);
	const proposal = {
		orderUidHash,
		sellToken,
		buyToken,
		sellAmount,
		minBuyAmount,
		quoteBuyAmount,
		gasLimit: 1_000_000n,
		validUntil,
		nonce,
	};
	const signature = await signProposal(
		OTHER_SIGN_FN,
		proposalDomainFor(OTHER_SIGNER_ACCOUNT.address),
		proposal,
		interactions,
	);

	const body = {
		subSolverAddress: OTHER_SIGNER_ACCOUNT.address,
		orderUid,
		sellToken,
		buyToken,
		sellAmount: sellAmount.toString(),
		minBuyAmount: minBuyAmount.toString(),
		quoteBuyAmount: quoteBuyAmount.toString(),
		gasLimit: "1000000",
		interactions: interactions.map((i) => ({
			target: i.target,
			value: i.value.toString(),
			callData: i.callData,
		})),
		validUntil: validUntil.toString(),
		nonce: nonce.toString(),
		signature,
	};

	const response = await app.publicApp.request("/proposals", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const { id } = await response.json();
	return id;
}

async function getProposal(id: number, useOtherSigner = false) {
	const { readAuthHeader, otherReadAuthHeader } = await import("./helpers.js");
	const auth = useOtherSigner ? await otherReadAuthHeader() : await readAuthHeader();
	const resp = await app.publicApp.request(`/proposal/${id}`, {
		headers: { "x-signature": auth },
	});
	return resp.json();
}

async function postSolve(auction: Auction) {
	const resp = await app.internalApp.request("/solve", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(auction),
	});
	return { status: resp.status, body: await resp.json() };
}

// ── SubsolverOutbid ───────────────────────────────────────────────────────────

describe("SubsolverOutbid", () => {
	it("marks losing sub-solver proposals as rejected: SubsolverOutbid after /solve", async () => {
		const orderUid = `0x${"e1".repeat(56)}` as const;

		// Two sub-solvers compete for the same order
		const losingId = await seedSimulatedProposal(1000n, orderUid);
		const winningId = await seedSimulatedProposalOther(1001n, orderUid);

		const { status } = await postSolve(solvableAuction(orderUid));
		expect(status).toBe(200);

		// Winning proposal keeps its active status (still executing)
		const winner = await getProposal(winningId, true);
		expect(winner.status).not.toBe("rejected");

		// Losing proposal is immediately marked SubsolverOutbid
		const loser = await getProposal(losingId);
		expect(loser.status).toBe("rejected");
		expect(loser.rejectionReason).toBe(RejectionReason.SubsolverOutbid);
	});

	it("does not reject proposals when the auction has no id (quote auction)", async () => {
		const orderUid = `0x${"e2".repeat(56)}` as const;

		const id1 = await seedSimulatedProposal(1002n, orderUid);
		const id2 = await seedSimulatedProposalOther(1003n, orderUid);

		// Quote auction — no id
		await postSolve(solvableAuction(orderUid, { id: undefined }));

		// Neither proposal should be outbid-rejected in a quote auction
		const p1 = await getProposal(id1);
		const p2 = await getProposal(id2, true);
		expect(p1.rejectionReason).not.toBe(RejectionReason.SubsolverOutbid);
		expect(p2.rejectionReason).not.toBe(RejectionReason.SubsolverOutbid);
	});

	it("only marks proposals for the winning order, not other orders", async () => {
		const orderUid1 = `0x${"e3".repeat(56)}` as const;
		const orderUid2 = `0x${"e4".repeat(56)}` as const;

		// One proposal for each distinct order
		const id1 = await seedSimulatedProposal(1004n, orderUid1);
		const id2 = await seedSimulatedProposal(1005n, orderUid2);

		// Auction that only includes orderUid1
		await postSolve(solvableAuction(orderUid1));

		// Proposal for orderUid2 must not be touched
		const p2 = await getProposal(id2);
		expect(p2.rejectionReason).not.toBe(RejectionReason.SubsolverOutbid);
		// Clean up: id1 may be active still, that's fine
		void id1;
	});
});

// ── SolverOutbid ──────────────────────────────────────────────────────────────
//
// In the new architecture, simulation happens inline at POST /proposals time.
// A validator returning simFailed with "GPv2: order filled" causes the route
// to immediately write "rejected: SolverOutbid" to proposals_log.

describe("SolverOutbid", () => {
	it("simFailed + revertReason 'GPv2: order filled' → rejected: SolverOutbid", async () => {
		const orderUid = `0x${"f1".repeat(56)}` as const;
		// Use a custom app whose validator always returns simFailed with the filled reason.
		const filledApp = await createTestApp({
			validator: {
				validate: async () => ({
					simulationRan: true,
					kind: "simFailed" as const,
					revertReason: "GPv2: order filled",
				}),
			},
		});
		try {
			const { response } = await signAndSubmitProposal(filledApp.publicApp, {
				orderUid,
				nonce: 2000n,
			});
			// The route maps simFailed+filled → ProposalRejected (SolverOutbid) → 400
			expect(response.status).toBe(400);
			const body = await response.json();
			expect(body.description).toBe("SolverOutbid");
		} finally {
			await filledApp.ctx.cleanup();
		}
	});

	it("simFailed + other revert reason → 400 SimFailed (not SolverOutbid)", async () => {
		const orderUid = `0x${"f2".repeat(56)}` as const;
		const params = {
			chainId: 1,
			blockNumber: "1000",
			timestamp: 1700000000,
			from: "0x0000000000000000000000000000000000000001",
			to: "0x0000000000000000000000000000000000000002",
			calldata: "0xdeadbeef",
		};
		const simFailApp = await createTestApp({
			validator: {
				validate: async () => ({
					simulationRan: true,
					kind: "simFailed" as const,
					simulationFailureParams: params,
					revertReason: "ERC20: insufficient allowance",
				}),
			},
		});
		try {
			const { response } = await signAndSubmitProposal(simFailApp.publicApp, {
				orderUid,
				nonce: 2001n,
			});
			expect(response.status).toBe(400);
			const body = await response.json();
			expect(body.description).toBe("SimFailed");
			const headers = { "X-Signature": await readAuthHeader() };
			const list = await simFailApp.publicApp.request(
				`/proposals/${orderUid}?includeArchived=true`,
				{ headers },
			);
			const { proposals } = await list.json();
			expect(proposals).toHaveLength(1);
			const detail = await simFailApp.publicApp.request(`/proposal/${proposals[0].id}`, {
				headers,
			});
			expect(detail.status).toBe(200);
			expect(await detail.json()).toMatchObject({
				status: "simFailed",
				simulationFailureParams: params,
				rejectionReason: "ERC20: insufficient allowance",
			});
		} finally {
			await simFailApp.ctx.cleanup();
		}
	});

	it.each([
		["x".repeat(200), "x".repeat(200)],
		["x".repeat(201), `${"x".repeat(200)}...`],
		["😀".repeat(201), `${"😀".repeat(200)}...`],
		["0xdeadbeef", "0xdeadbeef"],
		[`0x${"ab".repeat(200)}`, `0x${"ab".repeat(99)}...`],
		["bad\0token", "bad\\0token"],
		[undefined, "execution reverted"],
	])(
		"persists bounded simulation reason %# in the permanent log and audit",
		async (reason, expected) => {
			const isolated = await createTestApp({
				validator: {
					validate: async () => ({
						simulationRan: true,
						kind: "simFailed" as const,
						revertReason: reason,
					}),
				},
			});
			try {
				const orderUid = `0x${"f4".repeat(56)}` as const;
				await signAndSubmitProposal(isolated.publicApp, { orderUid, nonce: 2002n });
				const { proposals } = await (
					await isolated.publicApp.request(`/proposals/${orderUid}?includeArchived=true`, {
						headers: { "X-Signature": await readAuthHeader() },
					})
				).json();
				expect(proposals[0]).toMatchObject({ status: "simFailed", rejectionReason: expected });
				const row = await store.getIncludingLog(isolated.ctx.db, proposals[0].id);
				expect(row?.rejectionReason).toBe(expected);
				expect(
					isolated.auditEvents.some(
						(event) =>
							event.kind.type === "statusChanged" &&
							event.kind.to === "simFailed" &&
							event.kind.rejectionReason === expected,
					),
				).toBe(true);
			} finally {
				await isolated.ctx.cleanup();
			}
		},
	);

	it("simFailed with no revert reason → 400 SimFailed", async () => {
		const orderUid = `0x${"f3".repeat(56)}` as const;
		const simFailApp = await createTestApp({
			validator: {
				validate: async () => ({ simulationRan: true, kind: "simFailed" as const }),
			},
		});
		try {
			const { response } = await signAndSubmitProposal(simFailApp.publicApp, {
				orderUid,
				nonce: 2002n,
			});
			expect(response.status).toBe(400);
			const body = await response.json();
			expect(body.description).toBe("SimFailed");
		} finally {
			await simFailApp.ctx.cleanup();
		}
	});
});
