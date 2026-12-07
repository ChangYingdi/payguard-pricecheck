import type { PolicyConfig } from "./types.ts";

/** Well-known Solana mints referenced by the default policy and demos. */
export const MINTS = {
  wrappedSol: "So11111111111111111111111111111111111111112",
  usdc: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  usdt: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
} as const;

/**
 * Default policy. Thresholds are deliberately conservative for a payment
 * gate: a 1% price deviation is worth a human look, 3% is not a price an
 * agent should pay without asking anyone. On-chain thresholds were
 * calibrated against live CoinGecko data (2026-12-07): even BONK's
 * deepest pool holds under $200k, so pool-reserve warnings are set to
 * catch genuinely thin exits, not to flag every memecoin.
 */
export const defaultPolicy: PolicyConfig = {
  deviationWarnBps: 100,
  deviationBlockBps: 300,
  minVolume24hUsd: 1_000_000,
  lowVolumeBlockUsd: 100_000,
  volatilityWarnPct: 15,
  volatilityBlockPct: 35,
  maxSinglePaymentUsd: 10_000,
  minPoolReserveUsd: 250_000,
  lowPoolReserveBlockUsd: 25_000,
  poolAgeWarnDays: 14,
  poolAgeBlockDays: 1,
  holderConcentrationWarnPct: 50,
  holderConcentrationBlockPct: 75,
  gtScoreWarnBelow: 50,
  // Circle and Tether retain mint/freeze authority by design; flagging
  // USDC/USDT payments for it would train operators to ignore the gate.
  trustedMints: [MINTS.usdc, MINTS.usdt],
  counterpartyAllowlist: [],
  maxDataAgeSeconds: 180,
  poolImpactWarnPct: 5,
  poolImpactBlockPct: 25,
  mintPriceDeviationWarnBps: 300,
  mintPriceDeviationBlockBps: 1000,
};

export interface AppConfig {
  apiKey: string | null;
  baseUrl: string;
  keyHeader: Record<string, string>;
}

/**
 * The CoinGecko key is read from the environment only. With an Analyst key
 * present we talk to the Pro endpoint; without one we fall back to the
 * public endpoint, which is rate-limited but functional for development.
 * COINGECKO_BASE_URL overrides the base URL if a key was issued against a
 * different endpoint than expected.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const key = env.COINGECKO_API_KEY?.trim();
  const override = env.COINGECKO_BASE_URL?.trim();
  if (key) {
    return {
      apiKey: key,
      baseUrl: override || "https://pro-api.coingecko.com/api/v3",
      keyHeader: { "x-cg-pro-api-key": key },
    };
  }
  return {
    apiKey: null,
    baseUrl: override || "https://api.coingecko.com/api/v3",
    keyHeader: {},
  };
}

/**
 * Load a local .env into process.env when present (Node >= 22 built-in),
 * so `node src/index.ts` works right after `cp .env.example .env`.
 * Existing environment variables win; a missing file is not an error.
 */
export function loadDotEnv(path = ".env"): void {
  try {
    process.loadEnvFile(path);
  } catch {
    // No .env file: public-endpoint fallback or real env vars apply.
  }
}
