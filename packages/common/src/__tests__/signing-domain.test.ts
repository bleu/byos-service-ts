import type { Address } from "viem";
import { describe, expect, it, vi } from "vitest";
import { makeProposalDomainResolver, readByosDomain } from "../signing-domain.js";

const factory: Address = "0x1111111111111111111111111111111111111111";
const instance: Address = "0x2222222222222222222222222222222222222222";
const subSolver: Address = "0x3333333333333333333333333333333333333333";
const domainFields = (address: Address) => [
	"0x0f",
	"BYOS",
	"0.1",
	1n,
	address,
	`0x${"00".repeat(32)}`,
	[],
];

describe("signing domain discovery", () => {
	it("preserves the returned deployment-time chain ID", async () => {
		const client = { readContract: vi.fn().mockResolvedValue(domainFields(instance)) };
		expect(await readByosDomain(client, instance)).toEqual({
			name: "BYOS",
			version: "0.1",
			chainId: 1n,
			verifyingContract: instance,
		});
		expect(client.readContract).toHaveBeenCalledOnce();
		expect(client.readContract).toHaveBeenCalledWith(
			expect.objectContaining({ address: instance, functionName: "eip712Domain" }),
		);
	});

	it("resolves the declared identity with the trusted factory before reading the instance domain", async () => {
		const readContract = vi
			.fn()
			.mockResolvedValueOnce(instance)
			.mockResolvedValueOnce(domainFields(instance));
		const resolve = makeProposalDomainResolver({ readContract }, factory);
		expect((await resolve(subSolver)).verifyingContract).toBe(instance);
		expect(readContract).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ address: factory, functionName: "addressOf", args: [subSolver] }),
		);
		expect(readContract).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ address: instance, functionName: "eip712Domain" }),
		);
	});

	it.each([
		["unsupported fields", ["0x1f", ...domainFields(instance).slice(1)]],
		["unexpected verifier", domainFields(factory)],
		["extensions", [...domainFields(instance).slice(0, 6), [999n]]],
	])("rejects %s instead of silently constructing another domain", async (_, fields) => {
		const client = { readContract: vi.fn().mockResolvedValue(fields) };
		await expect(readByosDomain(client, instance)).rejects.toThrow(
			"Unsupported BYOS signing domain",
		);
	});

	it("propagates unavailable domain discovery without falling back to a factory proposal domain", async () => {
		const client = { readContract: vi.fn().mockRejectedValue(new Error("RPC unavailable")) };
		await expect(makeProposalDomainResolver(client, factory)(subSolver)).rejects.toThrow(
			"RPC unavailable",
		);
	});
});
