export interface QuoteRequest {
  /** CoinGecko coin id, e.g. "solana" */
  tokenId: string;
  /** Price the agent was quoted, in USD per token */
  quotedPriceUsd: number;
  /** Total size of the proposed payment or swap, in USD */
  amountUsd: number;
  /**
   * Solana mint address of the token being bought/paid in. When present,
   * the gate adds the on-chain layer (pool liquidity and age, holder
   * concentration, mint/freeze authority, honeypot flag) from CoinGecko's
   * onchain endpoints.
   */
  mintAddress?: string;
  /**
   * Counterparty the agent would pay or trade with (wallet or pool
   * address). Checked against the policy allowlist when one is configured.
   */
  counterparty?: string;
}

export interface MarketSnapshot {
  tokenId: string;
  priceUsd: number;
  volume24hUsd: number;
  /** Null when CoinGecko reports no 24h change (new listings); the gate
   *  warns on unknown volatility instead of assuming zero. */
  priceChange24hPct: number | null;
  marketCapUsd: number | null;
  /** ISO timestamp of when the data was fetched (or recorded, for fixtures) */
  fetchedAt: string;
  /** Endpoint URL the numbers came from */
  source: string;
  mode: "live" | "offline-fixture";
}

export type AuthorityFlag = "yes" | "no" | "unknown";

/**
 * On-chain risk snapshot for one Solana mint, assembled from CoinGecko's
 * onchain endpoints (token, pools, top holders, token info). Every field
 * is a number the verdict can cite; `sources` lists the exact endpoints.
 */
export interface OnchainSnapshot {
  mintAddress: string;
  symbol: string | null;
  /** On-chain spot price in USD (cross-check against the markets price) */
  priceUsd: number | null;
  /** Total reserve across all pools for this mint, USD */
  totalReserveUsd: number | null;
  /** Reserve of the deepest single pool, USD — the exit-liquidity number */
  topPoolReserveUsd: number | null;
  topPoolAddress: string | null;
  topPoolDex: string | null;
  /** Age of the deepest pool in days */
  topPoolAgeDays: number | null;
  /**
   * Age of the oldest pool on the first pools page, days. The deepest
   * pool is often a freshly opened CLMM pool even for ancient tokens,
   * so pool track record is judged on the oldest pool, not the deepest.
   */
  oldestPoolAgeDays: number | null;
  /** Combined share of supply held by the top 10 holders, percent */
  top10HolderPct: number | null;
  /** GeckoTerminal trust score 0-100, when CoinGecko provides one */
  gtScore: number | null;
  mintAuthority: AuthorityFlag;
  freezeAuthority: AuthorityFlag;
  isHoneypot: AuthorityFlag;
  fetchedAt: string;
  sources: string[];
  mode: "live" | "offline-fixture";
}

export interface PolicyConfig {
  /** Deviation from market price that raises a warning, in basis points */
  deviationWarnBps: number;
  /** Deviation from market price that blocks the payment, in basis points */
  deviationBlockBps: number;
  /** 24h traded volume below this (USD) raises a liquidity warning */
  minVolume24hUsd: number;
  /** 24h traded volume below this (USD) blocks: market too thin to trust */
  lowVolumeBlockUsd: number;
  /** Absolute 24h price move above this (%) raises a volatility warning */
  volatilityWarnPct: number;
  /** Absolute 24h price move above this (%) blocks the payment */
  volatilityBlockPct: number;
  /** Single-payment ceiling in USD, carried over from the Payguard policy set */
  maxSinglePaymentUsd: number;
  /** Deepest-pool reserve below this (USD) raises a warning */
  minPoolReserveUsd: number;
  /** Deepest-pool reserve below this (USD) blocks: no credible exit */
  lowPoolReserveBlockUsd: number;
  /** Deepest pool younger than this (days) raises a warning */
  poolAgeWarnDays: number;
  /** Deepest pool younger than this (days) blocks */
  poolAgeBlockDays: number;
  /** Top-10 holder share at/above this (%) raises a warning */
  holderConcentrationWarnPct: number;
  /** Top-10 holder share at/above this (%) blocks */
  holderConcentrationBlockPct: number;
  /** GeckoTerminal score below this raises a warning */
  gtScoreWarnBelow: number;
  /**
   * Mints whose issuer is trusted to retain mint/freeze authority
   * (regulated stablecoins). Authority checks pass for these mints;
   * every other check still applies.
   */
  trustedMints: string[];
  /**
   * Counterparty allowlist (wallet/pool addresses). When non-empty, a
   * quote naming a counterparty outside the list — or none at all — is
   * blocked. Empty means the check is off.
   */
  counterpartyAllowlist: string[];
  /**
   * Live market data older than this (seconds) raises a staleness
   * warning. Recorded offline fixtures are exempt — they are replay,
   * not a claim about now.
   */
  maxDataAgeSeconds: number;
  /** Payment above this % of the deepest pool's reserve warns (exit impact) */
  poolImpactWarnPct: number;
  /** Payment above this % of the deepest pool's reserve blocks */
  poolImpactBlockPct: number;
  /**
   * On-chain spot price vs markets price divergence that warns, bps.
   * A mint whose own pools price it far from the named token's market
   * price is the wrong mint (or a lookalike), whatever its pools say.
   */
  mintPriceDeviationWarnBps: number;
  /** Mint/market price divergence that blocks, bps */
  mintPriceDeviationBlockBps: number;
}

export type Decision = "ALLOW" | "FLAG" | "BLOCK";

export interface Reason {
  check: string;
  /** "info" records a check that ran but cannot pass/fail on the data
   *  CoinGecko returns (e.g. honeypot "unknown"); it never changes
   *  the decision, but the check is never silently skipped either. */
  outcome: "pass" | "info" | "warn" | "block";
  observed: string;
  threshold: string;
  detail: string;
}

export interface Verdict {
  decision: Decision;
  tokenId: string;
  quotedPriceUsd: number;
  marketPriceUsd: number;
  deviationBps: number;
  amountUsd: number;
  mintAddress?: string;
  counterparty?: string;
  reasons: Reason[];
  dataSource: string;
  dataFetchedAt: string;
  dataMode: "live" | "offline-fixture";
  /** Present when the on-chain layer ran (or was attempted) */
  onchain?: {
    symbol: string | null;
    topPoolReserveUsd: number | null;
    topPoolAgeDays: number | null;
    oldestPoolAgeDays: number | null;
    top10HolderPct: number | null;
    gtScore: number | null;
    mintAuthority: AuthorityFlag;
    freezeAuthority: AuthorityFlag;
    isHoneypot: AuthorityFlag;
    sources: string[];
    fetchedAt: string;
  };
}
