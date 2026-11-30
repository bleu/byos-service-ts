import { type PublicClient, zeroAddress } from "viem";
import { describe, expect, it, vi } from "vitest";
import { resolveBuyTokenSweep } from "./buy-token-sweep.js";

const router = "0xF75584eF6673aD213a685a1B58Cc0330B8eA22Cf";
const executor = "0x4Fe93ebC4Ce6Ae4f81601cC7Ce7139023919E003";

function client(executorAddress = executor, authorizedRouter = router, code = "0x1234") {
	return {
		readContract: vi
			.fn()
			.mockResolvedValueOnce(executorAddress)
			.mockResolvedValueOnce(authorizedRouter),
		getCode: vi.fn().mockResolvedValue(code),
	};
}

function resolve(rpc: ReturnType<typeof client>, enabled = true) {
	return resolveBuyTokenSweep(
		{ shouldSweepBuyTokens: enabled, weirollContract: router },
		rpc as unknown as Pick<PublicClient, "readContract" | "getCode">,
	);
}

describe("Weiroll deployment resolution", () => {
	it("does no RPC when sweeping is disabled", async () => {
		const rpc = client();
		expect(await resolve(rpc, false)).toBeUndefined();
		expect(rpc.readContract).not.toHaveBeenCalled();
		expect(rpc.getCode).not.toHaveBeenCalled();
	});

	it("resolves the spender separately from the router", async () => {
		const rpc = client();
		expect(await resolve(rpc)).toEqual({ router, executor });
		expect(rpc.readContract).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({ address: router, functionName: "shortcuts" }),
		);
		expect(rpc.readContract).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({ address: executor, functionName: "executor" }),
		);
	});

	it.each([
		[zeroAddress, router, "0x1234"],
		[executor, router, "0x"],
		[executor, zeroAddress, "0x1234"],
	])("rejects an unusable deployment %s / %s / %s", async (address, authorizedRouter, code) => {
		await expect(resolve(client(address, authorizedRouter, code))).rejects.toThrow(
			/WEIROLL_CONTRACT/,
		);
	});

	it("fails startup if the configured contract cannot resolve an executor", async () => {
		const rpc = client();
		rpc.readContract.mockReset().mockRejectedValue(new Error("execution reverted"));
		await expect(resolve(rpc)).rejects.toThrow("execution reverted");
	});
});
