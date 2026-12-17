import { describe, expect, it } from "vitest";

import {
	createProposalRequestSchema,
	createProposalResponseSchema,
	getProposalResponseSchema,
	hexString,
	isTerminalStatus,
	listProposalsResponseSchema,
	rejectionReasonSchema,
	Status,
	statusSchema,
	u256String,
} from "../dto.js";

describe("bounded wire primitives", () => {
	it("requires a positive uint256 gas commitment without throwing on malformed input", () => {
		const schema = createProposalRequestSchema.shape.gasLimit;
		for (const value of [
			undefined,
			null,
			"",
			"0",
			"-1",
			"0x100",
			"oops",
			"1".repeat(100_000),
			(2n ** 256n).toString(),
		]) {
			expect(schema.safeParse(value).success).toBe(false);
		}
		expect(schema.parse("1")).toBe("1");
		expect(schema.parse((2n ** 256n - 1n).toString())).toBe((2n ** 256n - 1n).toString());
	});
	it("rejects long decimal strings without attempting an unbounded conversion", () => {
		expect(u256String.safeParse("1".repeat(100_000)).success).toBe(false);
		expect(u256String.safeParse((2n ** 256n - 1n).toString()).success).toBe(true);
		expect(u256String.safeParse((2n ** 256n).toString()).success).toBe(false);
	});

	it("validates long hex without a stack overflow and preserves byte grammar", () => {
		expect(hexString.safeParse(`0x${"ab".repeat(100_000)}`).success).toBe(true);
		for (const value of ["0xabc", "abc", "0xzz", "0Xab"]) {
			expect(hexString.safeParse(value).success).toBe(false);
		}
		for (const value of ["", "0x", "abcd", "0xabCD"]) {
			expect(hexString.safeParse(value).success).toBe(true);
		}
	});
});

