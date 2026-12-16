import { describe, expect, it } from "vitest";
import { parseConfig, safeConfigForLogging } from "../config.js";

const base = {
	DATABASE_URL: "postgres://localhost/byos",
	CHAIN_ID: "1",
	TRAMPOLINE_FACTORY: "0xe05fcc23807536bee418f142d19fa0d21bb0cff7",
	RPC_URL: "http://localhost:8545",
	ESCROW_ADDRESS: "0xb1f1ee126e9c96231cc3d3fad7c08b4cf873b1f1",
	DEFAULT_GAS_PRICE: "1000000000",
	OPERATOR_PRIVATE_KEY: `0x${"11".repeat(32)}`,
};

describe("parseConfig", () => {
	it("requires a bearer token for sub-solver forwarding and redacts it", () => {
		const forwarding = { ...base, SUBSOLVERS_ENDPOINTS: "http://subsolver:3001" };
		expect(() => parseConfig(forwarding)).toThrow(/SUBSOLVER_BEARER/);
		const config = parseConfig({ ...forwarding, SUBSOLVER_BEARER: "secret" });
		expect(config.SUBSOLVER_BEARER).toBe("secret");
		expect(safeConfigForLogging(config).SUBSOLVER_BEARER).toBe("<redacted>");
	});

	it("uses configurable proposal payload limits", () => {
		const defaults = parseConfig(base);
		expect(defaults.MAX_PROPOSAL_BODY_BYTES).toBe(262144);
		expect(defaults.MAX_PROPOSAL_INTERACTIONS).toBe(32);
		expect(defaults.MAX_INTERACTION_CALLDATA_BYTES).toBe(16384);
		expect(defaults.MAX_PROPOSAL_CALLDATA_BYTES).toBe(65536);
		expect(defaults.MAX_PROPOSAL_U256_DIGITS).toBe(78);
		for (const key of [
			"MAX_PROPOSAL_BODY_BYTES",
			"MAX_PROPOSAL_INTERACTIONS",
			"MAX_INTERACTION_CALLDATA_BYTES",
			"MAX_PROPOSAL_CALLDATA_BYTES",
			"MAX_PROPOSAL_U256_DIGITS",
		]) {
			for (const value of ["0", "-1", "1.5", "Infinity", "NaN"]) {
				expect(() => parseConfig({ ...base, [key]: value })).toThrow(key);
			}
			expect(parseConfig({ ...base, [key]: "10" })[key as keyof typeof defaults]).toBe(10);
		}
		expect(() => parseConfig({ ...base, MAX_PROPOSAL_U256_DIGITS: "79" })).toThrow(
			"MAX_PROPOSAL_U256_DIGITS",
		);
	});

	it("parses a minimal config with all required fields", () => {
		const config = parseConfig(base);
		expect(config.RPC_URL).toBe(base.RPC_URL);
		expect(config.ESCROW_ADDRESS).toBe(base.ESCROW_ADDRESS);
	});

	it("accepts every EVM chain CoW settles on", () => {
		for (const id of [1, 56, 100, 137, 8453, 42161, 43114, 11155111]) {
			expect(parseConfig({ ...base, CHAIN_ID: String(id) }).CHAIN_ID).toBe(id);
		}
	});

	it("rejects a chain CoW does not settle on", () => {
		// The chain drives viem's Multicall3 lookup for the batched escrow
		// reads, so an id we cannot describe must fail at startup rather than
		// leave the balance cache silently empty.
		expect(() => parseConfig({ ...base, CHAIN_ID: "999999" })).toThrow(/CHAIN_ID/);
	});

	it("rejects Solana, which BYOS cannot settle on", () => {
		expect(() => parseConfig({ ...base, CHAIN_ID: "1000000001" })).toThrow(/CHAIN_ID/);
	});

	it("rejects a fractional count or duration", () => {
		// These are not cosmetic bounds. The three rate constants reach
		// BigInt() in the tier function, and the window, negative TTL and
		// active-set cap reach EXPIRE, SET EX and ZREMRANGEBYRANK — each
		// throws on a fractional value at request time, not at startup.
		const knobs = [
			"RATE_LIMIT_WINDOW_SECS",
			"RATE_LIMIT_IP_PER_WINDOW",
			"RATE_PER_UNIT",
			"RATE_MIN_PER_WINDOW",
			"RATE_MAX_PER_WINDOW",
			"BALANCE_REFRESH_INTERVAL_SECS",
			"BALANCE_EVICTION_SECS",
			"BALANCE_NEGATIVE_TTL_SECS",
			"BALANCE_ACTIVE_SET_MAX",
			"BALANCE_REFRESH_BATCH_SIZE",
		];

		for (const knob of knobs) {
			expect(() => parseConfig({ ...base, [knob]: "1.5" }), knob).toThrow(knob);
		}
	});

	it("accepts a fixed rate, where the floor equals the ceiling", () => {
		const config = parseConfig({
			...base,
			RATE_MIN_PER_WINDOW: "500",
			RATE_MAX_PER_WINDOW: "500",
		});

		expect(config.RATE_MIN_PER_WINDOW).toBe(500);
	});

	it("rejects a floor above the ceiling", () => {
		expect(() =>
			parseConfig({ ...base, RATE_MIN_PER_WINDOW: "501", RATE_MAX_PER_WINDOW: "500" }),
		).toThrow(/RATE_MIN_PER_WINDOW/);
	});

	it("defaults MIN_COLLATERAL to 10^16 wei when not set", () => {
		// The default is a placeholder (COW-1265) — identical to what the old
		// per-chain table carried for every EVM chain. Operators override it via
		// MIN_COLLATERAL when deploying.
		expect(parseConfig(base).MIN_COLLATERAL).toBe("10000000000000000");
	});

	it("rejects a MIN_COLLATERAL that is not a decimal wei amount", () => {
		expect(() => parseConfig({ ...base, MIN_COLLATERAL: "0.5" })).toThrow(/MIN_COLLATERAL/);
	});

	it("rejects a missing RPC_URL", () => {
		const { RPC_URL: _dropped, ...partial } = base;
		expect(() => parseConfig(partial)).toThrow(/RPC_URL/);
	});

	it("rejects a missing ESCROW_ADDRESS", () => {
		const { ESCROW_ADDRESS: _dropped, ...partial } = base;
		expect(() => parseConfig(partial)).toThrow(/ESCROW_ADDRESS/);
	});

	it("rejects a missing OPERATOR_PRIVATE_KEY", () => {
		const { OPERATOR_PRIVATE_KEY: _dropped, ...partial } = base;
		expect(() => parseConfig(partial)).toThrow(/OPERATOR_PRIVATE_KEY/);
	});

	it("rejects a malformed escrow address", () => {
		expect(() => parseConfig({ ...base, ESCROW_ADDRESS: "not-an-address" })).toThrow(
			/ESCROW_ADDRESS/,
		);
	});
});

