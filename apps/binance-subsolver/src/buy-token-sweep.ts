import { type BuyTokenSweep, resolveEnsoBuyTokenSweep } from "@byos/subsolver-core";
import type { PublicClient } from "viem";
import type { Config } from "./config.js";

export { type BuyTokenSweep, encodeBuyTokenSweep } from "@byos/subsolver-core";

export async function resolveBuyTokenSweep(
	config: Pick<Config, "shouldSweepBuyTokens" | "weirollContract">,
	client: Pick<PublicClient, "readContract" | "getCode">,
): Promise<BuyTokenSweep | undefined> {
	if (!config.shouldSweepBuyTokens) return undefined;
	if (!config.weirollContract) {
		throw new Error("WEIROLL_CONTRACT is required when buy-token sweeping is enabled");
	}
	return resolveEnsoBuyTokenSweep(config.weirollContract, client);
}
