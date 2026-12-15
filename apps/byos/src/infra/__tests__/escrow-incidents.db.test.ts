import { eq } from "drizzle-orm";
import pino from "pino";
import type { Hex } from "viem";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestDb, type TestContext } from "../../../test/setup.js";
import { escrowIncidents } from "../../db/schema.js";
import type { DebitEscrow } from "../../domain/penalty.js";
import { recordRevertedDebit, runEscrowIncidents } from "../escrow-incidents.js";
import * as store from "../storage.js";

let ctx: TestContext;
beforeEach(async () => {
	ctx = await createTestDb();
});
afterEach(async () => {
	await ctx.cleanup();
});
const address = "0x1111111111111111111111111111111111111111" as const;
const hash = `0x${"22".repeat(32)}` as Hex;
let source = 0;
async function operation() {
	const op = await store.createDebitOperation(ctx.db, {
		sourceKind: "revert",
		sourceId: `incident:${++source}`,
		subSolver: address,
		amount: 100n,
		reason: hash,
	});
	await store.claimDebitOperation(ctx.db, op.id, "owner", 60);
	await store.persistSignedDebit(ctx.db, op.id, "owner", "0xab", hash);
	return op;
}
function config() {
	let paused = false;
	let broadcast = false;
	const signPause = vi.fn(async () => ({ rawTransaction: "0xcd" as Hex, hash }));
	const notify = vi.fn(async (_text: string, _id: string) => {});
	const operator: DebitEscrow = {
		settlementCost: async () => 0n,
		signDebit: vi.fn(),
		readExecutedDelta: async () => 0n,
		debitOutcome: async () => null,
		paused: async () => paused,
		signPause,
		broadcastSignedDebit: async () => {
			broadcast = true;
			paused = true;
			return hash;
		},
		transactionOutcome: async () => (broadcast ? "succeeded" : null),
		transactionEvidence: async () => ({
			transactionHash: hash,
			blockNumber: "123",
			blockTimestamp: "1700000000",
			calldata: "0xdead",
			from: address,
			to: address,
		}),
	};
	return {
		db: ctx.db,
		operator,
		workerId: "worker",
		logger: pino({ level: "silent" }),
		notifyIncident: notify,
		signPause,
		notify,
		unpause: () => {
			paused = false;
		},
	};
}
it("coalesces concurrent shortfalls into one global pause and does not undo manual unpause", async () => {
	for (let i = 0; i < 2; i++) {
		const op = await operation();
		await store.recordDebitCollection(ctx.db, op.id, "owner", {
			collectedAmount: 0n,
			shortfall: 100n,
		});
	}
	const c = config();
	await Promise.all([runEscrowIncidents(c), runEscrowIncidents(c)]);
	expect(c.signPause).toHaveBeenCalledTimes(1);
	const rows = await ctx.db.select().from(escrowIncidents);
	expect(rows.map((row) => row.status)).toEqual(["pause_confirmed", "pause_confirmed"]);
	c.unpause();
	await runEscrowIncidents(c);
	expect(c.signPause).toHaveBeenCalledTimes(1);
	const next = await operation();
	await store.recordDebitCollection(ctx.db, next.id, "owner", {
		collectedAmount: 10n,
		shortfall: 90n,
	});
	await runEscrowIncidents(c);
	expect(c.signPause).toHaveBeenCalledTimes(2);
});
it("pauses even when Slack is unavailable and retries the notification later", async () => {
	const op = await operation();
	await store.recordDebitCollection(ctx.db, op.id, "owner", {
		collectedAmount: 10n,
		shortfall: 90n,
	});
	const c = config();
	c.notify.mockRejectedValueOnce(new Error("Redis unavailable"));
	await runEscrowIncidents(c);
	expect(c.signPause).toHaveBeenCalledTimes(1);
	await runEscrowIncidents(c);
	expect(c.notify).toHaveBeenCalledTimes(2);
	expect(c.signPause).toHaveBeenCalledTimes(1);
});
it("parks a confirmed reverted debit, saves full evidence and never pauses for it", async () => {
	const op = await operation();
	const c = config();
	await recordRevertedDebit(c, op.id, "owner", hash);
	await runEscrowIncidents(c);
	expect(await store.debitOperationStatus(ctx.db, op.id)).toBe("needs_reconciliation");
	expect(await store.claimDebitOperation(ctx.db, op.id, "successor", 60)).toBeNull();
	expect(c.signPause).not.toHaveBeenCalled();
	const [incident] = await ctx.db
		.select()
		.from(escrowIncidents)
		.where(eq(escrowIncidents.operationId, op.id));
	expect(incident?.details).toMatchObject({
		blockNumber: "123",
		blockTimestamp: "1700000000",
		calldata: "0xdead",
		from: address,
		to: address,
	});
	expect(c.notify.mock.calls[0]?.[0]).toContain("calldata: 0xdead");
});

it("recovers uncertain pause bytes after restart without a second signature", async () => {
	const op = await operation();
	await store.recordDebitCollection(ctx.db, op.id, "owner", {
		collectedAmount: 0n,
		shortfall: 100n,
	});
	const c = config();
	c.operator.transactionOutcome = async () => null;
	await runEscrowIncidents(c);
	expect(c.signPause).toHaveBeenCalledTimes(1);
	c.operator.transactionOutcome = async () => "succeeded";
	await runEscrowIncidents({ ...c, workerId: "successor" });
	expect(c.signPause).toHaveBeenCalledTimes(1);
	const [incident] = await ctx.db.select().from(escrowIncidents);
	expect(incident?.status).toBe("pause_confirmed");
});

it("reports a reverted pause for manual recovery without signing a replacement", async () => {
	const op = await operation();
	await store.recordDebitCollection(ctx.db, op.id, "owner", {
		collectedAmount: 0n,
		shortfall: 100n,
	});
	const c = config();
	c.operator.transactionOutcome = async () => "reverted";
	await runEscrowIncidents(c);
	await runEscrowIncidents(c);
	expect(c.signPause).toHaveBeenCalledTimes(1);
	const [incident] = await ctx.db.select().from(escrowIncidents);
	expect(incident?.status).toBe("pause_needs_reconciliation");
	expect(c.notify.mock.calls[0]?.[0]).toContain("pause_needs_reconciliation");
});

it("alerts an exhausted debit recovery budget without pausing escrow", async () => {
	const op = await operation();
	for (let attempt = 0; attempt < 10; attempt++) {
		if (attempt > 0) await store.claimDebitOperation(ctx.db, op.id, "owner", 60);
		await store.recordDebitFailure(ctx.db, op.id, "owner", "RPC unavailable");
	}
	const c = config();
	await runEscrowIncidents(c);
	expect(c.signPause).not.toHaveBeenCalled();
	expect(c.notify.mock.calls[0]?.[0]).toContain("RPC unavailable");
	const [incident] = await ctx.db.select().from(escrowIncidents);
	expect(incident?.kind).toBe("debit_reconciliation");
});