describe("production configuration", () => {
	const token = "driver-secret._~+/-==";
	const submitter = "0x1111111111111111111111111111111111111111";
	const production = {
		...base,
		NODE_ENV: "production",
		SOLVE_BEARER_TOKEN: token,
		SUBMITTER_ADDRESS: submitter,
	};

	it.each([undefined, "development", "test"])(
		"keeps security settings optional with NODE_ENV=%s without changing the mode",
		(NODE_ENV) => {
			const config = parseConfig({ ...base, NODE_ENV });
			expect(config.NODE_ENV).toBe(NODE_ENV);
			expect(config.SOLVE_BEARER_TOKEN).toBeUndefined();
			expect(config.SUBMITTER_ADDRESS).toBeUndefined();
		},
	);

	it("accepts production settings and preserves the configured values", () => {
		const config = parseConfig(production);
		expect(config.NODE_ENV).toBe("production");
		expect(config.SOLVE_BEARER_TOKEN).toBe(token);
		expect(config.SUBMITTER_ADDRESS).toBe(submitter);
	});

	it.each([undefined, "", " ", "\t\n"])(
		"rejects a missing or blank production bearer token: %j",
		(SOLVE_BEARER_TOKEN) => {
			expect(() => parseConfig({ ...production, SOLVE_BEARER_TOKEN })).toThrow(
				/SOLVE_BEARER_TOKEN: must be nonblank when NODE_ENV is production/,
			);
		},
	);

	it.each([undefined, "", "not-an-address", "0x1234"])(
		"rejects a missing or invalid production submitter: %j",
		(SUBMITTER_ADDRESS) => {
			expect(() => parseConfig({ ...production, SUBMITTER_ADDRESS })).toThrow(/SUBMITTER_ADDRESS:/);
		},
	);

	it("reports both missing production settings", () => {
		expect(() => parseConfig({ ...base, NODE_ENV: "production" })).toThrow(
			/SOLVE_BEARER_TOKEN:[\s\S]*SUBMITTER_ADDRESS:/,
		);
	});

	it("does not expose the production token in logs or validation errors", () => {
		const logged = safeConfigForLogging(parseConfig(production));
		expect(logged.SOLVE_BEARER_TOKEN).toBe("<redacted>");
		expect(JSON.stringify(logged)).not.toContain(token);
		let message = "";
		try {
			parseConfig({ ...production, SUBMITTER_ADDRESS: undefined });
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			message = error.message;
		}
		expect(message).toContain("SUBMITTER_ADDRESS:");
		expect(message).not.toContain(token);
	});
});

