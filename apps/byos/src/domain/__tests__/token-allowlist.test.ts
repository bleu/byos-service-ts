import { BUY_ETH_ADDRESS, wrappedNativeTokenFor } from "@byos/common";
import { expect, it } from "vitest";
import { orderTokensAllowed, tokenAddressForMembership } from "../token-allowlist.js";

it("requires both endpoint tokens even when one is allowed", () => {
	const list = { allows: (address: string) => address === "allowed" };
	expect(orderTokensAllowed(list, { sellToken: "allowed", buyToken: "unknown" })).toBe(false);
	expect(orderTokensAllowed(list, { sellToken: "unknown", buyToken: "allowed" })).toBe(false);
	expect(orderTokensAllowed(list, { sellToken: "allowed", buyToken: "allowed" })).toBe(true);
});
it("normalizes native markers using this chain's wrapped native token", () => {
	for (const chainId of [1, 56, 43114]) {
		expect(tokenAddressForMembership(chainId, BUY_ETH_ADDRESS)).toBe(
			wrappedNativeTokenFor(chainId)?.toLowerCase(),
		);
	}
	expect(tokenAddressForMembership(1, `0x${"AB".repeat(20)}`)).toBe(`0x${"ab".repeat(20)}`);
});
