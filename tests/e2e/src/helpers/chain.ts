/**
 * Anvil chain manipulation helpers (viem-based).
 * Ported from offline-mode/test/utils/anvil-helpers.ts (ethers → viem).
 */
import type { PublicClient } from "viem";

export async function mineBlock(client: PublicClient): Promise<void> {
	await client.request({ method: "evm_mine" as "eth_chainId" });
}
