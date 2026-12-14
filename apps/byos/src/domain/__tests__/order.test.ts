import {
	BUY_ETH_ADDRESS,
	type CowOrder,
	OrderKind,
	OrderStatus,
	SigningScheme,
} from "@byos/common";
import { describe, expect, it } from "vitest";
import { checkEnvelope, checkProposalSlippage, type OrderRecord } from "../order.js";
import type { Proposal } from "../proposal.js";

function sampleOrder(): CowOrder {
	return {
		sellToken: "0xB1F1ee126e9c96231Cc3d3fAD7C08b4cf873b1f1",
		buyToken: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
		receiver: "0xd2e80D60aff5377587E49FF32c9bad639d6f68Bc",
		sellAmount: 1_000_000n,
		buyAmount: 980_000n,
		validTo: 1_700_000_000,
		appData: "0x0000000000000000000000000000000000000000000000000000000000000000",
		feeAmount: 0n,
		kind: OrderKind.SELL,
		partiallyFillable: false,
		signingScheme: SigningScheme.Eip712,
		signature: `0x${"ab".repeat(65)}`,
	};
}

function sampleRecord(overrides?: Partial<OrderRecord>): OrderRecord {
	return {
		order: sampleOrder(),
		preInteractions: [],
		postInteractions: [],
		erc20Balances: true,
		status: OrderStatus.OPEN,
		...overrides,
	};
}

function matchingProposal(overrides?: Partial<Proposal>): Proposal {
	return {
		id: 1,
		subSolver: "0xe05fcC23807536bEe418f142D19fa0d21BB0cfF7",
		orderUid: `0x${"ab".repeat(56)}`,
		orderUidHash: `0x${"cc".repeat(32)}`,
		sellAmount: 1_000_000n,
		minBuyAmount: 990_000n,
		quoteBuyAmount: 990_000n,
		gasLimit: 1_000_000n,
		sellToken: "0xB1F1ee126e9c96231Cc3d3fAD7C08b4cf873b1f1",
		buyToken: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
		interactions: [],
		interactionsHash: `0x${"dd".repeat(32)}`,
		validUntil: 1_700_000_000n,
		nonce: 1n,
		signature: `0x${"ee".repeat(65)}`,
		status: "submitted",
		rejectionReason: null,
		gasUsed: null,
		estimatedGas: null,
		trampoline: null,
		settlementTxHash: null,
		penaltyTxHash: null,
		pendingCancellation: false,
		simulationFailureParams: null,
		simulationBuyAmount: null,
		createdAt: new Date(0),
		statusChangedAt: new Date(0),
		sellTokenRefPrice: null,
		surplusTokenRefPrice: null,
		auctionGasPrice: null,
		clearingPrices: null,
		...overrides,
	} as Proposal;
}

