/** Fork-only checks against the deployed BNB Enso contracts. Never broadcasts to BNB. */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import {
	createPublicClient,
	createWalletClient,
	encodeFunctionData,
	erc20Abi,
	http,
	maxUint256,
	parseAbi,
	parseEther,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	encodeBuyTokenSweep,
	resolveBuyTokenSweep,
} from "../../../apps/binance-subsolver/src/buy-token-sweep.js";

const forkUrl = process.env.BNB_FORK_RPC_URL;
const router = "0xF75584eF6673aD213a685a1B58Cc0330B8eA22Cf";
const token = "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";
// Multicall3 provides the same ordinary-CALL execution semantics as the trampoline.
// Funding and all writes happen exclusively on the disposable local fork.
const holder = "0xcA11bde05977b3631167028862bE2a173976CA11";
const settlement = "0x0000000000000000000000000000000000005678";
const batchAbi = parseAbi([
	"function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);
const account = privateKeyToAccount(
	"0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);

describe.skipIf(process.env.RUN_ONCHAIN_TESTS !== "1" || !forkUrl)(
	"Binance buy-token sweep on a BNB fork",
	() => {
		let anvil: ReturnType<typeof spawn> | undefined;
		let publicClient: ReturnType<typeof createPublicClient>;
		let wallet: ReturnType<typeof createWalletClient>;

		beforeAll(async () => {
			const port = await new Promise<number>((resolve, reject) => {
				const server = createServer();
				server.on("error", reject);
				server.listen(0, "127.0.0.1", () => {
					const address = server.address();
					if (!address || typeof address === "string") return reject(new Error("No test port"));
					server.close(() => resolve(address.port));
				});
			});
			anvil = spawn(
				"anvil",
				["--port", String(port), "--fork-url", forkUrl!, "--chain-id", "31337"],
				{ stdio: ["ignore", "pipe", "pipe"] },
			);
			await new Promise<void>((resolve, reject) => {
				const timeout = setTimeout(() => reject(new Error("BNB fork did not start")), 45_000);
				let output = "";
				const onData = (chunk: Buffer) => {
					output += chunk.toString();
					if (output.includes("Listening on")) {
						clearTimeout(timeout);
						resolve();
					}
				};
				anvil!.stdout?.on("data", onData);
				anvil!.stderr?.on("data", onData);
				anvil!.once("error", (error) => {
					clearTimeout(timeout);
					reject(error);
				});
				anvil!.once("exit", () => {
					clearTimeout(timeout);
					reject(new Error(output));
				});
			});
			const transport = http(`http://127.0.0.1:${port}`);
			publicClient = createPublicClient({ transport });
			wallet = createWalletClient({ account, chain: foundry, transport });
		}, 60_000);

		afterAll(() => {
			anvil?.kill();
		});

		const balance = (address: `0x${string}`) =>
			publicClient.readContract({
				address: token,
				abi: erc20Abi,
				functionName: "balanceOf",
				args: [address],
			});
		const mine = async (hash: `0x${string}`) => {
			const receipt = await publicClient.waitForTransactionReceipt({ hash });
			expect(receipt.status).toBe("success");
		};

		it.each([parseEther("0.102"), 0n])(
			"sweeps the actual balance %s and leaves no executor allowance",
			async (output) => {
				const sweep = await resolveBuyTokenSweep(
					{ shouldSweepBuyTokens: true, weirollContract: router },
					publicClient,
				);
				expect(sweep).toBeDefined();
				if (output > 0n) {
					await mine(
						await wallet.sendTransaction({
							account,
							chain: foundry,
							to: token,
							value: output,
							data: "0xd0e30db0",
						}),
					);
					await mine(
						await wallet.writeContract({
							account,
							chain: foundry,
							address: token,
							abi: erc20Abi,
							functionName: "transfer",
							args: [holder, output],
						}),
					);
				}
				const amount = await balance(holder);
				const before = await balance(settlement);
				const interactions = encodeBuyTokenSweep(sweep!, token, holder, settlement);
				await mine(
					await wallet.writeContract({
						account,
						chain: foundry,
						address: holder,
						abi: batchAbi,
						functionName: "aggregate3",
						args: [
							interactions.map(({ target, callData }) => ({
								target,
								allowFailure: false,
								callData,
							})),
						],
					}),
				);
				expect(await balance(holder)).toBe(0n);
				expect(await balance(settlement)).toBe(before + amount);
				expect(
					await publicClient.readContract({
						address: token,
						abi: erc20Abi,
						functionName: "allowance",
						args: [holder, sweep!.executor],
					}),
				).toBe(0n);
			},
		);

		it("rolls back the sweep and approvals when a later settlement interaction fails", async () => {
			const sweep = await resolveBuyTokenSweep(
				{ shouldSweepBuyTokens: true, weirollContract: router },
				publicClient,
			);
			const funded = parseEther("0.007");
			await mine(
				await wallet.sendTransaction({
					account,
					chain: foundry,
					to: token,
					value: funded,
					data: "0xd0e30db0",
				}),
			);
			await mine(
				await wallet.writeContract({
					account,
					chain: foundry,
					address: token,
					abi: erc20Abi,
					functionName: "transfer",
					args: [holder, funded],
				}),
			);
			const holderBefore = await balance(holder);
			const before = await balance(settlement);
			const interactions = encodeBuyTokenSweep(sweep!, token, holder, settlement);
			const hash = await wallet.writeContract({
				account,
				chain: foundry,
				address: holder,
				abi: batchAbi,
				functionName: "aggregate3",
				gas: 1_000_000n,
				args: [
					[
						...interactions.map(({ target, callData }) => ({
							target,
							allowFailure: false,
							callData,
						})),
						{
							target: token,
							allowFailure: false,
							callData: encodeFunctionData({
								abi: erc20Abi,
								functionName: "transfer",
								args: [settlement, maxUint256],
							}),
						},
					],
				],
			});
			expect((await publicClient.waitForTransactionReceipt({ hash })).status).toBe("reverted");
			expect(await balance(settlement)).toBe(before);
			expect(await balance(holder)).toBe(holderBefore);
			expect(
				await publicClient.readContract({
					address: token,
					abi: erc20Abi,
					functionName: "allowance",
					args: [holder, sweep!.executor],
				}),
			).toBe(0n);
		});
	},
);
