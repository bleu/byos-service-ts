import { type ContractInteraction, TrampolineAbi } from "@byos/common";
import { type Address, encodeFunctionData } from "viem";

/** Signed self-call: the Trampoline sends its full execution-time token balance to settlement. */
export function encodeBuyTokenSweep(token: Address, trampoline: Address): ContractInteraction {
	return {
		target: trampoline,
		value: 0n,
		callData: encodeFunctionData({
			abi: TrampolineAbi,
			functionName: "sweepToken",
			args: [token],
		}),
	};
}
