import { BUY_ETH_ADDRESS, wrappedNativeTokenFor } from "@byos/common";

export interface TokenAllowlist {
	allows(address: string): boolean;
}

/** Native-buy markers use the wrapped native token's membership on this chain. */
export function tokenAddressForMembership(chainId: number, address: string): string {
	return address.toLowerCase() === BUY_ETH_ADDRESS.toLowerCase()
		? (wrappedNativeTokenFor(chainId)?.toLowerCase() ?? address.toLowerCase())
		: address.toLowerCase();
}

export function orderTokensAllowed(
	list: TokenAllowlist,
	order: { sellToken: string; buyToken: string },
): boolean {
	return list.allows(order.sellToken) && list.allows(order.buyToken);
}
