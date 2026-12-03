import { describe, expect, it } from "vitest";
import { bufferDebit, nonSettlementDebit, revertDebit } from "../penalty.js";

describe("penalty", () => {
	it("revert debit is settlement cost plus c_l", () => {
		expect(revertDebit(50_000n, 10_000_000_000_000_000n)).toBe(10_000_000_000_050_000n);
	});

	it.each([
		{ cap: 10_000_000_000_000_000n, gasPrice: 1_000_000_000n, expected: 10_025_000_000_000_000n },
		{ cap: 0n, gasPrice: 2n, expected: 50_000n },
		{ cap: 15n, gasPrice: 0n, expected: 15n },
		{ cap: 0n, gasPrice: 0n, expected: 0n },
		{ cap: 2n ** 128n, gasPrice: 2n ** 64n, expected: 2n ** 128n + 25_000n * 2n ** 64n },
	])(
		"non-settlement debit adds the cancellation gas allowance ($cap, $gasPrice)",
		({ cap, gasPrice, expected }) => {
			expect(nonSettlementDebit(cap, gasPrice)).toBe(expected);
		},
	);

	it("buffer debit converts gap to ETH via ref price", () => {
		const gap = 1_000_000n; // 1M buy-token atoms
		const refPrice = 500_000_000_000_000_000n; // 0.5 ETH per token unit
		expect(bufferDebit(gap, refPrice)).toBe(500_000n);
	});

	it("buffer debit is zero when gap is zero", () => {
		expect(bufferDebit(0n, 1_000_000_000_000_000_000n)).toBe(0n);
	});
});