describe("order envelope", () => {
	it("non-erc20 balances are rejected", () => {
		const result = checkEnvelope(sampleRecord({ erc20Balances: false }), matchingProposal());
		expect(result).toBe("UnsupportedOrder");
	});

	it("rejects mismatched sell token", () => {
		const result = checkEnvelope(
			sampleRecord(),
			matchingProposal({ sellToken: "0x0000000000000000000000000000000000000001" }),
		);
		expect(result).toBe("TokenMismatch");
	});

	it("rejects mismatched buy token", () => {
		const result = checkEnvelope(
			sampleRecord(),
			matchingProposal({ buyToken: "0x0000000000000000000000000000000000000002" }),
		);
		expect(result).toBe("TokenMismatch");
	});

	it("accepts matching tokens case-insensitively", () => {
		const result = checkEnvelope(
			sampleRecord(),
			matchingProposal({
				sellToken: "0xb1f1ee126e9c96231cc3d3fad7c08b4cf873b1f1",
				buyToken: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48",
			}),
		);
		expect(result).toBeNull();
	});

	it("rejects minBuyAmount > quoteBuyAmount", () => {
		const result = checkEnvelope(
			sampleRecord(),
			matchingProposal({ minBuyAmount: 1_000_000n, quoteBuyAmount: 900_000n }),
		);
		expect(result).toBe("AmountMismatch");
	});

	describe("fill-or-kill sell order", () => {
		it("accepts matching sell amount with equal min/max", () => {
			const result = checkEnvelope(sampleRecord(), matchingProposal());
			expect(result).toBeNull();
		});

		it("accepts matching sell amount with loose slippage", () => {
			const result = checkEnvelope(
				sampleRecord(),
				matchingProposal({ minBuyAmount: 980_000n, quoteBuyAmount: 990_000n }),
			);
			expect(result).toBeNull();
		});

		it("rejects mismatched sell amount", () => {
			const result = checkEnvelope(sampleRecord(), matchingProposal({ sellAmount: 999_999n }));
			expect(result).toBe("AmountMismatch");
		});

		it("rejects minBuyAmount below order limit", () => {
			const result = checkEnvelope(
				sampleRecord(),
				matchingProposal({ minBuyAmount: 979_999n, quoteBuyAmount: 990_000n }),
			);
			expect(result).toBe("AmountMismatch");
		});
	});

	describe("fill-or-kill buy order", () => {
		it("accepts matching buy amount with equal min/max", () => {
			const record = sampleRecord({
				order: { ...sampleOrder(), kind: OrderKind.BUY },
			});
			const proposal = matchingProposal({ minBuyAmount: 980_000n, quoteBuyAmount: 980_000n });
			expect(checkEnvelope(record, proposal)).toBeNull();
		});

		it("rejects mismatched buy amount", () => {
			const record = sampleRecord({
				order: { ...sampleOrder(), kind: OrderKind.BUY },
			});
			const proposal = matchingProposal({ minBuyAmount: 979_999n, quoteBuyAmount: 979_999n });
			expect(checkEnvelope(record, proposal)).toBe("AmountMismatch");
		});

		it("rejects minBuyAmount != quoteBuyAmount", () => {
			const record = sampleRecord({
				order: { ...sampleOrder(), kind: OrderKind.BUY },
			});
			const proposal = matchingProposal({ minBuyAmount: 970_000n, quoteBuyAmount: 980_000n });
			expect(checkEnvelope(record, proposal)).toBe("AmountMismatch");
		});
	});

	describe("partial fill sell order", () => {
		const record = sampleRecord({
			order: { ...sampleOrder(), partiallyFillable: true },
		});

		it("accepts partial fill within limit price", () => {
			// Half fill: sell 500_000, buy must be >= 500_000 * 980_000 / 1_000_000 = 490_000
			const proposal = matchingProposal({
				sellAmount: 500_000n,
				minBuyAmount: 500_000n,
				quoteBuyAmount: 500_000n,
				gasLimit: 1_000_000n,
			});
			expect(checkEnvelope(record, proposal)).toBeNull();
		});

		it("accepts partial fill with loose slippage", () => {
			const proposal = matchingProposal({
				sellAmount: 500_000n,
				minBuyAmount: 490_000n,
				quoteBuyAmount: 500_000n,
				gasLimit: 1_000_000n,
			});
			expect(checkEnvelope(record, proposal)).toBeNull();
		});

		it("rejects zero sell amount", () => {
			const proposal = matchingProposal({ sellAmount: 0n });
			expect(checkEnvelope(record, proposal)).toBe("AmountMismatch");
		});

		it("rejects sell amount exceeding order", () => {
			const proposal = matchingProposal({ sellAmount: 1_000_001n });
			expect(checkEnvelope(record, proposal)).toBe("AmountMismatch");
		});

		it("rejects quoteBuyAmount below limit price", () => {
			// proposal_maxBuy * order_sell < proposal_sell * order_buy → below limit
			const proposal = matchingProposal({
				sellAmount: 500_000n,
				minBuyAmount: 489_999n,
				quoteBuyAmount: 489_999n,
				gasLimit: 1_000_000n,
			});
			expect(checkEnvelope(record, proposal)).toBe("AmountMismatch");
		});

		it("rejects minBuyAmount below scaled limit price", () => {
			// quoteBuyAmount beats limit but minBuyAmount doesn't
			const proposal = matchingProposal({
				sellAmount: 500_000n,
				minBuyAmount: 489_999n,
				quoteBuyAmount: 500_000n,
				gasLimit: 1_000_000n,
			});
			expect(checkEnvelope(record, proposal)).toBe("AmountMismatch");
		});
	});

	describe("partial fill buy order", () => {
		const record = sampleRecord({
			order: { ...sampleOrder(), kind: OrderKind.BUY, partiallyFillable: true },
		});

		it("accepts partial fill within limit", () => {
			const proposal = matchingProposal({
				minBuyAmount: 490_000n,
				quoteBuyAmount: 490_000n,
				gasLimit: 1_000_000n,
				sellAmount: 500_000n,
			});
			expect(checkEnvelope(record, proposal)).toBeNull();
		});

		it("rejects zero buy amount", () => {
			const proposal = matchingProposal({ minBuyAmount: 0n, quoteBuyAmount: 0n });
			expect(checkEnvelope(record, proposal)).toBe("AmountMismatch");
		});

		it("rejects buy amount exceeding order", () => {
			const proposal = matchingProposal({ minBuyAmount: 980_001n, quoteBuyAmount: 980_001n });
			expect(checkEnvelope(record, proposal)).toBe("AmountMismatch");
		});

		it("rejects zero sell amount", () => {
			const proposal = matchingProposal({
				minBuyAmount: 490_000n,
				quoteBuyAmount: 490_000n,
				gasLimit: 1_000_000n,
				sellAmount: 0n,
			});
			expect(checkEnvelope(record, proposal)).toBe("AmountMismatch");
		});

		it("rejects minBuyAmount != quoteBuyAmount", () => {
			const proposal = matchingProposal({
				minBuyAmount: 480_000n,
				quoteBuyAmount: 490_000n,
				gasLimit: 1_000_000n,
				sellAmount: 500_000n,
			});
			expect(checkEnvelope(record, proposal)).toBe("AmountMismatch");
		});
	});
});

