import { describe, expect, it } from "vitest";
import { parseConfig } from "./config.js";

const base = {
	SHOULD_SWEEP_BUY_TOKENS: "false",
	BINANCE_API_KEY: "key",
	BINANCE_SECRET_KEY: "secret",
	DISCOVERY_METHOD: "solve",
	BYOS_URL: "http://byos",
	RPC_URL: "http://rpc",
	SUBSOLVER_PRIVATE_KEY: "0x01",
	CHAIN_ID: "56",
	TRAMPOLINE_FACTORY: "0x0000000000000000000000000000000000000001",
	GPV2_SETTLEMENT: "0x0000000000000000000000000000000000000002",
};

describe("solve discovery config", () => {
	it("accepts Avalanche mainnet for quote and proposal configuration", () => {
		expect(parseConfig({ ...base, CHAIN_ID: "43114", SUBSOLVER_BEARER: "secret" }).chainId).toBe(
			43114,
		);
	});
	it.each(["orderbook", "aws"])("requires a URL for %s", (method) => {
		expect(() => parseConfig({ ...base, DISCOVERY_METHOD: method })).toThrow(/DISCOVERY_URL/);
		expect(
			parseConfig({ ...base, DISCOVERY_METHOD: method, DISCOVERY_URL: "http://discovery" })
				.discoveryMethod,
		).toBe(method);
	});
	it("defaults and validates selection and listener settings", () => {
		expect(parseConfig({ ...base, SUBSOLVER_BEARER: "secret" })).toMatchObject({
			closeToExecutionTopN: 20,
			solvePort: 3001,
		});
		expect(
			parseConfig({
				...base,
				SUBSOLVER_BEARER: "secret",
				CLOSE_TO_EXECUTION_TOP_N: "5",
				SOLVE_PORT: "3002",
			}),
		).toMatchObject({
			closeToExecutionTopN: 5,
			solvePort: 3002,
		});
		expect(() =>
			parseConfig({ ...base, SUBSOLVER_BEARER: "secret", CLOSE_TO_EXECUTION_TOP_N: "0" }),
		).toThrow(/CLOSE_TO_EXECUTION_TOP_N/);
		expect(() => parseConfig({ ...base, SUBSOLVER_BEARER: "invalid token" })).toThrow(
			/SUBSOLVER_BEARER/,
		);
	});

	it("requires a nonempty bearer token", () => {
		expect(() => parseConfig(base)).toThrow(/SUBSOLVER_BEARER/);
		expect(() => parseConfig({ ...base, SUBSOLVER_BEARER: "" })).toThrow(/SUBSOLVER_BEARER/);
	});
	it("passes the token to the solve listener", () => {
		expect(parseConfig({ ...base, SUBSOLVER_BEARER: "secret" })).toMatchObject({
			discoveryMethod: "solve",
			subsolverBearer: "secret",
		});
	});
	it("does not require a token for polling", () => {
		expect(
			parseConfig({ ...base, DISCOVERY_METHOD: "orderbook", DISCOVERY_URL: "http://orderbook" })
				.discoveryMethod,
		).toBe("orderbook");
	});
});

describe("correlated slippage config", () => {
	it("defaults to 5 bps without requiring the environment variable", () => {
		expect(parseConfig({ ...base, SUBSOLVER_BEARER: "secret" }).correlatedSlippageBps).toBe(5);
	});

	it.each([0, 7, 10_000])("accepts %i bps", (bps) => {
		expect(
			parseConfig({ ...base, SUBSOLVER_BEARER: "secret", CORRELATED_SLIPPAGE_BPS: String(bps) })
				.correlatedSlippageBps,
		).toBe(bps);
	});

	it.each(["-1", "10001", "1.5", "invalid", "Infinity"])("rejects invalid slippage %s", (bps) => {
		expect(() =>
			parseConfig({ ...base, SUBSOLVER_BEARER: "secret", CORRELATED_SLIPPAGE_BPS: bps }),
		).toThrow(/CORRELATED_SLIPPAGE_BPS/);
	});
});

describe("health listener config", () => {
	it.each(["orderbook", "aws", "solve"])(
		"provides the listener port in %s mode",
		(discoveryMethod) => {
			const env = {
				...base,
				DISCOVERY_METHOD: discoveryMethod,
				DISCOVERY_URL: "http://discovery",
				SUBSOLVER_BEARER: "secret",
			};
			expect(parseConfig(env)).toMatchObject({ solvePort: 3001 });
			expect(parseConfig({ ...env, SOLVE_PORT: "3002" })).toMatchObject({ solvePort: 3002 });
			expect(() => parseConfig({ ...env, SOLVE_PORT: "0" })).toThrow(/SOLVE_PORT/);
		},
	);
});

describe("buy-token sweep config", () => {
	const env = { ...base, SUBSOLVER_BEARER: "secret", SHOULD_SWEEP_BUY_TOKENS: undefined };
	it("defaults to enabled without an external executor", () => {
		expect(parseConfig(env).shouldSweepBuyTokens).toBe(true);
	});

	it.each(["true", "false"])("accepts an explicit sweep flag %s", (flag) => {
		expect(parseConfig({ ...env, SHOULD_SWEEP_BUY_TOKENS: flag }).shouldSweepBuyTokens).toBe(
			flag === "true",
		);
	});

	it.each(["", "yes", "1", "TRUE"])("rejects an invalid sweep flag %s", (flag) => {
		expect(() => parseConfig({ ...env, SHOULD_SWEEP_BUY_TOKENS: flag })).toThrow(
			/SHOULD_SWEEP_BUY_TOKENS/,
		);
	});
});

describe("significant native-token threshold", () => {
	it.each(["orderbook", "aws", "solve"])("defaults to one native token in %s mode", (method) => {
		expect(
			parseConfig({
				...base,
				DISCOVERY_METHOD: method,
				DISCOVERY_URL: "http://discovery",
				SUBSOLVER_BEARER: "secret",
			}).significantNativeTokenWei,
		).toBe(10n ** 18n);
	});
	it.each(["0", "1", "500000000000000000", "900719925474099312345"])(
		"preserves exact decimal wei %s",
		(value) => {
			expect(
				parseConfig({ ...base, SUBSOLVER_BEARER: "secret", SIGNIFICANT_NATIVE_TOKEN_WEI: value })
					.significantNativeTokenWei,
			).toBe(BigInt(value));
		},
	);
	it.each(["-1", "1.5", "1e18", "0x10", "", "invalid"])("rejects invalid wei %s", (value) => {
		expect(() =>
			parseConfig({ ...base, SUBSOLVER_BEARER: "secret", SIGNIFICANT_NATIVE_TOKEN_WEI: value }),
		).toThrow(/SIGNIFICANT_NATIVE_TOKEN_WEI/);
	});
});

describe("simulation concurrency", () => {
	it("defaults to 32 and accepts overrides", () => {
		const env = { ...base, SUBSOLVER_BEARER: "secret" };
		expect(parseConfig(env).simulationConcurrency).toBe(32);
		expect(parseConfig({ ...env, SIMULATION_CONCURRENCY: "8" }).simulationConcurrency).toBe(8);
	});
	it.each(["0", "-1", "1.5", "invalid", "Infinity"])("rejects invalid concurrency %s", (value) => {
		expect(() =>
			parseConfig({ ...base, SUBSOLVER_BEARER: "secret", SIMULATION_CONCURRENCY: value }),
		).toThrow(/SIMULATION_CONCURRENCY/);
	});
});