describe("SUBSOLVER_WHITELIST", () => {
	it("is null when not set", () => {
		expect(parseConfig(base).SUBSOLVER_WHITELIST).toBeNull();
	});

	it("is null when set to an empty string", () => {
		expect(parseConfig({ ...base, SUBSOLVER_WHITELIST: "" }).SUBSOLVER_WHITELIST).toBeNull();
	});

	it("parses a single address into a one-element set", () => {
		const whitelist = parseConfig({
			...base,
			SUBSOLVER_WHITELIST: "0xaabbccddaabbccddaabbccddaabbccddaabbccdd",
		}).SUBSOLVER_WHITELIST;
		expect(whitelist?.size).toBe(1);
		expect(whitelist?.has("0xaabbccddaabbccddaabbccddaabbccddaabbccdd")).toBe(true);
	});

	it("parses multiple comma-separated addresses", () => {
		const whitelist = parseConfig({
			...base,
			SUBSOLVER_WHITELIST:
				"0xaabbccddaabbccddaabbccddaabbccddaabbccdd,0x1122334411223344112233441122334411223344",
		}).SUBSOLVER_WHITELIST;
		expect(whitelist?.size).toBe(2);
		expect(whitelist?.has("0xaabbccddaabbccddaabbccddaabbccddaabbccdd")).toBe(true);
		expect(whitelist?.has("0x1122334411223344112233441122334411223344")).toBe(true);
	});

	it("normalises addresses to lowercase", () => {
		const whitelist = parseConfig({
			...base,
			SUBSOLVER_WHITELIST: "0xAABBCCDDaabbccddaabbccddaabbccddaabbccdd",
		}).SUBSOLVER_WHITELIST;
		expect(whitelist?.has("0xaabbccddaabbccddaabbccddaabbccddaabbccdd")).toBe(true);
	});
});

describe("rate limit config", () => {
	it("defaults the tier and window to values sized from poll volume", () => {
		const config = parseConfig(base);

		expect(config.RATE_LIMIT_WINDOW_SECS).toBe(60);
		expect(config.RATE_UNIT_WEI).toBe("100000000000000000");
		expect(config.RATE_PER_UNIT).toBe(300);
		expect(config.RATE_MIN_PER_WINDOW).toBe(120);
		expect(config.RATE_MAX_PER_WINDOW).toBe(3000);
		expect(config.RATE_LIMIT_IP_PER_WINDOW).toBe(6000);
	});

	it("rejects a zero rate unit, which would divide by zero at startup", () => {
		expect(() => parseConfig({ ...base, RATE_UNIT_WEI: "0" })).toThrow(/RATE_UNIT_WEI/);
	});

	it("rejects a minimum rate above the maximum", () => {
		expect(() =>
			parseConfig({ ...base, RATE_MIN_PER_WINDOW: "5000", RATE_MAX_PER_WINDOW: "3000" }),
		).toThrow(/RATE_MIN_PER_WINDOW/);
	});

	it("defaults the balance refresh loop to bounded, self-evicting values", () => {
		const config = parseConfig(base);

		expect(config.BALANCE_REFRESH_INTERVAL_SECS).toBe(60);
		// An hour of idleness, well past MAX_PROPOSAL_LIFETIME_SECS, so
		// eviction can never orphan reserve accounting.
		expect(config.BALANCE_EVICTION_SECS).toBe(3600);
		expect(config.BALANCE_NEGATIVE_TTL_SECS).toBe(600);
		// The cap is an RPC deadline as much as a memory bound: a tick issues
		// ceil(cap / batch) requests back to back.
		expect(config.BALANCE_ACTIVE_SET_MAX).toBe(10_000);
	});
});

describe("token-list refresh configuration", () => {
	it("defaults to hourly refresh and accepts an override", () => {
		expect(parseConfig(base).TOKEN_LIST_REFRESH_INTERVAL_SECS).toBe(3600);
		expect(
			parseConfig({ ...base, TOKEN_LIST_REFRESH_INTERVAL_SECS: "600" })
				.TOKEN_LIST_REFRESH_INTERVAL_SECS,
		).toBe(600);
	});
	it.each(["0", "-1", "1.5", "NaN"])("rejects invalid interval %s", (value) => {
		expect(() => parseConfig({ ...base, TOKEN_LIST_REFRESH_INTERVAL_SECS: value })).toThrow(
			"TOKEN_LIST_REFRESH_INTERVAL_SECS",
		);
	});
});
