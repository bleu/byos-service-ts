import { spawn } from "node:child_process";
import { createServer } from "node:net";
import {
	byosDomain,
	EscrowAbi,
	encodeTrampolineInteractions,
	signProposal,
	TrampolineFactoryAbi,
} from "@byos/common";
import {
	type Address,
	createPublicClient,
	createWalletClient,
	erc20Abi,
	http,
	maxUint256,
	parseAbi,
	parseEther,
	zeroHash,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { aggregatorBatchRouterAbi } from "../../../apps/frontier-subsolver/src/abis/aggregator-batch-router.js";
import {
	createFrontierProvider,
	FRONTIER_BATCH_ROUTER,
	FRONTIER_VAULT,
} from "../../../apps/frontier-subsolver/src/frontier-provider.js";
import { resolveEnsoBuyTokenSweep } from "../../../packages/subsolver-core/src/buy-token-sweep.js";
import escrowArtifact from "../artifacts/Escrow.json" with { type: "json" };

const forkUrl = process.env.BASE_FORK_RPC_URL;
const weth = "0x4200000000000000000000000000000000000006" as const;
const usdc = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" as const;
const weeth = "0x04c0599ae5a44757c0af6f9ec3b93da8976c150a" as const;
const waBasWeth = "0xe298b938631f750dd409fb18227c4a23dcdaab9b";
const ensoRouter = "0xF75584eF6673aD213a685a1B58Cc0330B8eA22Cf";
// Multicall3 stands in for GPv2Settlement and calls the real Trampoline as its configured settlement.
const settlement = "0xcA11bde05977b3631167028862bE2a173976CA11";
const batchAbi = parseAbi([
	"function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);
const deployAbi = parseAbi([
	"constructor(uint48,address,address,address[],uint256,address,string,string)",
	"function TRAMPOLINE_FACTORY() view returns (address)",
]);
const mnemonic = "test test test test test test test test test test test junk";
const submitter = mnemonicToAccount(mnemonic);
const subSolver = mnemonicToAccount(mnemonic, { addressIndex: 1 });
const amountIn = parseEther("0.01");
const directSteps = [
	{ pool: "0xc2476d038d1f222f6b9364aab362679b415eec4c", tokenOut: usdc, isBuffer: false },
] as const;
const bufferSteps = [
	{ pool: waBasWeth, tokenOut: waBasWeth, isBuffer: true },
	{ pool: "0x1bfd9e31b5e9cc758484bb6b0789a270dfe04d9f", tokenOut: weeth, isBuffer: false },
] as const;

describe.skipIf(process.env.RUN_ONCHAIN_TESTS !== "1" || !forkUrl)(
	"Frontier on a Base fork",
	() => {
		let anvil: ReturnType<typeof spawn> | undefined;
		function connect(rpc: string) {
			const transport = http(rpc);
			return {
				client: createPublicClient({ transport, chain: base }),
				wallet: createWalletClient({ transport, account: submitter, chain: base }),
			};
		}
		let chain: ReturnType<typeof connect>;
		let factory: Address;
		let trampoline: Address;
		let nonce = 0n;

		beforeAll(async () => {
			if (!forkUrl) throw new Error("BASE_FORK_RPC_URL is required");
			const port = await new Promise<number>((resolve, reject) => {
				const server = createServer();
				server.once("error", reject);
				server.listen(0, "127.0.0.1", () => {
					const info = server.address();
					if (!info || typeof info === "string") return reject(new Error("No test port"));
					server.close(() => resolve(info.port));
				});
			});
			anvil = spawn(
				"anvil",
				["--port", String(port), "--fork-url", forkUrl, "--chain-id", "8453"],
				{
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
			const fork = anvil;
			await new Promise<void>((resolve, reject) => {
				let output = "";
				const timeout = setTimeout(
					() => reject(new Error(`Base fork did not start: ${output}`)),
					30_000,
				);
				function onData(chunk: Buffer) {
					output += chunk.toString();
					if (output.includes("Listening on")) {
						clearTimeout(timeout);
						resolve();
					}
				}
				fork.stdout?.on("data", onData);
				fork.stderr?.on("data", onData);
				fork.once("error", (error) => {
					clearTimeout(timeout);
					reject(error);
				});
				fork.once("exit", () => {
					clearTimeout(timeout);
					reject(new Error(output));
				});
			});
			chain = connect(`http://127.0.0.1:${port}`);
			const deployment = await mine(
				await chain.wallet.deployContract({
					abi: deployAbi,
					bytecode: escrowArtifact.bytecode.object as `0x${string}`,
					args: [
						172800,
						submitter.address,
						submitter.address,
						[submitter.address],
						86400n,
						settlement,
						"BYOS",
						"BYOS",
					],
				}),
			);
			expect(deployment.status).toBe("success");
			const escrow = deployment.contractAddress;
			if (!escrow) throw new Error("Escrow deployment returned no address");
			factory = await chain.client.readContract({
				address: escrow,
				abi: deployAbi,
				functionName: "TRAMPOLINE_FACTORY",
			});
			expect(
				(
					await mine(
						await chain.wallet.writeContract({
							address: escrow,
							abi: EscrowAbi,
							functionName: "deposit",
							args: [subSolver.address],
							value: parseEther("0.1"),
						}),
					)
				).status,
			).toBe("success");
			trampoline = await chain.client.readContract({
				address: factory,
				abi: TrampolineFactoryAbi,
				functionName: "addressOf",
				args: [subSolver.address],
			});
			expect(
				(
					await mine(
						await chain.wallet.sendTransaction({
							to: weth,
							value: amountIn * 3n,
							data: "0xd0e30db0",
						}),
					)
				).status,
			).toBe("success");
			expect(
				(
					await mine(
						await chain.wallet.writeContract({
							address: weth,
							abi: erc20Abi,
							functionName: "transfer",
							args: [settlement, amountIn * 3n],
						}),
					)
				).status,
			).toBe("success");
		}, 120_000);

		afterAll(() => anvil?.kill());

		const mine = (hash: `0x${string}`) => chain.client.waitForTransactionReceipt({ hash });
		const balance = (token: Address, holder: Address) =>
			chain.client.readContract({
				address: token,
				abi: erc20Abi,
				functionName: "balanceOf",
				args: [holder],
			});

		it.each([
			{ name: "direct swap", buyToken: usdc, steps: directSteps, fail: false },
			{ name: "ERC-4626 buffer swap", buyToken: weeth, steps: bufferSteps, fail: false },
			{ name: "failed settlement floor", buyToken: usdc, steps: directSteps, fail: true },
		] as const)("$name", async ({ buyToken, steps, fail }) => {
			const {
				result: [, , amountsOut],
			} = await chain.client.simulateContract({
				address: FRONTIER_BATCH_ROUTER,
				abi: aggregatorBatchRouterAbi,
				functionName: "querySwapExactIn",
				args: [
					[{ tokenIn: weth, steps, exactAmountIn: amountIn, minAmountOut: 0n }],
					trampoline,
					"0x",
				],
			});
			const output = amountsOut[0];
			if (!output) throw new Error("Frontier returned no output");
			const sweep = await resolveEnsoBuyTokenSweep(ensoRouter, chain.client);
			const originalFetch = globalThis.fetch;
			const endpoint = "https://frontier.example/graphql";
			const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
				input === endpoint
					? Promise.resolve(
							Response.json({
								data: {
									sorGetSwapPaths: {
										protocolVersion: 3,
										tokenIn: weth,
										tokenOut: buyToken,
										swapAmountRaw: amountIn.toString(),
										returnAmountRaw: output.toString(),
										swaps: [],
										paths: [
											{
												protocolVersion: 3,
												inputAmountRaw: amountIn.toString(),
												outputAmountRaw: output.toString(),
												pools: steps.map(({ pool }) => pool),
												isBuffer: steps.map(({ isBuffer }) => isBuffer),
												tokens: [weth, ...steps.map(({ tokenOut }) => tokenOut)].map((address) => ({
													address,
												})),
											},
										],
									},
								},
							}),
						)
					: originalFetch(input, init),
			);
			const provider = createFrontierProvider({
				endpoint,
				timeoutMs: 5_000,
				slippageBps: 100,
				proposalTtlSeconds: 300,
				trampoline,
				settlement,
				sweep,
				readDecimals: (token) =>
					chain.client.readContract({
						address: token,
						abi: erc20Abi,
						functionName: "decimals",
					}),
			});
			const route = await provider
				.quote({
					uid: "0x01",
					chainId: base.id,
					sellToken: weth,
					buyToken,
					remainingSell: amountIn,
					scaledLimitBuy: 1n,
				})
				.finally(() => fetch.mockRestore());
			if (!route?.validUntil) throw new Error("Expected a Frontier route");
			const floor = fail ? maxUint256 : route.minBuyAmount;
			const proposal = {
				orderUidHash: zeroHash,
				nonce: ++nonce,
				sellToken: weth,
				buyToken,
				sellAmount: amountIn,
				minBuyAmount: floor,
				quoteBuyAmount: floor,
				validUntil: route.validUntil,
			};
			const signature = await signProposal(
				(params) => subSolver.signTypedData(params as never),
				byosDomain(base.id, factory),
				proposal,
				route.interactions,
			);
			const calls = encodeTrampolineInteractions(
				trampoline,
				proposal,
				route.interactions,
				signature,
			);
			const [buyBefore, sellBefore, vaultBefore] = await Promise.all([
				balance(buyToken, settlement),
				balance(weth, settlement),
				balance(weth, FRONTIER_VAULT),
			]);
			const receipt = await mine(
				await chain.wallet.writeContract({
					address: settlement,
					abi: batchAbi,
					functionName: "aggregate3",
					gas: 3_000_000n,
					args: [calls.map(({ target, callData }) => ({ target, callData, allowFailure: false }))],
				}),
			);
			expect(receipt.status).toBe(fail ? "reverted" : "success");
			expect(await balance(weth, settlement)).toBe(fail ? sellBefore : sellBefore - amountIn);
			const delivery = (await balance(buyToken, settlement)) - buyBefore;
			if (fail) {
				expect(delivery).toBe(0n);
				expect(await balance(weth, FRONTIER_VAULT)).toBe(vaultBefore);
			} else {
				expect(delivery).toBeGreaterThanOrEqual(floor);
			}
			expect(await balance(buyToken, trampoline)).toBe(0n);
			expect(await balance(weth, trampoline)).toBe(0n);
			expect(
				await chain.client.readContract({
					address: buyToken,
					abi: erc20Abi,
					functionName: "allowance",
					args: [trampoline, sweep.executor],
				}),
			).toBe(0n);
		});
	},
);
