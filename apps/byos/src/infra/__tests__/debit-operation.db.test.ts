import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb, type TestContext } from "../../../test/setup.js";
import { debitOperations } from "../../db/schema.js";
import * as store from "../storage.js";

let ctx: TestContext;

beforeAll(async () => {
	ctx = await createTestDb();
});

afterAll(async () => {
	await ctx.cleanup();
});

describe("debit operations", () => {
	it("allows only one replica to claim a chargeable event", async () => {
		const operation = await store.createDebitOperation(ctx.db, {
			sourceKind: "revert",
			sourceId: "proposal:42",
			subSolver: "0xe05fcc23807536bee418f142d19fa0d21bb0cff7",
			amount: 10n,
			reason: `0x${"aa".repeat(32)}`,
		});

		const [first, second] = await Promise.all([
			store.claimDebitOperation(ctx.db, operation.id, "replica-a", 60),
			store.claimDebitOperation(ctx.db, operation.id, "replica-b", 60),
		]);

		expect([first, second].filter(Boolean)).toHaveLength(1);
	});

	it("reuses one operation for a chargeable event and lets a successor take an expired lease", async () => {
		const input = {
			sourceKind: "revert",
			sourceId: "proposal:44",
			subSolver: "0xe05fcc23807536bee418f142d19fa0d21bb0cff7" as const,
			amount: 10n,
			reason: `0x${"cc".repeat(32)}` as const,
		};
		const first = await store.createDebitOperation(ctx.db, input);
		const duplicate = await store.createDebitOperation(ctx.db, input);
		expect(duplicate.id).toBe(first.id);

		expect(await store.claimDebitOperation(ctx.db, first.id, "replica-a", 0)).not.toBeNull();
		expect(await store.claimDebitOperation(ctx.db, first.id, "replica-b", 60)).not.toBeNull();
	});

	it("parks a failed operation after ten persisted attempts", async () => {
		const operation = await store.createDebitOperation(ctx.db, {
			sourceKind: "non-settlement",
			sourceId: "penalty:43",
			subSolver: "0xe05fcc23807536bee418f142d19fa0d21bb0cff7",
			amount: 10n,
			reason: `0x${"bb".repeat(32)}`,
		});

		for (let attempt = 0; attempt < 10; attempt++) {
			await store.claimDebitOperation(ctx.db, operation.id, "replica-a", 60);
			await store.recordDebitFailure(ctx.db, operation.id, "replica-a", "RPC unavailable");
		}

		expect(await store.debitOperationStatus(ctx.db, operation.id)).toBe("needs_reconciliation");
	});

	it("an operator resume resets a parked operation's retry budget", async () => {
		const operation = await store.createDebitOperation(ctx.db, {
			sourceKind: "revert",
			sourceId: "proposal:45",
			subSolver: "0xe05fcc23807536bee418f142d19fa0d21bb0cff7",
			amount: 10n,
			reason: `0x${"dd".repeat(32)}`,
		});

		for (let attempt = 0; attempt < 10; attempt++) {
			await store.claimDebitOperation(ctx.db, operation.id, "replica-a", 60);
			await store.recordDebitFailure(ctx.db, operation.id, "replica-a", "RPC unavailable");
		}
		expect(await store.debitOperationStatus(ctx.db, operation.id)).toBe("needs_reconciliation");

		expect(await store.resumeDebitOperation(ctx.db, operation.id)).toBe(true);
		expect(await store.debitOperationStatus(ctx.db, operation.id)).toBe("pending");
		expect(await store.resumeDebitOperation(ctx.db, operation.id)).toBe(false);

		await store.claimDebitOperation(ctx.db, operation.id, "replica-b", 60);
		await store.recordDebitFailure(ctx.db, operation.id, "replica-b", "RPC unavailable");
		expect(await store.debitOperationStatus(ctx.db, operation.id)).toBe("pending");
	});
});

it("the built resume command reopens a parked debit and rejects an ineligible debit", async () => {
	const subSolver = "0xe05fcc23807536bee418f142d19fa0d21bb0cff7";
	const operation = await store.createDebitOperation(ctx.db, {
		sourceKind: "revert",
		sourceId: "cli-resume",
		subSolver,
		amount: 10n,
		reason: `0x${"dd".repeat(32)}`,
	});
	await ctx.db
		.update(debitOperations)
		.set({
			status: "needs_reconciliation",
			operatorKey: "1:operator",
			operatorNonce: 7,
		})
		.where(eq(debitOperations.id, operation.id));

	const command = fileURLToPath(new URL("../../../dist/resume-debit.js", import.meta.url));
	const run = () =>
		promisify(execFile)(process.execPath, [command, String(operation.id)], {
			env: {
				NODE_ENV: "test",
				RPC_URL: "http://localhost:8545",
				DATABASE_URL: ctx.url,
				CHAIN_ID: "1",
				TRAMPOLINE_FACTORY: subSolver,
				ESCROW_ADDRESS: subSolver,
				DEFAULT_GAS_PRICE: "1",
				OPERATOR_PRIVATE_KEY: `0x${"11".repeat(32)}`,
			},
		});
	await expect(run()).resolves.toMatchObject({
		stdout: `Debit operation ${operation.id} resumed\n`,
	});
	await expect(run()).rejects.toMatchObject({
		code: 1,
		stderr: expect.stringContaining("is not eligible for automatic resume"),
	});
	const [stored] = await ctx.db
		.select()
		.from(debitOperations)
		.where(eq(debitOperations.id, operation.id));
	expect(stored).toMatchObject({ status: "pending", operatorNonce: 7, operatorKey: "1:operator" });
});
