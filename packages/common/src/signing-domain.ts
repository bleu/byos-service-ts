import type { Address, PublicClient, TypedDataDomain } from "viem";
import { TrampolineFactoryAbi } from "./abis/trampoline-factory.js";

/** Read the frozen ERC-5267 fields instead of substituting the current RPC chain ID. */
export async function readByosDomain(
	client: Pick<PublicClient, "readContract">,
	address: Address,
): Promise<TypedDataDomain> {
	const [fields, name, version, chainId, verifyingContract, , extensions] =
		await client.readContract({ address, abi: TrampolineFactoryAbi, functionName: "eip712Domain" });
	if (
		fields !== "0x0f" ||
		extensions.length !== 0 ||
		verifyingContract.toLowerCase() !== address.toLowerCase()
	) {
		throw new Error(`Unsupported BYOS signing domain at ${address}`);
	}
	return { name, version, chainId, verifyingContract };
}

export type ProposalDomainResolver = (subSolver: Address) => Promise<TypedDataDomain>;

/** Resolve the instance from the trusted factory, never from an untrusted request. */
export function makeProposalDomainResolver(
	client: Pick<PublicClient, "readContract">,
	factory: Address,
): ProposalDomainResolver {
	return async (subSolver) => {
		const instance = await client.readContract({
			address: factory,
			abi: TrampolineFactoryAbi,
			functionName: "addressOf",
			args: [subSolver],
		});
		return readByosDomain(client, instance);
	};
}
