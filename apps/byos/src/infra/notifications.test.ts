import type { Redis } from "ioredis";
import { describe, expect, it } from "vitest";
import { type AuditKind, auditPayload } from "../domain/audit.js";
import { serializeAuditKind } from "./jobs/audit-worker.js";
import { buildNotification } from "./notifications.js";

const ctx = { chainId: 1, cowExplorerUrl: "https://explorer.cow.fi" };
const common = {
	subSolver: "0x1111111111111111111111111111111111111111" as const,
	amount: 10n ** 18n,
	requestedAmount: 3n * 10n ** 18n,
	shortfall: 2n * 10n ** 18n,
};
const hash = `0x${"aa".repeat(32)}` as const;
const kinds: AuditKind[] = [
	{
		...common,
		type: "penalized",
		proposalId: 1,
		orderUid: hash,
		settlementTxHash: hash,
		penaltyTxHash: hash,
	},
	{ ...common, type: "nonSettlementDebited", proposalId: 1, orderUid: hash, penaltyTxHash: hash },
	{ ...common, type: "bufferDebited", entryCount: 2, clearTxHash: hash },
];

describe("debit collection reporting", () => {
	it.each(kinds)("serializes and renders actual collection and loss for $type", async (kind) => {
		const serialized = serializeAuditKind(kind);
		expect(auditPayload(serialized)).toMatchObject({
			amount: "1000000000000000000",
			requestedAmount: "3000000000000000000",
			shortfall: "2000000000000000000",
		});
		// These financial events do not access Redis or send notifications.
		const message = await buildNotification({} as Redis, serialized, ctx);
		expect(message).toContain("Amount: 1 ETH");
		expect(message).toContain("Requested: 3 ETH");
		expect(message).toContain("Shortfall absorbed by BYOS: 2 ETH");
	});
	it("keeps historical queued financial events readable without inventing collection evidence", async () => {
		const kind: AuditKind = {
			type: "bufferDebited",
			subSolver: common.subSolver,
			amount: common.amount,
			entryCount: 1,
			clearTxHash: hash,
		};
		expect(auditPayload(serializeAuditKind(kind))).not.toHaveProperty("shortfall");
		const message = await buildNotification({} as Redis, serializeAuditKind(kind), ctx);
		expect(message).toContain("Amount:");
		expect(message).not.toContain("Requested:");
		expect(message).not.toContain("Shortfall");
	});
});
