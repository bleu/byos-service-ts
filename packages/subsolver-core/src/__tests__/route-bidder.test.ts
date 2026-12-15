import { byosDomain, DUMMY_SUBMITTER, GPv2SettlementAbi, TrampolineAbi } from "@byos/common";
import {
	type Address,
	decodeFunctionData,
	encodeAbiParameters,
	encodeEventTopics,
	type Hex,
	keccak256,
	type PublicClient,
} from "viem";
import { describe, expect, it, vi } from "vitest";
import type { OrderbookOrder } from "../orderbook-client.js";
import type { ProviderRoute } from "../provider.js";
import { createRouteBidder, presignedSimulationOrder } from "../route-bidder.js";

const address = (digit: string) => `0x${digit.repeat(40)}` as Address;
const settlement = address("1");
const trampoline = address("2");
const escrow = address("3");
const authenticator = address("4");
const owner = address("5");
const order: OrderbookOrder = {
	uid: `0x${"ab".repeat(32)}${owner.slice(2)}ffffffff`,
	sellToken: address("6"),
	buyToken: address("7"),
	sellAmount: 1000n,
	buyAmount: 1000n,
	fullSellAmount: 1000n,
	fullBuyAmount: 1000n,
	kind: "sell",
	estimatedNativeSurplus: 0n,
	nativeBuyValue: 0n,
	nativeSellValue: 0n,
};
const route: ProviderRoute = { quoteBuyAmount: 1010n, minBuyAmount: 1010n, interactions: [] };
const expiry = () => BigInt(Math.floor(Date.now() / 1000) + 60);

