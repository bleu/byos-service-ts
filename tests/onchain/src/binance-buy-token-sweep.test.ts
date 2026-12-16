/** Actual Trampoline execution on disposable Anvil state; no live network required. */
import {
	computeInteractionsHash,
	hashProposalData,
	readByosDomain,
	TrampolineAbi,
	TrampolineFactoryAbi,
} from "@byos/common";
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
});
