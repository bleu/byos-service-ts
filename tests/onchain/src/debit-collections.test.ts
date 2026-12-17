/** Real Escrow -> production operator -> penalty worker -> Postgres, without a CoW stack. */
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { EscrowAbi } from "@byos/common";
import { eq } from "drizzle-orm";
import pino from "pino";
import {
	type Abi,
	type Address,
	createPublicClient,
	createTestClient,
	createWalletClient,
	type Hex,
	http,
	parseAbi,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { debitOperations, settlementAttempts } from "../../../apps/byos/src/db/schema.js";
import type { AuditEvent } from "../../../apps/byos/src/domain/audit.js";
import { EscrowOperator } from "../../../apps/byos/src/infra/blockchain/operator.js";
import type { Candidate } from "../../../apps/byos/src/infra/candidate-store.js";
import { runEscrowIncidents } from "../../../apps/byos/src/infra/escrow-incidents.js";
import { runNonSettlementDebits } from "../../../apps/byos/src/infra/jobs/penalty.js";
import { recordSettlementNotification } from "../../../apps/byos/src/infra/settlement-attempts.js";
import * as store from "../../../apps/byos/src/infra/storage.js";
import { createTestDb } from "../../../apps/byos/test/setup.js";
import artifact from "../artifacts/debit-collections-escrow.json" with { type: "json" };

const account = privateKeyToAccount(
	"0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
);
const subSolver: Address = "0x1111111111111111111111111111111111111111";
const collateralActions = parseAbi([
	"function requestTransfer(address to, uint256 amount) returns (uint256)",
	"function executeTransfer(address sender, uint256 id)",
	"function requestWithdrawal()",
	"function executeWithdrawal()",
	"error Escrow_EnforcedPause()",
	"error Escrow_CooldownNotElapsed()",
]);
const getters = parseAbi([
	"function balanceOf(address) view returns (uint256)",
	"function accumulatedDebits() view returns (uint256)",
	"function TRAMPOLINE_FACTORY() view returns (address)",
]);

describe.skipIf(process.env.RUN_ONCHAIN_TESTS !== "1")(
	"escrow debit collection persistence",
	() => {
		let anvil: ReturnType<typeof spawn> | undefined;
		let rpcUrl: string;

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
			rpcUrl = `http://127.0.0.1:${port}`;
			anvil = spawn("anvil", ["--host", "127.0.0.1", "--port", String(port)], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			await new Promise<void>((resolve, reject) => {
				const timeout = setTimeout(() => reject(new Error("Anvil did not start")), 10_000);
				let output = "";
				const ready = (chunk: Buffer) => {
					output += chunk.toString();
					if (output.includes("Listening on")) {
						clearTimeout(timeout);
						resolve();
					}
				};
				anvil!.stdout?.on("data", ready);
				anvil!.stderr?.on("data", ready);
				anvil!.once("error", (error) => {
					clearTimeout(timeout);
					reject(error);
				});
				anvil!.once("exit", () => {
					clearTimeout(timeout);
					reject(new Error(`Anvil exited: ${output}`));
				});
			});
		}, 15_000);

		afterAll(() => anvil?.kill());

		it.each([100n, 0n])(
			"persists a real collection of %s and never charges its shortfall after a top-up",
			async (available) => {
				const ctx = await createTestDb();
				try {
					const transport = http(rpcUrl);
					const client = createPublicClient({ chain: foundry, transport, pollingInterval: 20 });
					const wallet = createWalletClient({ account, chain: foundry, transport });
					const deployment = await client.waitForTransactionReceipt({
						hash: await wallet.deployContract({
							abi: artifact.abi as Abi,
							bytecode: artifact.bytecode as Hex,
							args: [
								0,
								account.address,
								account.address,
								[],
								86400n,
								86400n,
								account.address,
								"BYOS Escrow",
								"BYOS",
							],
						}),
					});
					expect(deployment.status).toBe("success");
					const escrow = deployment.contractAddress!;
					const factory = await client.readContract({
						address: escrow,
						abi: getters,
						functionName: "TRAMPOLINE_FACTORY",
					});
					const deposit = async (amount: bigint) => {
						const receipt = await client.waitForTransactionReceipt({
							hash: await wallet.writeContract({
								address: escrow,
								abi: EscrowAbi,
								functionName: "deposit",
								args: [subSolver],
								value: amount,
							}),
						});
						expect(receipt.status).toBe("success");
					};
					if (available > 0n) await deposit(available);
					const candidate: Candidate = {
						id: 1,
						subSolver,
						orderUid: `0x${"11".repeat(56)}`,
						orderUidHash: `0x${"22".repeat(32)}`,
						sellToken: account.address,
						buyToken: subSolver,
						sellAmount: 1000n,
						minBuyAmount: 1000n,
						quoteBuyAmount: 1000n,
						gasLimit: 1_000_000n,
						interactions: [],
						interactionsHash: `0x${"33".repeat(32)}`,
						validUntil: BigInt(Math.floor(Date.now() / 1000) + 3600),
						nonce: 0n,
						signature: `0x${"44".repeat(65)}`,
						auctionId: 1,
						gasUsed: 100_000n,
						estimatedGas: 100_000n,
						trampoline: subSolver,
						simulationBuyAmount: null,
						sellTokenRefPrice: "1000000000000000000",
						createdAt: new Date(),
					};
					const cap = 1000n;
					const requested = cap + 25_000n;
					await store.insertAsSubmitted(
						ctx.db,
						candidate,
						"1000000000000000000",
						{
							sellTokenRefPrice: "1000000000000000000",
							surplusTokenRefPrice: "1000000000000000000",
							auctionGasPrice: "1",
							clearingPrices: {},
						},
						cap,
					);
					await recordSettlementNotification(ctx.db, {
						auctionId: "1",
						solutionId: 1,
						kind: "settlementStarted",
					});
					await recordSettlementNotification(ctx.db, {
						auctionId: "1",
						solutionId: 1,
						kind: "fail",
					});
					await store.applyLostOutcome(ctx.db, 1, "UnknownOutput");
					const operator = new EscrowOperator(wallet, client, escrow, factory);
					const sign = vi.spyOn(operator, "prepareDebit");
					const broadcast = vi.spyOn(operator, "broadcastSignedDebit");
					const events: AuditEvent[] = [];
					const worker = {
						db: ctx.db,
						operator,
						collateralRatioBps: 0n,
						minCollateral: cap,
						workerId: "onchain-test",
						onAuditEvent: (event: AuditEvent) => {
							events.push(event);
						},
						logger: pino({ level: "silent" }),
					};
					const collateral = { address: escrow, abi: collateralActions, account };
					const transferAccount = privateKeyToAccount(
						"0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
					);
					const transferWallet = createWalletClient({
						account: transferAccount,
						chain: foundry,
						transport,
					});
					for (const hash of [
						await wallet.writeContract({
							address: escrow,
							abi: EscrowAbi,
							functionName: "deposit",
							args: [account.address],
							value: 100n,
						}),
						await wallet.writeContract({ ...collateral, functionName: "requestWithdrawal" }),
						await wallet.writeContract({
							address: escrow,
							abi: EscrowAbi,
							functionName: "deposit",
							args: [transferAccount.address],
							value: 100n,
						}),
						await transferWallet.writeContract({
							...collateral,
							account: transferAccount,
							functionName: "requestTransfer",
							args: [subSolver, 1n],
						}),
					]) {
						expect((await client.waitForTransactionReceipt({ hash })).status).toBe("success");
					}
					const testClient = createTestClient({ chain: foundry, mode: "anvil", transport });
					const block = await client.getBlock();
					await testClient.setNextBlockTimestamp({ timestamp: block.timestamp + 172_800n });
					await testClient.mine({ blocks: 1 });
					const withdrawal = { ...collateral, functionName: "executeWithdrawal" } as const;
					const transfer = {
						...collateral,
						functionName: "executeTransfer",
						args: [transferAccount.address, 1n],
					} as const;
					await client.simulateContract(withdrawal);
					await client.simulateContract(transfer);
					await runNonSettlementDebits(worker, new Map());
					const [submitted] = await ctx.db
						.select()
						.from(debitOperations)
						.where(eq(debitOperations.sourceKind, "non-settlement"));
					expect(submitted?.transactionHash).toBeTruthy();
					await client.waitForTransactionReceipt({ hash: submitted!.transactionHash as Hex });
					await runNonSettlementDebits({ ...worker, workerId: "successor" }, new Map());
					const [operation] = await ctx.db
						.select()
						.from(debitOperations)
						.where(eq(debitOperations.sourceKind, "non-settlement"));
					expect(operation).toMatchObject({
						status: "completed",
						amount: requested.toString(),
						collectedAmount: available.toString(),
						shortfall: (requested - available).toString(),
					});
					const [attempt] = await ctx.db
						.select()
						.from(settlementAttempts)
						.where(eq(settlementAttempts.proposalId, 1));
					expect(attempt).toMatchObject({
						status: "debited",
						amount: requested.toString(),
						penaltyTxHash: operation!.transactionHash,
					});
					expect(events).toHaveLength(1);
					expect(events[0]?.kind).toMatchObject({
						type: "nonSettlementDebited",
						amount: available,
						requestedAmount: requested,
						shortfall: requested - available,
					});
					expect(
						await client.readContract({
							address: escrow,
							abi: getters,
							functionName: "balanceOf",
							args: [subSolver],
						}),
					).toBe(0n);
					expect(
						await client.readContract({
							address: escrow,
							abi: getters,
							functionName: "accumulatedDebits",
						}),
					).toBe(available);
					await deposit(requested);
					await runNonSettlementDebits(worker, new Map());
					expect(sign).toHaveBeenCalledTimes(1);
					expect(
						broadcast.mock.calls.filter(([raw]) => raw === operation!.rawTransaction),
					).toHaveLength(1);

					await runEscrowIncidents(worker);
					expect(await operator.paused()).toBe(true);
					await expect(client.simulateContract(transfer)).rejects.toThrow("Escrow_EnforcedPause");
					await expect(client.simulateContract(withdrawal)).rejects.toThrow("Escrow_EnforcedPause");
					const unpause = await wallet.writeContract({
						address: escrow,
						abi: EscrowAbi,
						functionName: "unpause",
					});
					expect((await client.waitForTransactionReceipt({ hash: unpause })).status).toBe(
						"success",
					);
					const withdrawn = await wallet.writeContract(withdrawal);
					expect((await client.waitForTransactionReceipt({ hash: withdrawn })).status).toBe(
						"success",
					);
					expect(events).toHaveLength(1);
					expect(
						await client.readContract({
							address: escrow,
							abi: getters,
							functionName: "balanceOf",
							args: [subSolver],
						}),
					).toBe(requested);
					const transferred = await wallet.writeContract(transfer);
					expect((await client.waitForTransactionReceipt({ hash: transferred })).status).toBe(
						"success",
					);
				} finally {
					await ctx.cleanup();
				}
			},
		);
		it("collects after an independent sweeper resets accumulated debits after signing", async () => {
			const transport = http(rpcUrl);
			const client = createPublicClient({ chain: foundry, transport, pollingInterval: 20 });
			const wallet = createWalletClient({ account, chain: foundry, transport });
			const receipt = await client.waitForTransactionReceipt({
				hash: await wallet.deployContract({
					abi: artifact.abi as Abi,
					bytecode: artifact.bytecode as Hex,
					args: [
						0,
						account.address,
						account.address,
						[],
						86400n,
						86400n,
						account.address,
						"BYOS Escrow",
						"BYOS",
					],
				}),
			});
			const escrow = receipt.contractAddress;
			if (!escrow) throw new Error("Escrow deployment missing");
			await client.waitForTransactionReceipt({
				hash: await wallet.writeContract({
					address: escrow,
					abi: EscrowAbi,
					functionName: "deposit",
					args: [subSolver],
					value: 1_000_000n,
				}),
			});
			const factory = await client.readContract({
				address: escrow,
				abi: getters,
				functionName: "TRAMPOLINE_FACTORY",
			});
			const operator = new EscrowOperator(wallet, client, escrow, factory);
			const reason = `0x${"55".repeat(32)}` as Hex;
			await client.waitForTransactionReceipt({
				hash: await wallet.writeContract({
					address: escrow,
					abi: EscrowAbi,
					functionName: "debit",
					args: [subSolver, 1n, reason],
				}),
			});
			const prepare = await operator.prepareDebit(subSolver, 100n, reason);
			const { pendingNonce } = await operator.nonceContext();
			const signed = await prepare(pendingNonce);
			const sweeper = privateKeyToAccount(`0x${"02".repeat(32)}` as Hex);
			await createTestClient({ mode: "anvil", chain: foundry, transport }).setBalance({
				address: sweeper.address,
				value: 10n ** 18n,
			});
			const sweepWallet = createWalletClient({ account: sweeper, chain: foundry, transport });
			await client.waitForTransactionReceipt({
				hash: await sweepWallet.writeContract({
					address: escrow,
					abi: parseAbi(["function withdrawDebits()"]),
					functionName: "withdrawDebits",
				}),
			});
			expect(
				await client.readContract({
					address: escrow,
					abi: getters,
					functionName: "accumulatedDebits",
				}),
			).toBe(0n);
			const collected = await client.waitForTransactionReceipt({
				hash: await operator.broadcastSignedDebit(signed.rawTransaction),
			});
			expect(collected.status).toBe("success");
			expect(
				await client.readContract({
					address: escrow,
					abi: getters,
					functionName: "accumulatedDebits",
				}),
			).toBe(100n);
		});
	},
);