describe("DTO schemas", () => {
	describe("createProposalRequestSchema", () => {
		it("accepts a valid request", () => {
			const result = createProposalRequestSchema.safeParse({
				orderUid: `0x${"ab".repeat(56)}`,
				sellToken: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
				buyToken: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
				sellAmount: "1000000000000000000",
				minBuyAmount: "5000000",
				quoteBuyAmount: "5000000",
				gasLimit: "1000000",
				interactions: [
					{
						target: "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D",
						value: "0",
						callData: "0xabcdef",
					},
				],
				validUntil: "1750000000",
				nonce: "0",
				signature: `0x${"ab".repeat(65)}`,
				subSolverAddress: "0x1111111111111111111111111111111111111111",
			});
			expect(result.success).toBe(true);
		});

		it("rejects missing fields", () => {
			const result = createProposalRequestSchema.safeParse({
				orderUid: "0xabc",
			});
			expect(result.success).toBe(false);
		});

		it("rejects invalid interaction target", () => {
			const result = createProposalRequestSchema.safeParse({
				orderUid: `0x${"ab".repeat(56)}`,
				sellAmount: "1000",
				minBuyAmount: "500",
				quoteBuyAmount: "500",
				gasLimit: "1000000",
				interactions: [
					{
						target: "not-an-address",
						value: "0",
						callData: "0x",
					},
				],
				validUntil: "1750000000",
				nonce: "0",
				signature: `0x${"ab".repeat(65)}`,
				subSolverAddress: "0x1111111111111111111111111111111111111111",
			});
			expect(result.success).toBe(false);
		});
	});

	describe("createProposalResponseSchema", () => {
		it("accepts a valid response", () => {
			const result = createProposalResponseSchema.safeParse({ id: 42 });
			expect(result.success).toBe(true);
		});
	});

	describe("statusSchema", () => {
		it("accepts all known statuses", () => {
			for (const status of Object.values(Status)) {
				expect(statusSchema.safeParse(status).success).toBe(true);
			}
		});

		it("rejects unknown status", () => {
			expect(statusSchema.safeParse("nonexistent").success).toBe(false);
		});
	});

	describe("isTerminalStatus", () => {
		it("submitted is not terminal", () => {
			expect(isTerminalStatus(Status.Submitted)).toBe(false);
		});

		it("candidate is not terminal", () => {
			expect(isTerminalStatus(Status.Candidate)).toBe(false);
		});

		const terminalStatuses = [
			Status.Rejected,
			Status.Settled,
			Status.SettleFailed,
			Status.SimFailed,
			Status.Cancelled,
			Status.Lost,
		] as const;

		for (const status of terminalStatuses) {
			it(`${status} is terminal`, () => {
				expect(isTerminalStatus(status)).toBe(true);
			});
		}
	});

	describe("getProposalResponseSchema", () => {
		it("accepts a full response with optional fields", () => {
			const result = getProposalResponseSchema.safeParse({
				id: 1,
				subSolver: "0xe05fcC23807536bEe418f142D19fa0d21BB0cfF7",
				orderUid: `0x${"ab".repeat(56)}`,
				sellAmount: "1000000",
				minBuyAmount: "990000",
				quoteBuyAmount: "990000",
				gasLimit: "1000000",
				validUntil: "1750000000",
				status: "candidate",
				rejectionReason: undefined,
				settlementTxHash: `0x${"cd".repeat(32)}`,
			});
			expect(result.success).toBe(true);
		});

		it("accepts a response without optional fields", () => {
			const result = getProposalResponseSchema.safeParse({
				id: 1,
				subSolver: "0xe05fcC23807536bEe418f142D19fa0d21BB0cfF7",
				orderUid: `0x${"ab".repeat(56)}`,
				sellAmount: "1000000",
				minBuyAmount: "990000",
				quoteBuyAmount: "990000",
				gasLimit: "1000000",
				validUntil: "1750000000",
				status: "submitted",
			});
			expect(result.success).toBe(true);
		});
	});

	describe("listProposalsResponseSchema", () => {
		it("accepts a valid list", () => {
			const result = listProposalsResponseSchema.safeParse({
				proposals: [
					{
						id: 1,
						subSolver: "0xe05fcC23807536bEe418f142D19fa0d21BB0cfF7",
						validUntil: "1750000000",
						status: "submitted",
					},
				],
			});
			expect(result.success).toBe(true);
		});

		it("accepts an empty list", () => {
			const result = listProposalsResponseSchema.safeParse({
				proposals: [],
			});
			expect(result.success).toBe(true);
		});
	});
});

