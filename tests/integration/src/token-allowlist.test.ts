import { acceptAll } from "@byos/byos/src/domain/validator.js";
import * as store from "@byos/byos/src/infra/storage.js";
import { expect, it, vi } from "vitest";
import { createTestApp, signAndSubmitProposal } from "./helpers.js";

const sell = "0x1111111111111111111111111111111111111111";
const buy = "0x2222222222222222222222222222222222222222";

it.each([sell, buy])(
	"rejects an unlisted endpoint %s before expensive validation",
	async (blocked) => {
		const validate = vi.fn(acceptAll.validate);
		const app = await createTestApp({
			validator: { validate },
			tokenAllowlist: { allows: (address) => address !== blocked },
		});
		try {
			const { response } = await signAndSubmitProposal(app.publicApp);
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({
				kind: "ProposalRejected",
				description: "TokenNotAllowed",
			});
			expect(validate).not.toHaveBeenCalled();
			expect(app.candidateStore.getAll()).toHaveLength(0);
			const records = await store.listBySubSolver(
				app.ctx.db,
				"0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
				true,
			);
			expect(records).toHaveLength(1);
			expect(records[0]).toMatchObject({
				status: "rejected",
				rejectionReason: "TokenNotAllowed",
				interactions: [],
			});
		} finally {
			await app.ctx.cleanup();
		}
	},
);

it("accepts listed endpoints while leaving intermediate route targets unrestricted", async () => {
	const validate = vi.fn(acceptAll.validate);
	const allowed = new Set([sell, buy]);
	const app = await createTestApp({
		validator: { validate },
		tokenAllowlist: { allows: (address) => allowed.has(address.toLowerCase()) },
	});
	try {
		const { response } = await signAndSubmitProposal(app.publicApp);
		expect(response.status).toBe(200);
		expect(validate).toHaveBeenCalledTimes(1);
		expect(app.candidateStore.getAll()).toHaveLength(1);
	} finally {
		await app.ctx.cleanup();
	}
});
