import { proposalsLog } from "@byos/byos/src/db/schema.js";
import { RejectionReason } from "@byos/common";
import { describe, expect, it } from "vitest";
import { createTestApp, signAndSubmitProposal } from "./helpers.js";

const earlyReasons = [
	RejectionReason.NoSameAssetOrders,
	RejectionReason.InsufficientEscrow,
	RejectionReason.UnsupportedOrder,
	RejectionReason.AmountMismatch,
	RejectionReason.TokenMismatch,
	RejectionReason.OrderNotFound,
	RejectionReason.NativePriceUnavailable,
	RejectionReason.ProposedSlippageOutrange,
	RejectionReason.TrampolineNotFinalized,
];

describe("early rejection payload retention", () => {
	it.each(earlyReasons)("keeps metadata but no route for %s", async (reason) => {
		const app = await createTestApp({
			validator: { validate: async () => ({ kind: "reject", reason, simulationRan: false }) },
		});
		try {
			const { response } = await signAndSubmitProposal(app.publicApp);
			expect(response.status).toBe(400);
			const [row] = await app.ctx.db.select().from(proposalsLog);
			expect(row).toMatchObject({
				status: "rejected",
				rejectionReason: reason,
				interactions: [],
				simulationFailureParams: null,
				sellAmount: "1000000",
				minBuyAmount: "990000",
				quoteBuyAmount: "990000",
				gasLimit: "1000000",
				auctionId: 1,
			});
			expect(row?.signature).toHaveLength(132);
			expect(row?.interactionsHash).toHaveLength(66);
			expect(app.auditEvents).toHaveLength(1);
		} finally {
			await app.ctx.cleanup();
		}
	});

	it("omits the route when validation is unavailable", async () => {
		const app = await createTestApp({ validator: { validate: async () => null } });
		try {
			const { response } = await signAndSubmitProposal(app.publicApp);
			expect(response.status).toBe(400);
			const [row] = await app.ctx.db.select().from(proposalsLog);
			expect(row).toMatchObject({
				rejectionReason: "AuctionClosed",
				interactions: [],
				simulationFailureParams: null,
			});
		} finally {
			await app.ctx.cleanup();
		}
	});

	it.each(["Unprofitable", "ExposureCapExceeded", "SimulationMissingExecutedEvent"] as const)(
		"preserves interactions for post-simulation rejection %s",
		async (reason) => {
			const app = await createTestApp({
				validator: { validate: async () => ({ kind: "reject", reason, simulationRan: true }) },
			});
			try {
				await signAndSubmitProposal(app.publicApp);
				const [row] = await app.ctx.db.select().from(proposalsLog);
				expect(row?.interactions).toHaveLength(1);
			} finally {
				await app.ctx.cleanup();
			}
		},
	);

	it("does not persist a malformed signature", async () => {
		const app = await createTestApp({ verifyEip1271: async () => false });
		try {
			const { body } = await signAndSubmitProposal(app.publicApp);
			const response = await app.publicApp.request("/proposals", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ ...body, signature: "0xdead" }),
			});
			expect(response.status).toBe(400);
			expect(await app.ctx.db.select().from(proposalsLog)).toEqual([]);
		} finally {
			await app.ctx.cleanup();
		}
	});
});

it.each([false, true])(
	"uses simulation execution, not the rejection reason, to retain a route (%s)",
	async (simulationRan) => {
		const app = await createTestApp({
			validator: {
				validate: async () => ({ kind: "reject", reason: "UnsupportedOrder", simulationRan }),
			},
		});
		try {
			await signAndSubmitProposal(app.publicApp);
			const [row] = await app.ctx.db.select().from(proposalsLog);
			expect(row?.interactions).toHaveLength(simulationRan ? 1 : 0);
		} finally {
			await app.ctx.cleanup();
		}
	},
);

it.each([false, true])(
	"retains failed-simulation routes only when simulation ran (%s)",
	async (simulationRan) => {
		const app = await createTestApp({
			validator: {
				validate: async () => ({
					kind: "simFailed",
					revertReason: "resolution failed",
					simulationRan,
				}),
			},
		});
		try {
			await signAndSubmitProposal(app.publicApp);
			const [row] = await app.ctx.db.select().from(proposalsLog);
			expect(row?.interactions).toHaveLength(simulationRan ? 1 : 0);
		} finally {
			await app.ctx.cleanup();
		}
	},
);