function event(
	delta = 1020n,
	emitter = trampoline,
	hash = keccak256(order.uid),
	gasUsed = 80_001n,
) {
	return {
		address: emitter,
		topics: encodeEventTopics({
			abi: TrampolineAbi,
			eventName: "Executed",
			args: { _orderUidHash: hash },
		}),
		data: encodeAbiParameters(
			[{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
			[delta, 1010n, 1010n, gasUsed],
		),
	};
}
function setup(
	options: {
		logs?: ReturnType<typeof event>[];
		status?: Hex;
		fail?: boolean;
		trace?: boolean;
		gasUsed?: Hex | null;
		concurrency?: number;
	} = {},
) {
	const request = vi.fn(async ({ method }: { method: string }) => {
		if (options.fail) throw new Error("RPC unavailable");
		if (options.trace && method === "eth_simulateV1") throw { code: -32601 };
		if (method === "eth_estimateGas") return "0x10000";
		if (method === "debug_traceCall")
			return { type: "CALL", gasUsed: "0xffff", logs: options.logs ?? [event()] };
		return [
			{
				calls: [
					{
						status: options.status ?? "0x1",
						gasUsed: options.gasUsed === null ? undefined : (options.gasUsed ?? "0x186a0"),
						logs: options.logs ?? [event()],
					},
				],
			},
		];
	});
	const client = {
		readContract: vi.fn(async ({ functionName }: { functionName: string }) =>
			functionName === "ESCROW"
				? escrow
				: functionName === "domainSeparator"
					? `0x${"ef".repeat(32)}`
					: authenticator,
		),
		getCode: vi.fn(async () => "0x1234"),
		getBlock: vi.fn(async () => ({ number: 123n, timestamp: 100n })),
		request,
	} as unknown as PublicClient;
	const signFn = vi.fn(async () => `0x${"ab".repeat(65)}` as Hex);
	const logger = { debug: vi.fn(), warn: vi.fn() };
	const create = () =>
		createRouteBidder({
			client,
			chainId: 56,
			settlement,
			trampoline,
			factory: address("8"),
			domain: byosDomain(56, address("8")),
			signFn,
			logger,
			concurrency: options.concurrency,
		});
	return { client, request, signFn, logger, create };
}

describe("simulation-priced sub-solver routes", () => {
	it.each([
		{ delta: 1020n, quote: 1015n },
		{ delta: 1021n, quote: 1015n },
		{ delta: 1010n, quote: 1010n },
	])("signs equal floor/quote using observed delivery $delta", async ({ delta, quote }) => {
		const { create } = setup({ logs: [event(delta)] });
		expect(await (await create())(order, route, expiry())).toMatchObject({
			minBuyAmount: quote,
			quoteBuyAmount: quote,
			gasLimit: 88_002n,
		});
		expect(route.quoteBuyAmount).toBe(1010n);
	});

	it("overrides only authorization state and measures a synthetic trade with no user signature", async () => {
		const { create, request, signFn } = setup();
		await (await create())(order, route, expiry());
		const rpc = request.mock.calls[0]![0] as unknown as {
			params: [
				{
					blockStateCalls: [
						{
							calls: [{ from: Address; data: Hex }];
							stateOverrides: Record<string, unknown>;
							blockOverrides: { time: Hex };
						},
					];
				},
				Hex,
			];
		};
		const block = rpc.params[0].blockStateCalls[0];
		expect(Object.keys(block.stateOverrides).sort()).toEqual(
			[authenticator, escrow, settlement].sort(),
		);
		expect(block.calls[0].from).toBe(DUMMY_SUBMITTER);
		expect(block.blockOverrides.time).toBe("0x65");
		expect(rpc.params[1]).toBe("0x7b");
		const decoded = decodeFunctionData({ abi: GPv2SettlementAbi, data: block.calls[0].data });
		if (decoded.functionName !== "settle") throw new Error("Expected settlement");
		expect(decoded.args[2][0]).toMatchObject({
			signature: owner,
			flags: 96n,
			sellAmount: 1000n,
			buyAmount: 1000n,
		});
		expect(signFn).toHaveBeenCalledOnce();
		expect(presignedSimulationOrder(order, `0x${"ef".repeat(32)}`, settlement).uid).not.toBe(
			order.uid,
		);
	});

	it.each([
		{ logs: [event(1020n, address("9"))] },
		{ logs: [event(1020n, trampoline, `0x${"cd".repeat(32)}`)] },
		{ logs: [] },
		{ logs: [event()], status: "0x0" as Hex },
		{ logs: [event(0n)] },
		{ fail: true },
		{ logs: [event(), event()] },
		{ logs: [event(1020n, trampoline, keccak256(order.uid), 0n)] },
		{ logs: [event(1020n, trampoline, keccak256(order.uid), 5_000_001n)] },
		{
			logs: [
				{
					...event(),
					data: encodeAbiParameters(
						[{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
						[1020n, 1010n, 1010n],
					),
				},
			],
		},
	])("never submits an unverified delivery: %j", async (options) => {
		const { create } = setup(options);
		expect(await (await create())(order, route, expiry())).toBeNull();
	});

	it.each([null, "0x0" as Hex, "0xf4240" as Hex])(
		"derives the budget from the event, independently of settlement gas %s",
		async (gasUsed) => {
			const { create } = setup({ gasUsed });
			expect(await (await create())(order, route, expiry())).toMatchObject({ gasLimit: 88_002n });
		},
	);

	it("uses trace fallback only on availability failure, with identical authorization overrides", async () => {
		const { create, request } = setup({ trace: true });
		expect(await (await create())(order, route, expiry())).toMatchObject({
			quoteBuyAmount: 1015n,
			gasLimit: 88_002n,
		});
		expect(request.mock.calls.map(([rpc]) => rpc.method)).toEqual([
			"eth_simulateV1",
			"eth_estimateGas",
			"debug_traceCall",
		]);
	});

	it("does not simulate expired routes, wrappers, or undeployed trampolines", async () => {
		const { create, request, client } = setup();
		const bid = await create();
		expect(await bid(order, route, 1n)).toBeNull();
		expect(await bid({ ...order, requiresWrapper: true }, route, expiry())).toBeNull();
		vi.mocked(client.getCode).mockResolvedValueOnce("0x");
		expect(await bid(order, route, expiry())).toBeNull();
		expect(request).not.toHaveBeenCalled();
	});

	it("bounds simulations across concurrent orders and releases slots after RPC failures", async () => {
		const { create, request } = setup({ concurrency: 2 });
		let active = 0;
		let maximum = 0;
		request.mockImplementation(async () => {
			maximum = Math.max(maximum, ++active);
			await new Promise((resolve) => setTimeout(resolve, 5));
			active--;
			throw new Error("unavailable");
		});
		const bid = await create();
		expect(await Promise.all(Array.from({ length: 5 }, () => bid(order, route, expiry())))).toEqual(
			[null, null, null, null, null],
		);
		expect(maximum).toBe(2);
	});
});
