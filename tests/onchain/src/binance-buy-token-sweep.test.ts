/** Actual Trampoline execution on disposable Anvil state; no live network required. */
import {
	computeInteractionsHash,
	EscrowAbi,
	hashProposalData,
	readByosDomain,
	TrampolineAbi,
	TrampolineFactoryAbi,
} from "@byos/common";
import { eq } from "drizzle-orm";
import pino from "pino";
import {
	type Address,
	createPublicClient,
	createWalletClient,
	encodeFunctionData,
	erc20Abi,
	type Hex,
	http,
	keccak256,
	parseAbi,
	parseEventLogs,
	toHex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeBuyTokenSweep } from "../../../apps/binance-subsolver/src/buy-token-sweep.js";
import { debitOperations, deliveryObservations } from "../../../apps/byos/src/db/schema.js";
import { EscrowOperator } from "../../../apps/byos/src/infra/blockchain/operator.js";
import type { Candidate } from "../../../apps/byos/src/infra/candidate-store.js";
import { runBufferDebits, runRevertDebits } from "../../../apps/byos/src/infra/jobs/penalty.js";
import * as store from "../../../apps/byos/src/infra/storage.js";
import { createTestDb } from "../../../apps/byos/test/setup.js";
import { type ChainFixture, GPV2_SETTLEMENT, spawnChain, WETH } from "./chain.js";

