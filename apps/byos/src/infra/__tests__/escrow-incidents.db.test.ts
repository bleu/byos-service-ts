import { eq, sql } from "drizzle-orm";
import pino from "pino";
import type { Hex } from "viem";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTestDb, type TestContext } from "../../../test/setup.js";
import { debitOperations, escrowIncidents } from "../../db/schema.js";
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
	const signed = new Map<Hex, Hex>();
	const outcomes = new Map<Hex, "succeeded" | "reverted">();
	const signPause = vi.fn(async () => {
		const rawTransaction = `0x${(signed.size + 1).toString(16).padStart(2, "0")}` as Hex;
		const transactionHash = `0x${rawTransaction.slice(2).repeat(32)}` as Hex;
		signed.set(rawTransaction, transactionHash);
		return { rawTransaction, hash: transactionHash };
	});
	const broadcastSignedDebit = vi.fn(async (rawTransaction: Hex) => {
		const transactionHash = signed.get(rawTransaction);
		if (!transactionHash) throw new Error("Unknown pause transaction");
		outcomes.set(transactionHash, "succeeded");
		paused = true;
		return transactionHash;
	});
	const notify = vi.fn(async (_text: string, _id: string) => {});
	const operator: DebitEscrow = {
		settlementCost: async () => 0n,
		signDebit: vi.fn(),
		readExecutedDelta: async () => 0n,
		debitOutcome: async () => null,
		paused: async () => paused,
		signPause,
		broadcastSignedDebit,
		transactionOutcome: async (transactionHash) => outcomes.get(transactionHash) ?? null,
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
		broadcastSignedDebit,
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
	expect(c.broadcastSignedDebit.mock.calls).toEqual([["0x01"], ["0x02"]]);
	expect(await c.operator.paused?.()).toBe(true);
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

async function shortfall() {
	const op = await operation();
	await store.recordDebitCollection(ctx.db, op.id, "owner", {
		collectedAmount: 0n,
		shortfall: 100n,
	});
	return op;
}

it("waits for the retry deadline and recovers the same pause bytes after restart", async () => {
	await shortfall();
	const c = config();
	const outcome = c.operator.transactionOutcome!;
	c.operator.transactionOutcome = async () => null;
	await runEscrowIncidents(c);
	const [pause] = await ctx.db
		.select()
		.from(debitOperations)
		.where(eq(debitOperations.sourceKind, "escrow-pause"));
	expect(pause?.attemptCount).toBe(1);
	expect(pause?.nextRetryAt?.getTime()).toBeGreaterThan(Date.now());
	for (let i = 0; i < 10; i++) await runEscrowIncidents(c);
	expect(c.broadcastSignedDebit).toHaveBeenCalledTimes(1);
	const [waiting] = await ctx.db
		.select()
		.from(debitOperations)
		.where(eq(debitOperations.id, pause!.id));
	expect(waiting?.attemptCount).toBe(1);

	const next = await shortfall();
	c.unpause();
	await ctx.db
		.update(debitOperations)
		.set({ nextRetryAt: sql`now() - interval '1 second'` })
		.where(eq(debitOperations.id, pause!.id));
	const successor = { ...c, workerId: "successor" };
	// Simulate an unavailable receipt on the first lookup, then recover it on rebroadcast.
	c.operator.transactionOutcome = vi.fn(outcome).mockResolvedValueOnce(null);
	await runEscrowIncidents(successor);
	const [unassigned] = await ctx.db
		.select()
		.from(escrowIncidents)
		.where(eq(escrowIncidents.operationId, next.id));
	expect(unassigned).toMatchObject({ status: "pause_required", pauseOperationId: null });
	expect(c.signPause).toHaveBeenCalledTimes(1);
	expect(c.broadcastSignedDebit.mock.calls).toEqual([["0x01"], ["0x01"]]);

	c.unpause();
	await runEscrowIncidents(successor);
	expect(c.broadcastSignedDebit.mock.calls).toEqual([["0x01"], ["0x01"], ["0x02"]]);
	expect(await c.operator.paused?.()).toBe(true);
});

it("reports a reverted pause and permits a new incident to request its own pause", async () => {
	await shortfall();
	const c = config();
	const outcome = c.operator.transactionOutcome!;
	c.operator.transactionOutcome = vi.fn(outcome).mockResolvedValueOnce("reverted");
	await runEscrowIncidents(c);
	await runEscrowIncidents(c);
	expect(c.signPause).toHaveBeenCalledTimes(1);
	const [incident] = await ctx.db.select().from(escrowIncidents);
	expect(incident?.status).toBe("pause_needs_reconciliation");
	expect(c.notify.mock.calls[0]?.[0]).toContain("pause_needs_reconciliation");

	const next = await shortfall();
	await runEscrowIncidents(c);
	const [confirmed] = await ctx.db
		.select()
		.from(escrowIncidents)
		.where(eq(escrowIncidents.operationId, next.id));
	expect(confirmed?.status).toBe("pause_confirmed");
	expect(confirmed?.pauseOperationId).not.toBe(incident?.pauseOperationId);
	expect(c.broadcastSignedDebit.mock.calls).toEqual([["0x02"]]);
});

it("revisits a notified incident when its receipt evidence becomes available", async () => {
	const op = await operation();
	const c = config();
	const evidence = c.operator.transactionEvidence!;
	c.operator.transactionEvidence = vi
		.fn(evidence)
		.mockRejectedValueOnce(new Error("RPC unavailable"));
	await recordRevertedDebit(c, op.id, "owner", hash);
	expect(c.notify.mock.calls[0]?.[1]).toMatch(/-pending$/);

	await runEscrowIncidents(c);
	expect(c.notify.mock.calls[1]?.[1]).toMatch(/-ready$/);
	expect(c.notify.mock.calls[1]?.[0]).toContain("calldata: 0xdead");

	await runEscrowIncidents(c);
	expect(c.operator.transactionEvidence).toHaveBeenCalledTimes(2);
	expect(c.notify).toHaveBeenCalledTimes(2);
});

it("checks current Escrow state for an incident left pending by a completed legacy pause", async () => {
	await shortfall();
	const [incident] = await ctx.db.select().from(escrowIncidents);
	const legacy = await store.createDebitOperation(ctx.db, {
		sourceKind: "escrow-pause",
		sourceId: `incident:${incident!.id}`,
		subSolver: address,
		amount: 0n,
		reason: hash,
	});
	await store.claimDebitOperation(ctx.db, legacy.id, "legacy", 60);
	await store.completeDebitOperation(ctx.db, legacy.id, "legacy");
	await ctx.db
		.update(escrowIncidents)
		.set({ pauseOperationId: legacy.id })
		.where(eq(escrowIncidents.id, incident!.id));

	const c = config();
	await runEscrowIncidents(c);
	const [confirmed] = await ctx.db.select().from(escrowIncidents);
	expect(confirmed?.status).toBe("pause_confirmed");
	expect(confirmed?.pauseOperationId).not.toBe(legacy.id);
	expect(c.broadcastSignedDebit.mock.calls).toEqual([["0x01"]]);
});