describe("checkProposalSlippage", () => {
	const NATIVE_PRICE_SCALE = 10n ** 18n;

	const sellRecord = sampleRecord();

	it("returns null for buy orders regardless of gap", () => {
		const proposal = matchingProposal({ minBuyAmount: 0n, quoteBuyAmount: 990_000n });
		const result = checkProposalSlippage(
			{ ...sellRecord, order: { ...sellRecord.order, kind: OrderKind.BUY } },
			proposal,
			NATIVE_PRICE_SCALE,
			0n, // zero bps cap — would reject any positive gap
			0n, // zero native cap
		);
		expect(result).toBeNull();
	});

	it("returns null when gap is zero", () => {
		const proposal = matchingProposal({ minBuyAmount: 990_000n, quoteBuyAmount: 990_000n });
		const result = checkProposalSlippage(sellRecord, proposal, NATIVE_PRICE_SCALE, 0n, 0n);
		expect(result).toBeNull();
	});

	it("rejects when bps cap is strictly exceeded", () => {
		// gap = 10_000, quote = 990_000 → 10_000/990_000 ≈ 101 bps > 100 bps cap
		const proposal = matchingProposal({ minBuyAmount: 980_000n, quoteBuyAmount: 990_000n });
		const result = checkProposalSlippage(
			sellRecord,
			proposal,
			NATIVE_PRICE_SCALE,
			100n, // 1% cap
			10n ** 36n, // huge native cap — only bps triggers
		);
		expect(result).toBe("ProposedSlippageOutrange");
	});

	it("passes when gap equals the bps cap exactly", () => {
		// gap = 9_900, quote = 990_000 → 9_900 * 10_000 == 990_000 * 100 (not strictly greater)
		const proposal = matchingProposal({ minBuyAmount: 980_100n, quoteBuyAmount: 990_000n });
		const result = checkProposalSlippage(
			sellRecord,
			proposal,
			NATIVE_PRICE_SCALE,
			100n,
			10n ** 36n,
		);
		expect(result).toBeNull();
	});

	it("rejects when native cap is strictly exceeded", () => {
		// nativePrice = 1 ETHER (1:1 with atoms), gap = 10_000 atoms
		// gap * ETHER = 10_000 * 1e18 > 9_999 * 1e18 = maxNative * ETHER → reject
		const proposal = matchingProposal({ minBuyAmount: 980_000n, quoteBuyAmount: 990_000n });
		const result = checkProposalSlippage(
			sellRecord,
			proposal,
			NATIVE_PRICE_SCALE,
			10_000n, // bps cap large enough to not trigger
			9_999n, // native cap: gap of 10_000 atoms at 1 ETHER exceeds this
		);
		expect(result).toBe("ProposedSlippageOutrange");
	});

	it("passes when gap is exactly at the native cap", () => {
		// gap = 10_000, nativePrice = 1 ETHER, maxNative = 10_000
		// gap * ETHER = maxNative * ETHER — not strictly greater
		const proposal = matchingProposal({ minBuyAmount: 980_000n, quoteBuyAmount: 990_000n });
		const result = checkProposalSlippage(
			sellRecord,
			proposal,
			NATIVE_PRICE_SCALE,
			10_000n,
			10_000n,
		);
		expect(result).toBeNull();
	});

	it("rejects when both caps are exceeded (bps fires first)", () => {
		const proposal = matchingProposal({ minBuyAmount: 980_000n, quoteBuyAmount: 990_000n });
		const result = checkProposalSlippage(sellRecord, proposal, NATIVE_PRICE_SCALE, 100n, 9_999n);
		expect(result).toBe("ProposedSlippageOutrange");
	});
});

