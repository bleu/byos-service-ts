import type { ContractInteraction } from "@byos/common";
import {
	type Address,
	concatHex,
	encodeAbiParameters,
	encodeFunctionData,
	erc20Abi,
	type Hex,
	isAddressEqual,
	maxUint256,
	type PublicClient,
	toFunctionSelector,
	zeroAddress,
	zeroHash,
} from "viem";
import { ensoRouterAbi } from "./abis/enso-router.js";
import { ensoShortcutsAbi } from "./abis/enso-shortcuts.js";
import type { Config } from "./config.js";

export interface BuyTokenSweep {
	router: Address;
	/** The contract issuing transferFrom, not the router receiving the route call. */
	executor: Address;
}

/** Resolve deployment metadata once at startup, outside proposal generation. */
export async function resolveBuyTokenSweep(
	config: Pick<Config, "shouldSweepBuyTokens" | "weirollContract">,
	client: Pick<PublicClient, "readContract" | "getCode">,
): Promise<BuyTokenSweep | undefined> {
	if (!config.shouldSweepBuyTokens) return undefined;
	const router = config.weirollContract;
	if (!router) throw new Error("WEIROLL_CONTRACT is required when buy-token sweeping is enabled");
	const executor = await client.readContract({
		address: router,
		abi: ensoRouterAbi,
		functionName: "shortcuts",
	});
	if (isAddressEqual(executor, zeroAddress))
		throw new Error("WEIROLL_CONTRACT returned a zero Weiroll executor");
	const [code, authorizedRouter] = await Promise.all([
		client.getCode({ address: executor }),
		client.readContract({ address: executor, abi: ensoShortcutsAbi, functionName: "executor" }),
	]);
	if (!code || code === "0x" || !isAddressEqual(authorizedRouter, router)) {
		throw new Error(
			"WEIROLL_CONTRACT must be an Enso router with a deployed executor authorized for that router",
		);
	}
	return { router, executor };
}

/** Read the post-swap balance and transfer it in the same settlement. */
export function encodeBuyTokenSweep(
	sweep: BuyTokenSweep,
	token: Address,
	trampoline: Address,
	settlement: Address,
): ContractInteraction[] {
	// Weiroll short command: selector (4), flags (1), input indices (6), output index (1), target (20).
	// State slots: 0 = trampoline, 1 = settlement, 2 = balance (filled by STATICCALL).
	const commands: Hex[] = [
		concatHex([toFunctionSelector("balanceOf(address)"), "0x02", "0x00ffffffffff", "0x02", token]),
		concatHex([
			toFunctionSelector("transferFrom(address,address,uint256)"),
			"0x01",
			"0x000102ffffff",
			"0xff",
			token,
		]),
	];
	const state = [
		encodeAbiParameters([{ type: "address" }], [trampoline]),
		encodeAbiParameters([{ type: "address" }], [settlement]),
		encodeAbiParameters([{ type: "uint256" }], [0n]),
	];
	const program = encodeFunctionData({
		abi: ensoShortcutsAbi,
		functionName: "executeShortcut",
		args: [zeroHash, zeroHash, commands, state],
	});
	const approve = (amount: bigint): ContractInteraction => ({
		target: token,
		value: 0n,
		callData: encodeFunctionData({
			abi: erc20Abi,
			functionName: "approve",
			args: [sweep.executor, amount],
		}),
	});
	return [
		approve(maxUint256),
		{
			target: sweep.router,
			value: 0n,
			// No router-funded inputs: the program pulls the dynamic amount from the trampoline.
			callData: encodeFunctionData({
				abi: ensoRouterAbi,
				functionName: "routeMulti",
				args: [[], program],
			}),
		},
		// A public executor must never retain an allowance over future trampoline balances.
		approve(0n),
	];
}
