import { TrampolineAbi } from "@byos/common";
import { decodeFunctionData, toFunctionSelector } from "viem";
import { describe, expect, it } from "vitest";
import { encodeBuyTokenSweep } from "./buy-token-sweep.js";

const trampoline = "0x0000000000000000000000000000000000000001";
const token = "0x0000000000000000000000000000000000000002";

describe("Trampoline buy-token sweep", () => {
	it("encodes the contracts helper as a zero-value self-call with no fixed amount or recipient", () => {
		const sweep = encodeBuyTokenSweep(token, trampoline);
		expect(sweep.target).toBe(trampoline);
		expect(sweep.value).toBe(0n);
		expect(sweep.callData.slice(0, 10)).toBe(toFunctionSelector("sweepToken(address)"));
		expect(decodeFunctionData({ abi: TrampolineAbi, data: sweep.callData })).toEqual({
			functionName: "sweepToken",
			args: [token],
		});
	});
});