describe.skipIf(process.env.RUN_ONCHAIN_TESTS !== "1")("Binance Trampoline buy-token sweep", () => {
	let chain: ChainFixture;
	let client: ReturnType<typeof createPublicClient>;
	let trampoline: Address;
	let nonce = 0n;

	const wallet = (index: number) =>
		createWalletClient({
			account: privateKeyToAccount(chain.keys[index]!),
			chain: foundry,
			transport: http(chain.rpcUrl),
		});
	const balance = (address: Address) =>
		client.readContract({
			address: WETH,
			abi: erc20Abi,
			functionName: "balanceOf",
			args: [address],
		});
	const mine = async (hash: Hex) => {
		const receipt = await client.waitForTransactionReceipt({ hash });
		expect(receipt.status).toBe("success");
		return receipt;
	};

	beforeAll(async () => {
		chain = await spawnChain();
		client = createPublicClient({ chain: foundry, transport: http(chain.rpcUrl) });
		await mine(
			await wallet(0).writeContract({
				address: chain.trampolineFactory,
				abi: TrampolineFactoryAbi,
				functionName: "ensureDeployed",
				args: [wallet(5).account.address],
			}),
		);
		trampoline = await client.readContract({
			address: chain.trampolineFactory,
			abi: TrampolineFactoryAbi,
			functionName: "addressOf",
			args: [wallet(5).account.address],
		});
		// Exercise real execute authorization and self-call dispatch. Impersonation
		// supplies the immutable settlement caller on this local chain only.
		await mine(
			await wallet(2).writeContract({
				address: chain.escrow,
				abi: parseAbi(["function grantRole(bytes32 role, address account)"]),
				functionName: "grantRole",
				args: [keccak256(new TextEncoder().encode("SUBMITTER_ROLE")), GPV2_SETTLEMENT],
			}),
		);
		await client.request({
			method: "anvil_setBalance" as never,
			params: [GPV2_SETTLEMENT, toHex(10n ** 18n)] as never,
		});
		await client.request({
			method: "anvil_impersonateAccount" as never,
			params: [GPV2_SETTLEMENT] as never,
		});
	}, 30_000);
	afterAll(() => chain?.cleanup());

	async function execute(
		output: bigint,
		floor: bigint,
		gasLimit = 1_000_000n,
		expectedError?: string,
	) {
		const interactions = [
			...(output > 0n ? [{ target: WETH, value: output, callData: "0xd0e30db0" as Hex }] : []),
			encodeBuyTokenSweep(WETH, trampoline),
		];
		const proposal = {
			orderUidHash: keccak256(toHex(++nonce)),
			sellToken: WETH,
			buyToken: WETH,
			sellAmount: 0n,
			minBuyAmount: floor,
			quoteBuyAmount: floor,
			gasLimit,
			validUntil: 0xffffffffn,
			nonce,
		};
		const signature = await wallet(5).account.sign({
			hash: hashProposalData(
				await readByosDomain(client, trampoline),
				proposal,
				computeInteractionsHash(interactions),
			),
		});
		const settlement = createWalletClient({
			account: GPV2_SETTLEMENT,
			chain: foundry,
			transport: http(chain.rpcUrl),
		});
		const execution = {
			address: trampoline,
			abi: TrampolineAbi,
			functionName: "execute",
			args: [proposal, interactions, signature],
		} as const;
		if (expectedError) {
			await expect(
				client.simulateContract({ ...execution, account: GPV2_SETTLEMENT }),
			).rejects.toThrow(expectedError);
		}
		const hash = await settlement.sendTransaction({
			to: trampoline,
			gas: 1_000_000n,
			data: encodeFunctionData(execution),
		});
		return client.waitForTransactionReceipt({ hash });
	}

	it("delivers variable output plus existing residue with one signed self-sweep", async () => {
		const subSolver = wallet(5);
		await mine(await subSolver.sendTransaction({ to: WETH, value: 7n, data: "0xd0e30db0" }));
		await mine(
			await subSolver.writeContract({
				address: WETH,
				abi: erc20Abi,
				functionName: "transfer",
				args: [trampoline, 7n],
			}),
		);
		await mine(await subSolver.sendTransaction({ to: trampoline, value: 20n }));
		const before = await balance(GPV2_SETTLEMENT);
		const receipt = await execute(20n, 27n);
		expect(receipt.status).toBe("success");
		expect(await balance(trampoline)).toBe(0n);
		expect(await balance(GPV2_SETTLEMENT)).toBe(before + 27n);
		const events = parseEventLogs({
			abi: TrampolineAbi,
			logs: receipt.logs,
			eventName: "TokenSwept",
		});
		expect(events).toHaveLength(1);
		expect(events[0]?.args).toEqual({ _token: WETH, _amount: 27n });
	});

	it("skips an empty balance without a sweep event", async () => {
		const receipt = await execute(0n, 0n);
		expect(receipt.status).toBe("success");
		expect(
			parseEventLogs({ abi: TrampolineAbi, logs: receipt.logs, eventName: "TokenSwept" }),
		).toEqual([]);
	});

	it("rejects a direct sub-solver call", async () => {
		await expect(
			client.simulateContract({
				account: wallet(5).account,
				address: trampoline,
				abi: TrampolineAbi,
				functionName: "sweepToken",
				args: [WETH],
			}),
		).rejects.toThrow("Trampoline_OnlySelf");
	});

	it.each([
		{ constraint: "buy floor", floor: 21n, gasLimit: 1_000_000n, expectedError: undefined },
		{
			constraint: "signed gas budget",
			floor: 20n,
			gasLimit: 1n,
			expectedError: "Trampoline_GasLimitExceeded",
		},
	])(
		"rolls back output, sweep and nonce when the $constraint fails",
		async ({ floor, gasLimit, expectedError }) => {
			await mine(await wallet(5).sendTransaction({ to: trampoline, value: 20n }));
			const before = await balance(GPV2_SETTLEMENT);
			const nativeBefore = await client.getBalance({ address: trampoline });
			const receipt = await execute(20n, floor, gasLimit, expectedError);
			expect(receipt.status).toBe("reverted");
			expect(receipt.logs).toEqual([]);
			expect(await balance(GPV2_SETTLEMENT)).toBe(before);
			expect(await balance(trampoline)).toBe(0n);
			expect(await client.getBalance({ address: trampoline })).toBe(nativeBefore);
			expect(
				await client.readContract({
					address: trampoline,
					abi: TrampolineAbi,
					functionName: "noncesUsed",
					args: [nonce],
				}),
			).toBe(false);
		},
	);

	it("charges actual receipt gas for a budget revert and leaves a successful higher-gas route uncharged", async () => {
		const ctx = await createTestDb();
		try {
			const signer = wallet(5);
			const operator = new EscrowOperator(wallet(1), client, chain.escrow, chain.trampolineFactory);
			const cap = 1_000n;
			await mine(
				await signer.writeContract({
					address: chain.escrow,
					abi: EscrowAbi,
					functionName: "deposit",
					args: [signer.account.address],
					value: 10n ** 17n,
				}),
			);
			await mine(await signer.sendTransaction({ to: trampoline, value: 60n }));
			// A nonempty WETH slot is cheaper to update. The first run measures the same
			// route with residue, then sweeps the slot empty for the higher-cost run.
			await mine(
				await wallet(0).writeContract({
					address: WETH,
					abi: parseAbi(["function deposit() payable"]),
					functionName: "deposit",
					value: 2n,
				}),
			);
			await mine(
				await wallet(0).writeContract({
					address: WETH,
					abi: erc20Abi,
					functionName: "transfer",
					args: [trampoline, 1n],
				}),
			);
			await mine(
				await wallet(0).writeContract({
					address: WETH,
					abi: erc20Abi,
					functionName: "transfer",
					args: [GPV2_SETTLEMENT, 1n],
				}),
			);
			const baseline = await execute(20n, 20n);
			expect(baseline.status).toBe("success");
			const execution = (receipt: Awaited<ReturnType<typeof execute>>) =>
				parseEventLogs({ abi: TrampolineAbi, eventName: "Executed", logs: receipt.logs })[0]?.args;
			const baselineGas = execution(baseline)?._gasUsed;
			expect(baselineGas).toBeDefined();
			if (baselineGas === undefined) throw new Error("baseline execution missing");
			const failed = await execute(20n, 20n, baselineGas, "Trampoline_GasLimitExceeded");
			expect(failed.status).toBe("reverted");
			const allowed = baselineGas + 50_000n;
			const succeeded = await execute(20n, 20n, allowed);
			expect(succeeded.status).toBe("success");
			const delivered = execution(succeeded);
			expect(delivered?._gasUsed).toBeGreaterThan(baselineGas);
			expect(delivered?._gasUsed).toBeLessThanOrEqual(allowed);
			if (!delivered) throw new Error("successful execution missing");

			for (const [id, receipt, gasLimit] of [
				[1, failed, baselineGas],
				[2, succeeded, allowed],
			] as const) {
				const candidate: Candidate = {
					id,
					subSolver: signer.account.address,
					orderUid: `0x${String(id).repeat(112)}`,
					orderUidHash: id === 2 ? delivered._orderUidHash : keccak256(toHex(nonce - 1n)),
					sellToken: WETH,
					buyToken: WETH,
					sellAmount: 1n,
					minBuyAmount: 20n,
					quoteBuyAmount: 20n,
					gasLimit,
					interactions: [],
					interactionsHash: keccak256("0x"),
					validUntil: 0xffffffffn,
					nonce: BigInt(id),
					signature: "0xab",
					auctionId: 1,
					gasUsed: baseline.gasUsed,
					estimatedGas: baseline.gasUsed + gasLimit - baselineGas,
					trampoline,
					simulationBuyAmount: 20n,
					sellTokenRefPrice: "1000000000000000000",
					createdAt: new Date(),
				};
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
				const submitted = await store.get(ctx.db, id);
				if (!submitted) throw new Error("submitted proposal missing");
				await store.applySettlementOutcome(ctx.db, submitted, {
					kind: receipt.status === "reverted" ? "reverted" : "succeeded",
					txHash: receipt.transactionHash,
				});
			}
			const worker = {
				db: ctx.db,
				operator,
				minCollateral: cap,
				collateralRatioBps: 0n,
				workerId: "budget-receipts",
				logger: pino({ level: "silent" }),
				onAuditEvent: () => {},
			};
			await runRevertDebits(worker, new Map());
			await runRevertDebits(worker, new Map());
			await runBufferDebits(worker, new Map());
			expect(await ctx.db.select().from(deliveryObservations)).toMatchObject([
				{ proposalId: 2, completed: true, delta: "20" },
			]);
			const requested = failed.gasUsed * failed.effectiveGasPrice + cap;
			expect(
				await ctx.db
					.select()
					.from(debitOperations)
					.where(eq(debitOperations.subSolver, signer.account.address.toLowerCase())),
			).toMatchObject([
				{
					sourceId: "proposal:1",
					status: "completed",
					amount: requested.toString(),
					collectedAmount: requested.toString(),
				},
			]);
			expect((await store.getIncludingLog(ctx.db, 2))?.penaltyTxHash).toBeNull();
		} finally {
			await ctx.cleanup();
		}
	});
});
