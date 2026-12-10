/** EnsoBuild/shortcuts-client-contracts, src/AbstractEnsoShortcuts.sol and src/EnsoShortcuts.sol. */
export const ensoShortcutsAbi = [
	{
		type: "function",
		name: "executor",
		inputs: [],
		outputs: [{ type: "address" }],
		stateMutability: "view",
	},
	{
		type: "function",
		name: "executeShortcut",
		stateMutability: "payable",
		inputs: [
			{ name: "accountId", type: "bytes32" },
			{ name: "requestId", type: "bytes32" },
			{ name: "commands", type: "bytes32[]" },
			{ name: "state", type: "bytes[]" },
		],
		outputs: [{ name: "response", type: "bytes[]" }],
	},
] as const;
