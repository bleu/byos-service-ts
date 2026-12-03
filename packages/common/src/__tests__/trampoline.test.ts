import type { Address, Hex } from "viem";
import { decodeFunctionData, keccak256, toHex } from "viem";
import { describe, expect, it } from "vitest";
import { TrampolineAbi } from "../abis/trampoline.js";
import { TrampolineFactoryAbi } from "../abis/trampoline-factory.js";
import { encodeTrampolineInteractions } from "../trampoline.js";
import type { ContractInteraction, Proposal } from "../types.js";

function sampleProposal(): Proposal {
	return {
		orderUidHash: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		sellToken,
		buyToken,
		sellAmount: 1_000_000n,
		minBuyAmount: 990_000n,
		quoteBuyAmount: 990_000n,
		validUntil: 1_700_000_000n,
		nonce: 1n,
	};
}

function sampleInteractions(): ContractInteraction[] {
	return [
		{
			target: "0x0000000000000000000000000000000000000042",
			value: 0n,
			callData: "0xabcdef",
		},
	];
}

const trampoline = {
	address: "0x0000000000000000000000000000000000001234",
	factory: "0x0000000000000000000000000000000000001235",
	subSolver: "0x0000000000000000000000000000000000001236",
} as const;
const sellToken: Address = "0x0000000000000000000000000000000000005678";
const buyToken: Address = "0x0000000000000000000000000000000000009abc";
const signature: Hex = `0x${"00".repeat(65)}`;

describe("trampoline encoding", () => {
	it("ensures deployment before funding the Trampoline", () => {
		const [ensureDeployed, transfer, execute] = encodeTrampolineInteractions(
			trampoline,
			sampleProposal(),
			sampleInteractions(),
			signature,
		);
		expect(ensureDeployed.target).toBe(trampoline.factory);
		expect(ensureDeployed.value).toBe(0n);
		expect(
			decodeFunctionData({ abi: TrampolineFactoryAbi, data: ensureDeployed.callData }),
		).toMatchObject({
			functionName: "ensureDeployed",
			args: [trampoline.subSolver],
		});
		expect(transfer.target.toLowerCase()).toBe(sellToken.toLowerCase());
		expect(execute.target).toBe(trampoline.address);
	});
	it("transfer calldata has correct selector (0xa9059cbb)", () => {
		const [, transfer] = encodeTrampolineInteractions(
			trampoline,
			sampleProposal(),
			sampleInteractions(),
			signature,
		);

		expect(transfer.target.toLowerCase()).toBe(sellToken.toLowerCase());
		expect(transfer.value).toBe(0n);
		expect(transfer.callData.slice(0, 10)).toBe("0xa9059cbb");
	});

	it("execute calldata has correct selector", () => {
		const [, , execute] = encodeTrampolineInteractions(
			trampoline,
			sampleProposal(),
			sampleInteractions(),
			signature,
		);

		expect(execute.target.toLowerCase()).toBe(trampoline.address.toLowerCase());
		expect(execute.value).toBe(0n);

		// Verify selector matches keccak256 of the function signature
		const expectedSelector = keccak256(
			toHex(
				"execute((bytes32,address,address,uint256,uint256,uint256,uint256,uint256),(address,uint256,bytes)[],bytes)",
			),
		).slice(0, 10);
		expect(execute.callData.slice(0, 10)).toBe(expectedSelector);
	});

	it("execute calldata round-trips through ABI decode", () => {
		const proposal = sampleProposal();
		const interactions = sampleInteractions();
		const sig: Hex = `0x${"01".repeat(65)}`;

		const [, , execute] = encodeTrampolineInteractions(trampoline, proposal, interactions, sig);

		const decoded = decodeFunctionData({
			abi: TrampolineAbi,
			data: execute.callData,
		});

		expect(decoded.functionName).toBe("execute");
		const [decodedProposal, decodedInteractions, decodedSig] = decoded.args;

		expect(decodedProposal.orderUidHash).toBe(proposal.orderUidHash);
		expect(decodedProposal.sellToken.toLowerCase()).toBe(proposal.sellToken.toLowerCase());
		expect(decodedProposal.buyToken.toLowerCase()).toBe(proposal.buyToken.toLowerCase());
		expect(decodedProposal.sellAmount).toBe(proposal.sellAmount);
		expect(decodedProposal.minBuyAmount).toBe(proposal.minBuyAmount);
		expect(decodedProposal.quoteBuyAmount).toBe(proposal.quoteBuyAmount);
		expect(decodedProposal.validUntil).toBe(proposal.validUntil);
		expect(decodedProposal.nonce).toBe(proposal.nonce);
		expect(decodedInteractions).toHaveLength(1);
		expect(decodedInteractions[0]?.target.toLowerCase()).toBe(
			interactions[0]?.target.toLowerCase(),
		);
		expect(decodedSig.toLowerCase()).toBe(sig.toLowerCase());
	});

	it("encodes with empty interactions", () => {
		const [, , execute] = encodeTrampolineInteractions(trampoline, sampleProposal(), [], signature);

		const decoded = decodeFunctionData({
			abi: TrampolineAbi,
			data: execute.callData,
		});
		const [, decodedInteractions] = decoded.args;
		expect(decodedInteractions).toHaveLength(0);
	});
});