// Ported from the Rust edge-parser tests (byos infra/api/dto.rs): the wire
// grammar for amounts and byte strings must reject what parse_u256/parse_hex
// reject and accept what they accept.
describe("wire grammar", () => {
	const valid = {
		orderUid: `0x${"ab".repeat(56)}`,
		sellToken: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
		buyToken: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
		sellAmount: "1000000000000000000",
		minBuyAmount: "5000000",
		quoteBuyAmount: "5000000",
		gasLimit: "1000000",
		interactions: [
			{
				target: "0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D",
				value: "0",
				callData: "0xabcdef",
			},
		],
		validUntil: "1750000000",
		nonce: "0",
		signature: `0x${"ab".repeat(65)}`,
		subSolverAddress: "0x1111111111111111111111111111111111111111",
	};

	function accepts(overrides: Record<string, unknown>): boolean {
		return createProposalRequestSchema.safeParse({ ...valid, ...overrides }).success;
	}

	function withCallData(callData: string) {
		return { interactions: [{ ...valid.interactions[0], callData }] };
	}

	it("requires a declared sub-solver to select the instance signing domain", () => {
		expect(accepts({})).toBe(true);
		expect(accepts({ subSolverAddress: undefined })).toBe(false);
		expect(accepts({ subSolverAddress: "0x1234" })).toBe(false);
	});

	it("hex accepts a bare prefix as empty", () => {
		// An interaction with no calldata is a plain value transfer.
		expect(accepts(withCallData("0x"))).toBe(true);
		expect(accepts(withCallData(""))).toBe(true);
	});

	it("hex rejects an odd digit count", () => {
		expect(accepts(withCallData("0xabc"))).toBe(false);
		expect(accepts(withCallData("abc"))).toBe(false);
	});

	it("hex rejects non-hex digits", () => {
		expect(accepts(withCallData("0xzz"))).toBe(false);
		expect(accepts(withCallData("0x 1"))).toBe(false);
	});

	it("hex accepts a missing 0x prefix", () => {
		expect(accepts(withCallData("abcd"))).toBe(true);
		expect(accepts({ signature: "ab".repeat(65) })).toBe(true);
		expect(accepts({ orderUid: "ab".repeat(56) })).toBe(true);
	});

	it("u256 keeps leading zeros and rejects other shapes", () => {
		expect(accepts({ sellAmount: "000123" })).toBe(true);
		// Hex is the wrong base here — amounts are decimal on the wire
		// (ADR-0005), so 0x10 must not silently read as 16.
		expect(accepts({ sellAmount: "0x10" })).toBe(false);
		expect(accepts({ sellAmount: "-1" })).toBe(false);
		expect(accepts({ sellAmount: "1.5" })).toBe(false);
		expect(accepts({ sellAmount: " 1" })).toBe(false);
	});

	it("u256 reads an empty string as zero", () => {
		// Pins the upstream ruint behaviour the Rust test documents.
		expect(accepts({ sellAmount: "" })).toBe(true);
		expect(BigInt("")).toBe(0n);
	});

	it("u256 rejects a value past the maximum", () => {
		const max = (2n ** 256n - 1n).toString();
		expect(accepts({ sellAmount: max })).toBe(true);
		expect(accepts({ sellAmount: (2n ** 256n).toString() })).toBe(false);
	});

	it("orderUid must be exactly 56 bytes", () => {
		expect(accepts({ orderUid: `0x${"ab".repeat(55)}` })).toBe(false);
		expect(accepts({ orderUid: `0x${"ab".repeat(57)}` })).toBe(false);
	});
});

describe("historical rejection compatibility", () => {
	it.each(["TradeValueCapExceeded", "InflightPriceUnavailable"])(
		"reads deprecated %s responses",
		(reason) => {
			expect(rejectionReasonSchema.parse(reason)).toBe(reason);
		},
	);
});

describe("simulation rejection response compatibility", () => {
	const response = {
		id: 1,
		subSolver: `0x${"ab".repeat(20)}`,
		orderUid: `0x${"ab".repeat(56)}`,
		sellAmount: "100",
		minBuyAmount: "99",
		quoteBuyAmount: "99",
		gasLimit: "1000000",
		validUntil: "1750000000",
	};
	it.each(["ERC20: insufficient allowance", "0xdeadbeef", `${"😀".repeat(200)}...`])(
		"accepts simulation diagnostic %s",
		(rejectionReason) => {
			expect(
				getProposalResponseSchema.safeParse({ ...response, status: "simFailed", rejectionReason })
					.success,
			).toBe(true);
		},
	);
	it("rejects oversized simulation diagnostics and unknown lifecycle reasons", () => {
		expect(
			getProposalResponseSchema.safeParse({
				...response,
				status: "simFailed",
				rejectionReason: "x".repeat(204),
			}).success,
		).toBe(false);
		expect(
			getProposalResponseSchema.safeParse({
				...response,
				status: "rejected",
				rejectionReason: "not-a-lifecycle-reason",
			}).success,
		).toBe(false);
	});
});

it("accepts NoSameAssetOrders as a typed rejection reason", () => {
	expect(rejectionReasonSchema.parse("NoSameAssetOrders")).toBe("NoSameAssetOrders");
});
