/** EnsoBuild/shortcuts-client-contracts, src/router/EnsoRouter.sol. */
export const ensoRouterAbi = [
	{
		type: "function",
		name: "shortcuts",
		inputs: [],
		outputs: [{ type: "address" }],
		stateMutability: "view",
	},
	{
		type: "function",
		name: "routeMulti",
		stateMutability: "payable",
		inputs: [
			{
				name: "tokensIn",
				type: "tuple[]",
				components: [
					{ name: "tokenType", type: "uint8" },
					{ name: "data", type: "bytes" },
				],
			},
			{ name: "data", type: "bytes" },
		],
		outputs: [{ name: "response", type: "bytes" }],
	},
] as const;
