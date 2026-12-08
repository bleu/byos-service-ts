import type { Context } from "hono";
import { AppError, Kind } from "./error.js";

export interface ProposalPayloadLimits {
	bodyBytes: number;
	interactions: number;
	callDataBytes: number;
	totalCallDataBytes: number;
	u256Digits: number;
}

/** Shared by startup configuration and apps constructed directly in tests. */
export const DEFAULT_PROPOSAL_PAYLOAD_LIMITS: ProposalPayloadLimits = {
	bodyBytes: 256 * 1024,
	interactions: 32,
	callDataBytes: 16 * 1024,
	totalCallDataBytes: 64 * 1024,
	u256Digits: 78,
};

/** Count actual bytes before parsing, regardless of Content-Length or chunking. */
export async function readProposalJson(c: Context, maxBytes: number): Promise<unknown> {
	const tooLarge = () => new AppError(Kind.PayloadTooLarge);
	const declared = c.req.header("Content-Length");
	if (declared && Number(declared) > maxBytes) throw tooLarge();
	const reader = c.req.raw.body?.getReader();
	if (!reader) throw new AppError(Kind.BadRequest, "Malformed JSON");
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > maxBytes) {
				void reader.cancel().catch(() => {});
				throw tooLarge();
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	try {
		return JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
	} catch {
		throw new AppError(Kind.BadRequest, "Malformed JSON");
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Cheap shape/length checks before Zod walks arrays or converts/hashes fields.
 * Grammar and numeric range checks remain in the shared request schema. */
export function enforceProposalPayloadLimits(raw: unknown, limits: ProposalPayloadLimits): void {
	if (!isRecord(raw)) return;
	const invalid = (field: string): never => {
		throw new AppError(Kind.BadRequest, `invalid ${field}`);
	};
	for (const field of ["sellAmount", "minBuyAmount", "quoteBuyAmount", "validUntil", "nonce"]) {
		const value = raw[field];
		if (typeof value === "string" && value.length > limits.u256Digits) invalid(field);
	}
	// Preserve EOA and EIP-1271 signature policies, but reject lengths before
	// schema validation and interactionsHash computation.
	if (typeof raw.signature === "string") {
		const digits = raw.signature.length - (raw.signature.startsWith("0x") ? 2 : 0);
		if (digits % 2 !== 0 || !/^(0x)?[0-9a-fA-F]*$/.test(raw.signature)) invalid("signature");
		if (raw.subSolverAddress === undefined ? digits !== 130 : digits === 0 || digits > 8192) {
			throw new AppError(Kind.InvalidSignature);
		}
	}
	if (!Array.isArray(raw.interactions)) return;
	if (raw.interactions.length > limits.interactions) invalid("interactions");
	let totalBytes = 0;
	for (const [index, interaction] of raw.interactions.entries()) {
		if (!isRecord(interaction)) continue;
		if (typeof interaction.value === "string" && interaction.value.length > limits.u256Digits) {
			invalid(`interactions.${index}.value`);
		}
		if (typeof interaction.callData !== "string") continue;
		const digits = interaction.callData.length - (interaction.callData.startsWith("0x") ? 2 : 0);
		const bytes = Math.ceil(digits / 2);
		if (bytes > limits.callDataBytes) invalid(`interactions.${index}.callData`);
		totalBytes += bytes;
		if (totalBytes > limits.totalCallDataBytes) invalid("interactions");
	}
}
