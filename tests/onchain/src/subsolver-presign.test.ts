import { byosDomain, TrampolineFactoryAbi } from "@byos/common";
import {
	createPublicClient,
	createWalletClient,
	erc20Abi as Erc20Abi,
	encodeFunctionData,
	type Hex,
	http,
	parseAbi,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	createRouteBidder,
	type OrderbookOrder,
	type ProviderRoute,
	presignedSimulationOrder,
} from "../../../packages/subsolver-core/src/index.js";
import { type ChainFixture, GPV2_SETTLEMENT, spawnChain, VAULT_RELAYER, WETH } from "./chain.js";

describe.skipIf(process.env.RUN_ONCHAIN_TESTS !== "1")("sub-solver simulation presignature", () => {
	let chain: ChainFixture;
	beforeAll(async () => {
		chain = await spawnChain();
	}, 30_000);
	afterAll(() => chain?.cleanup());

	it("measures delivery without a user signature and still requires real balance and approval", async () => {
		const client = createPublicClient({ chain: foundry, transport: http(chain.rpcUrl) });
		const user = privateKeyToAccount(chain.keys[4]!);
		const subSolver = privateKeyToAccount(chain.keys[5]!);
		const userWallet = createWalletClient({
			account: user,
			chain: foundry,
			transport: http(chain.rpcUrl),
		});
		const wallet = createWalletClient({
			account: subSolver,
			chain: foundry,
			transport: http(chain.rpcUrl),
		});
		const mine = async (hash: Hex) =>
			expect((await client.waitForTransactionReceipt({ hash })).status).toBe("success");
		await mine(
			await wallet.writeContract({
				address: chain.trampolineFactory,
				abi: TrampolineFactoryAbi,
				functionName: "ensureDeployed",
				args: [subSolver.address],
			}),
		);
		const trampoline = await client.readContract({
			address: chain.trampolineFactory,
			abi: TrampolineFactoryAbi,
			functionName: "addressOf",
			args: [subSolver.address],
		});
		// Actual transactions establish capital; no balance or allowance storage writes.
		await mine(await userWallet.sendTransaction({ to: WETH, value: 1000n, data: "0xd0e30db0" }));
		await mine(await wallet.sendTransaction({ to: WETH, value: 20n, data: "0xd0e30db0" }));
		await mine(
			await wallet.writeContract({
				address: WETH,
				abi: Erc20Abi,
				functionName: "transfer",
				args: [trampoline, 20n],
			}),
		);
		const order: OrderbookOrder = {
			uid: `0x${"ab".repeat(32)}${user.address.slice(2)}ffffffff`,
			sellToken: WETH,
			buyToken: WETH,
			sellAmount: 1000n,
			buyAmount: 900n,
			fullSellAmount: 1000n,
			fullBuyAmount: 900n,
			kind: "sell",
			estimatedNativeSurplus: 0n,
			nativeBuyValue: 0n,
			nativeSellValue: 0n,
		};
		const fundedBalance = await client.readContract({
			address: WETH,
			abi: Erc20Abi,
			functionName: "balanceOf",
			args: [user.address],
		});
		const route: ProviderRoute = {
			minBuyAmount: 1010n,
			quoteBuyAmount: 1010n,
			gasLimit: 1_000_000n,
			interactions: [
				{
					target: WETH,
					value: 0n,
					callData: encodeFunctionData({
						abi: Erc20Abi,
						functionName: "transfer",
						args: [GPV2_SETTLEMENT, 1020n],
					}),
				},
			],
		};
		const bidder = await createRouteBidder({
			client,
			chainId: foundry.id,
			settlement: GPV2_SETTLEMENT,
			trampoline,
			factory: chain.trampolineFactory,
			domain: byosDomain(foundry.id, chain.trampolineFactory),
			signFn: (params) => wallet.signTypedData(params),
			logger: {
				debug() {},
				warn() {},
			},
		});
		await client.request({ method: "anvil_mine" as never, params: ["0x80"] as never });
		const expiry = BigInt(Math.floor(Date.now() / 1000) + 60);
		// Balance exists, allowance does not: presigning cannot bypass token approval.
		expect(await bidder(order, route, expiry)).toBeNull();
		await mine(
			await userWallet.writeContract({
				address: WETH,
				abi: Erc20Abi,
				functionName: "approve",
				args: [VAULT_RELAYER, 1000n],
			}),
		);
		const measuredBid = await bidder(order, route, expiry);
		expect(measuredBid?.gasLimit).toBeGreaterThan(30_000n);
		expect(measuredBid?.gasLimit).toBeLessThan(5_000_000n);
		expect(measuredBid).toMatchObject({
			minBuyAmount: 1015n,
			quoteBuyAmount: 1015n,
		});
		const synthetic = presignedSimulationOrder(
			order,
			await client.readContract({
				address: GPV2_SETTLEMENT,
				abi: parseAbi(["function domainSeparator() view returns (bytes32)"]),
				functionName: "domainSeparator",
			}),
			GPV2_SETTLEMENT,
		);
		// Simulations do not persist the presignature or spend the user's capital.
		expect(
			await client.readContract({
				address: GPV2_SETTLEMENT,
				abi: parseAbi(["function preSignature(bytes) view returns (uint256)"]),
				functionName: "preSignature",
				args: [synthetic.uid],
			}),
		).toBe(0n);
		expect(
			await client.readContract({
				address: WETH,
				abi: Erc20Abi,
				functionName: "balanceOf",
				args: [user.address],
			}),
		).toBe(fundedBalance);
		expect(
			await client.readContract({
				address: WETH,
				abi: Erc20Abi,
				functionName: "allowance",
				args: [user.address, VAULT_RELAYER],
			}),
		).toBe(1000n);
		await mine(
			await userWallet.writeContract({
				address: WETH,
				abi: Erc20Abi,
				functionName: "transfer",
				args: [subSolver.address, fundedBalance],
			}),
		);
		// Approval exists, balance does not: presigning cannot create token capital.
		expect(await bidder(order, route, expiry)).toBeNull();
	}, 60_000);
});