describe("same-asset order rejection", () => {
	it.each([OrderKind.SELL, OrderKind.BUY])(
		"rejects %s orders for full and partial fills, regardless of casing",
		(kind) => {
			for (const partiallyFillable of [false, true]) {
				for (const buyToken of [
					sampleOrder().sellToken,
					sampleOrder().sellToken.toLowerCase() as `0x${string}`,
				]) {
					const order = { ...sampleOrder(), kind, partiallyFillable, buyToken };
					expect(checkEnvelope(sampleRecord({ order }), matchingProposal({ buyToken }))).toBe(
						"NoSameAssetOrders",
					);
				}
			}
		},
	);
});

const WETH = "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2";
const WBNB = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
describe("native and wrapped-native order rejection", () => {
	it.each([
		[1, WETH],
		[31337, WETH],
		[56, WBNB],
	])("rejects both directions on chain %s", (chainId, wrapped) => {
		for (const [sellToken, buyToken] of [
			[wrapped, BUY_ETH_ADDRESS],
			[BUY_ETH_ADDRESS, wrapped],
		] as const) {
			for (const kind of [OrderKind.SELL, OrderKind.BUY]) {
				for (const partiallyFillable of [false, true]) {
					const order = {
						...sampleOrder(),
						sellToken: sellToken.toLowerCase() as `0x${string}`,
						buyToken: buyToken as `0x${string}`,
						kind,
						partiallyFillable,
					};
					expect(checkEnvelope(sampleRecord({ order }), matchingProposal(order), chainId)).toBe(
						"NoSameAssetOrders",
					);
				}
			}
		}
	});
	it("keeps native buys of a different asset supported", () => {
		const order = { ...sampleOrder(), buyToken: BUY_ETH_ADDRESS as `0x${string}` };
		expect(checkEnvelope(sampleRecord({ order }), matchingProposal(order), 1)).toBeNull();
	});
	it("does not treat another chain's wrapped token as native", () => {
		const order = {
			...sampleOrder(),
			sellToken: WBNB as `0x${string}`,
			buyToken: BUY_ETH_ADDRESS as `0x${string}`,
		};
		expect(checkEnvelope(sampleRecord({ order }), matchingProposal(order), 1)).toBeNull();
	});
});
