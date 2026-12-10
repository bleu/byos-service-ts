import "dotenv/config";
import { byosDomain, TrampolineFactoryAbi } from "@byos/common";
import {
	AwsOrderbookClient,
	ByosClient,
	createHealthApp,
	createPollingSubsolver,
	createRouteBidder,
	createSolveApp,
	OrderbookClient,
	OrderFilter,
	RequestBudget,
	resolveEnsoBuyTokenSweep,
	type SignProposalData,
	SolveOrderbookClient,
} from "@byos/subsolver-core";
import { serve } from "@hono/node-server";
import pino from "pino";
import { createPublicClient, erc20Abi, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { parseConfig } from "./config.js";
import {
	createFrontierProvider,
	FRONTIER_BATCH_ROUTER,
	FRONTIER_VAULT,
} from "./frontier-provider.js";

const now = () => BigInt(Math.floor(Date.now() / 1000));

async function main() {
	const config = parseConfig();
	const logger = pino({
		level: config.logLevel,
		...(config.jsonLogs ? {} : { transport: { target: "pino-pretty" } }),
	});
	const publicClient = createPublicClient({
		transport: http(config.rpcUrl, { timeout: 10_000, retryCount: 0 }),
	});
	if ((await publicClient.getChainId()) !== config.chainId) {
		throw new Error("Frontier sub-solver requires a Base RPC (chain 8453)");
	}
	const account = privateKeyToAccount(config.privateKey);
	const [trampoline, sweep, routerCode, vaultCode] = await Promise.all([
		publicClient.readContract({
			address: config.trampolineFactory,
			abi: TrampolineFactoryAbi,
			functionName: "addressOf",
			args: [account.address],
		}),
		resolveEnsoBuyTokenSweep(config.weirollRouter, publicClient),
		publicClient.getCode({ address: FRONTIER_BATCH_ROUTER }),
		publicClient.getCode({ address: FRONTIER_VAULT }),
	]);
	if (!routerCode || routerCode === "0x" || !vaultCode || vaultCode === "0x") {
		throw new Error("Frontier Vault or AggregatorBatchRouter has no code on the configured RPC");
	}
	logger.info({ trampoline, subSolver: account.address }, "resolved Frontier trampoline");
	const domain = byosDomain(config.chainId, config.trampolineFactory);
	const signFn: SignProposalData = (params) => account.signTypedData(params);

	const discovery =
		config.discoveryMethod === "solve"
			? {
					method: "solve" as const,
					orderbook: new SolveOrderbookClient(logger),
					bearer: config.subsolverBearer,
				}
			: {
					method: "poll" as const,
					orderbook:
						config.discoveryMethod === "aws"
							? new AwsOrderbookClient(config.discoveryUrl, publicClient, config.settlement, {
									logger,
								})
							: new OrderbookClient(config.discoveryUrl),
				};
	const provider = createFrontierProvider({
		endpoint: config.frontierUrl,
		timeoutMs: config.timeoutMs,
		slippageBps: config.slippageBps,
		proposalTtlSeconds: config.proposalTtlSeconds,
		readDecimals: (token) =>
			publicClient.readContract({
				address: token,
				abi: erc20Abi,
				functionName: "decimals",
			}),
		trampoline,
		settlement: config.settlement,
		sweep,
	});
	const bidRoute = await createRouteBidder({
		concurrency: config.simulationConcurrency,
		client: publicClient,
		chainId: config.chainId,
		settlement: config.settlement,
		trampoline,
		factory: config.trampolineFactory,
		domain,
		signFn,
		logger,
	});
	const subsolver = createPollingSubsolver({
		config,
		orderbook: discovery.orderbook,
		byos: new ByosClient(config.byosUrl, domain, signFn),
		provider,
		domain,
		signFn,
		logger,
		budget: new RequestBudget(config.byosRequestsPerMinute, config.byosReadReserve),
		orderFilter: new OrderFilter({ closeToExecutionTopN: config.closeToExecutionTopN }),
		bidRoute,
	});
	await subsolver.synchronize(now());
	const poll = async () => {
		try {
			await subsolver.pollOnce(now());
		} catch (error) {
			logger.warn({ err: error }, "Frontier discovery cycle failed");
		}
	};
	const app =
		discovery.method === "solve"
			? createSolveApp(discovery.orderbook, discovery.bearer, poll)
			: createHealthApp();
	const server = serve({ fetch: app.fetch, port: config.solvePort }, ({ port }) => {
		logger.info({ port, discoveryMethod: config.discoveryMethod }, "Frontier listener started");
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	let stopping = false;
	if (discovery.method === "poll") {
		const tick = async () => {
			await poll();
			if (!stopping) timer = setTimeout(tick, config.pollIntervalSeconds * 1000);
		};
		timer = setTimeout(tick, config.pollIntervalSeconds * 1000);
	}
	const shutdown = () => {
		stopping = true;
		clearTimeout(timer);
		server.close();
	};
	process.once("SIGTERM", shutdown);
	process.once("SIGINT", shutdown);
}

main().catch((error) => {
	console.error("fatal:", error);
	process.exit(1);
});
