// Generated from byos-contracts; source revision: contracts-artifacts.json.

export const proposalComponents = [
	{
		name: "orderUidHash",
		type: "bytes32",
		internalType: "bytes32",
	},
	{
		name: "sellToken",
		type: "address",
		internalType: "address",
	},
	{
		name: "buyToken",
		type: "address",
		internalType: "address",
	},
	{
		name: "sellAmount",
		type: "uint256",
		internalType: "uint256",
	},
	{
		name: "minBuyAmount",
		type: "uint256",
		internalType: "uint256",
	},
	{
		name: "quoteBuyAmount",
		type: "uint256",
		internalType: "uint256",
	},
	{
		name: "validUntil",
		type: "uint256",
		internalType: "uint256",
	},
	{
		name: "nonce",
		type: "uint256",
		internalType: "uint256",
	},
] as const;

export const interactionComponents = [
	{
		name: "target",
		type: "address",
		internalType: "address",
	},
	{
		name: "value",
		type: "uint256",
		internalType: "uint256",
	},
	{
		name: "callData",
		type: "bytes",
		internalType: "bytes",
	},
] as const;

export const TrampolineAbi = [
	{
		type: "constructor",
		inputs: [
			{
				name: "_subSolver",
				type: "address",
				internalType: "address",
			},
			{
				name: "_settlement",
				type: "address",
				internalType: "address",
			},
			{
				name: "_domainSeparator",
				type: "bytes32",
				internalType: "bytes32",
			},
			{
				name: "_escrow",
				type: "address",
				internalType: "address",
			},
		],
		stateMutability: "nonpayable",
	},
	{
		type: "receive",
		stateMutability: "payable",
	},
	{
		type: "function",
		name: "DOMAIN_SEPARATOR",
		inputs: [],
		outputs: [
			{
				name: "",
				type: "bytes32",
				internalType: "bytes32",
			},
		],
		stateMutability: "view",
	},
	{
		type: "function",
		name: "ESCROW",
		inputs: [],
		outputs: [
			{
				name: "",
				type: "address",
				internalType: "address",
			},
		],
		stateMutability: "view",
	},
	{
		type: "function",
		name: "SETTLEMENT",
		inputs: [],
		outputs: [
			{
				name: "",
				type: "address",
				internalType: "address",
			},
		],
		stateMutability: "view",
	},
	{
		type: "function",
		name: "SUB_SOLVER",
		inputs: [],
		outputs: [
			{
				name: "",
				type: "address",
				internalType: "address",
			},
		],
		stateMutability: "view",
	},
	{
		type: "function",
		name: "cancelNonces",
		inputs: [
			{
				name: "_nonces",
				type: "uint256[]",
				internalType: "uint256[]",
			},
		],
		outputs: [],
		stateMutability: "nonpayable",
	},
	{
		type: "function",
		name: "claimToken",
		inputs: [
			{
				name: "_token",
				type: "address",
				internalType: "address",
			},
			{
				name: "_recipient",
				type: "address",
				internalType: "address",
			},
		],
		outputs: [],
		stateMutability: "nonpayable",
	},
	{
		type: "function",
		name: "claimTokens",
		inputs: [
			{
				name: "_tokens",
				type: "address[]",
				internalType: "address[]",
			},
			{
				name: "_recipient",
				type: "address",
				internalType: "address",
			},
		],
		outputs: [],
		stateMutability: "nonpayable",
	},
	{
		type: "function",
		name: "execute",
		inputs: [
			{
				name: "_proposal",
				type: "tuple",
				internalType: "struct ITrampoline.Proposal",
				components: [
					{
						name: "orderUidHash",
						type: "bytes32",
						internalType: "bytes32",
					},
					{
						name: "sellToken",
						type: "address",
						internalType: "address",
					},
					{
						name: "buyToken",
						type: "address",
						internalType: "address",
					},
					{
						name: "sellAmount",
						type: "uint256",
						internalType: "uint256",
					},
					{
						name: "minBuyAmount",
						type: "uint256",
						internalType: "uint256",
					},
					{
						name: "quoteBuyAmount",
						type: "uint256",
						internalType: "uint256",
					},
					{
						name: "validUntil",
						type: "uint256",
						internalType: "uint256",
					},
					{
						name: "nonce",
						type: "uint256",
						internalType: "uint256",
					},
				],
			},
			{
				name: "_interactions",
				type: "tuple[]",
				internalType: "struct ITrampoline.Interaction[]",
				components: [
					{
						name: "target",
						type: "address",
						internalType: "address",
					},
					{
						name: "value",
						type: "uint256",
						internalType: "uint256",
					},
					{
						name: "callData",
						type: "bytes",
						internalType: "bytes",
					},
				],
			},
			{
				name: "_signature",
				type: "bytes",
				internalType: "bytes",
			},
		],
		outputs: [],
		stateMutability: "nonpayable",
	},
	{
		type: "function",
		name: "noncesUsed",
		inputs: [
			{
				name: "_nonce",
				type: "uint256",
				internalType: "uint256",
			},
		],
		outputs: [
			{
				name: "_used",
				type: "bool",
				internalType: "bool",
			},
		],
		stateMutability: "view",
	},
	{
		type: "function",
		name: "sweepToken",
		inputs: [
			{
				name: "_token",
				type: "address",
				internalType: "address",
			},
		],
		outputs: [],
		stateMutability: "nonpayable",
	},
	{
		type: "event",
		name: "Executed",
		inputs: [
			{
				name: "_orderUidHash",
				type: "bytes32",
				indexed: true,
				internalType: "bytes32",
			},
			{
				name: "_delta",
				type: "uint256",
				indexed: false,
				internalType: "uint256",
			},
			{
				name: "_floor",
				type: "uint256",
				indexed: false,
				internalType: "uint256",
			},
			{
				name: "_ceiling",
				type: "uint256",
				indexed: false,
				internalType: "uint256",
			},
		],
		anonymous: false,
	},
	{
		type: "event",
		name: "NonceCancelled",
		inputs: [
			{
				name: "_nonce",
				type: "uint256",
				indexed: true,
				internalType: "uint256",
			},
		],
		anonymous: false,
	},
	{
		type: "event",
		name: "ResidueClaimed",
		inputs: [
			{
				name: "_token",
				type: "address",
				indexed: true,
				internalType: "address",
			},
			{
				name: "_amount",
				type: "uint256",
				indexed: false,
				internalType: "uint256",
			},
			{
				name: "_recipient",
				type: "address",
				indexed: true,
				internalType: "address",
			},
		],
		anonymous: false,
	},
	{
		type: "event",
		name: "TokenSwept",
		inputs: [
			{
				name: "_token",
				type: "address",
				indexed: true,
				internalType: "address",
			},
			{
				name: "_amount",
				type: "uint256",
				indexed: false,
				internalType: "uint256",
			},
		],
		anonymous: false,
	},
	{
		type: "error",
		name: "SafeERC20FailedOperation",
		inputs: [
			{
				name: "token",
				type: "address",
				internalType: "address",
			},
		],
	},
	{
		type: "error",
		name: "Trampoline_EthClaimFailed",
		inputs: [],
	},
	{
		type: "error",
		name: "Trampoline_FloorNotMet",
		inputs: [
			{
				name: "_delta",
				type: "uint256",
				internalType: "uint256",
			},
			{
				name: "_floor",
				type: "uint256",
				internalType: "uint256",
			},
		],
	},
	{
		type: "error",
		name: "Trampoline_InvalidSignature",
		inputs: [],
	},
	{
		type: "error",
		name: "Trampoline_NonceAlreadyUsed",
		inputs: [],
	},
	{
		type: "error",
		name: "Trampoline_OnlySelf",
		inputs: [],
	},
	{
		type: "error",
		name: "Trampoline_OnlySettlement",
		inputs: [],
	},
	{
		type: "error",
		name: "Trampoline_OnlySubSolver",
		inputs: [],
	},
	{
		type: "error",
		name: "Trampoline_ProposalExpired",
		inputs: [],
	},
	{
		type: "error",
		name: "Trampoline_UnauthorizedSubmitter",
		inputs: [],
	},
] as const;
