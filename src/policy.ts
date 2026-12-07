import type {
  MarketSnapshot,
  OnchainSnapshot,
  PolicyConfig,
  QuoteRequest,
  Reason,
  Verdict,
} from "./types.ts";

function usd(n: number): string {
  return `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function deviationBps(quoted: number, market: number): number {
  return Math.round((Math.abs(quoted - market) / market) * 10_000);
}

function isPositiveFinite(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

/**
 * Reject malformed quotes before any data is fetched. A gate that
 * ALLOWs a NaN price because every comparison came out false is worse
 * than no gate, so shape errors throw — every caller (CLI, MCP,
 * Agent Kit) turns the throw into its own fail-closed surface.
 */
export function validateQuote(quote: QuoteRequest): void {
  if (!quote || typeof quote.tokenId !== "string" || !quote.tokenId.trim()) {
    throw new Error("Quote tokenId must be a non-empty CoinGecko coin id");
  }
  if (!isPositiveFinite(quote.quotedPriceUsd)) {
    throw new Error(
      `Quote quotedPriceUsd must be a positive finite number, got ${String(quote.quotedPriceUsd)}`,
    );
  }
  if (!isPositiveFinite(quote.amountUsd)) {
    throw new Error(
      `Quote amountUsd must be a positive finite number, got ${String(quote.amountUsd)}`,
    );
  }
  for (const field of ["mintAddress", "counterparty"] as const) {
    const v = quote[field];
    if (v !== undefined && (typeof v !== "string" || !v.trim())) {
      throw new Error(`Quote ${field} must be a non-empty string when present`);
    }
  }
}

/**
 * Market data the gate cannot judge on must stop the gate, not slide
 * through as NaN comparisons that all read as "pass".
 */
function validateMarket(market: MarketSnapshot): void {
  if (!isPositiveFinite(market.priceUsd)) {
    throw new Error(
      `Market price for "${market.tokenId}" is not a positive finite number (${String(market.priceUsd)}); refusing to judge a quote against it`,
    );
  }
  if (
    typeof market.volume24hUsd !== "number" ||
    !Number.isFinite(market.volume24hUsd) ||
    market.volume24hUsd < 0
  ) {
    throw new Error(
      `Market 24h volume for "${market.tokenId}" is not a finite number (${String(market.volume24hUsd)}); refusing to judge liquidity`,
    );
  }
  if (
    market.priceChange24hPct !== null &&
    (typeof market.priceChange24hPct !== "number" ||
      !Number.isFinite(market.priceChange24hPct))
  ) {
    throw new Error(
      `Market 24h price change for "${market.tokenId}" is malformed (${String(market.priceChange24hPct)})`,
    );
  }
}

export interface OnchainInput {
  snapshot?: OnchainSnapshot;
  /** Set when a mint was given but the on-chain layer could not be read */
  unavailableReason?: string;
}

/**
 * The policy gate. Pure function: quote + market snapshot (+ optional
 * on-chain snapshot) + policy in, verdict out. Every check contributes
 * one reason, including the ones that pass, so a verdict can be audited
 * line by line against the data that produced it. Missing data never
 * silently passes: unknown on-chain fields warn (or record "info" where
 * CoinGecko's "unknown" is its normal answer, e.g. honeypot on Solana),
 * and malformed inputs throw before any verdict exists.
 */
export function evaluatePolicy(
  quote: QuoteRequest,
  market: MarketSnapshot,
  policy: PolicyConfig,
  onchain: OnchainInput = {},
  now: Date = new Date(),
): Verdict {
  validateQuote(quote);
  validateMarket(market);
  const reasons: Reason[] = [];
  const bps = deviationBps(quote.quotedPriceUsd, market.priceUsd);
  const over = quote.quotedPriceUsd >= market.priceUsd;

  if (bps >= policy.deviationBlockBps) {
    reasons.push({
      check: "price-deviation",
      outcome: "block",
      observed: `${bps} bps ${over ? "over" : "under"} market`,
      threshold: `block at >= ${policy.deviationBlockBps} bps either way`,
      detail: over
        ? `Quoted ${usd(quote.quotedPriceUsd)} vs CoinGecko market ${usd(market.priceUsd)}. Paying this quote overpays by ${(bps / 100).toFixed(2)}%.`
        : `Quoted ${usd(quote.quotedPriceUsd)} vs CoinGecko market ${usd(market.priceUsd)}. A quote ${(bps / 100).toFixed(2)}% under market is not a gift: it is bait, a stale pool, or the wrong token.`,
    });
  } else if (bps >= policy.deviationWarnBps) {
    reasons.push({
      check: "price-deviation",
      outcome: "warn",
      observed: `${bps} bps ${over ? "over" : "under"} market`,
      threshold: `warn at >= ${policy.deviationWarnBps} bps either way`,
      detail: `Quoted ${usd(quote.quotedPriceUsd)} vs CoinGecko market ${usd(market.priceUsd)}. Inside the block band, outside the comfort band.`,
    });
  } else {
    reasons.push({
      check: "price-deviation",
      outcome: "pass",
      observed: `${bps} bps from market`,
      threshold: `warn at >= ${policy.deviationWarnBps} bps either way`,
      detail: `Quoted ${usd(quote.quotedPriceUsd)} tracks the CoinGecko market price of ${usd(market.priceUsd)}.`,
    });
  }

  if (market.mode === "live") {
    const fetchedMs = Date.parse(market.fetchedAt);
    const ageSeconds = Number.isFinite(fetchedMs)
      ? (now.getTime() - fetchedMs) / 1000
      : Number.POSITIVE_INFINITY;
    const stale = ageSeconds > policy.maxDataAgeSeconds || ageSeconds < -60;
    reasons.push({
      check: "data-freshness",
      outcome: stale ? "warn" : "pass",
      observed: Number.isFinite(ageSeconds)
        ? `market data fetched ${Math.max(0, Math.round(ageSeconds))}s ago`
        : "market data timestamp unreadable",
      threshold: `warn when live data is older than ${policy.maxDataAgeSeconds}s`,
      detail: stale
        ? "The price this verdict rests on is stale (or clock-skewed); re-fetch before signing."
        : "Verdict rests on freshly fetched market data.",
    });
  }

  if (market.volume24hUsd < policy.lowVolumeBlockUsd) {
    reasons.push({
      check: "liquidity",
      outcome: "block",
      observed: `${usd(market.volume24hUsd)} traded in 24h`,
      threshold: `block below ${usd(policy.lowVolumeBlockUsd)}`,
      detail: "Market is too thin: the quoted price cannot be trusted and exit would be costly.",
    });
  } else if (market.volume24hUsd < policy.minVolume24hUsd) {
    reasons.push({
      check: "liquidity",
      outcome: "warn",
      observed: `${usd(market.volume24hUsd)} traded in 24h`,
      threshold: `warn below ${usd(policy.minVolume24hUsd)}`,
      detail: "Volume is below the comfort floor; slippage risk on a payment of this size is real.",
    });
  } else {
    reasons.push({
      check: "liquidity",
      outcome: "pass",
      observed: `${usd(market.volume24hUsd)} traded in 24h`,
      threshold: `warn below ${usd(policy.minVolume24hUsd)}`,
      detail: "24h volume supports a payment of this size.",
    });
  }

  if (market.priceChange24hPct === null) {
    reasons.push({
      check: "volatility",
      outcome: "warn",
      observed: "no 24h price change reported",
      threshold: `warn at >= ${policy.volatilityWarnPct}%`,
      detail: "CoinGecko reports no 24h move for this token (new or illiquid listing); volatility is unverified, not zero.",
    });
  } else {
  const movePct = Math.abs(market.priceChange24hPct);
  if (movePct >= policy.volatilityBlockPct) {
    reasons.push({
      check: "volatility",
      outcome: "block",
      observed: `${market.priceChange24hPct.toFixed(2)}% in 24h`,
      threshold: `block at >= ${policy.volatilityBlockPct}%`,
      detail: "The token is in a violent move; any quote is stale by the time it settles.",
    });
  } else if (movePct >= policy.volatilityWarnPct) {
    reasons.push({
      check: "volatility",
      outcome: "warn",
      observed: `${market.priceChange24hPct.toFixed(2)}% in 24h`,
      threshold: `warn at >= ${policy.volatilityWarnPct}%`,
      detail: "Elevated 24h move; the market price used for this check may drift before settlement.",
    });
  } else {
    reasons.push({
      check: "volatility",
      outcome: "pass",
      observed: `${market.priceChange24hPct.toFixed(2)}% in 24h`,
      threshold: `warn at >= ${policy.volatilityWarnPct}%`,
      detail: "24h move is inside the normal band.",
    });
  }
  }

  if (quote.amountUsd > policy.maxSinglePaymentUsd) {
    reasons.push({
      check: "payment-size",
      outcome: "block",
      observed: usd(quote.amountUsd),
      threshold: `single-payment ceiling ${usd(policy.maxSinglePaymentUsd)}`,
      detail: "Amount exceeds the per-payment ceiling in the policy, regardless of price quality.",
    });
  } else {
    reasons.push({
      check: "payment-size",
      outcome: "pass",
      observed: usd(quote.amountUsd),
      threshold: `single-payment ceiling ${usd(policy.maxSinglePaymentUsd)}`,
      detail: "Amount is inside the per-payment ceiling.",
    });
  }

  if (policy.counterpartyAllowlist.length > 0) {
    // Base58 addresses are case-sensitive, so matching stays exact;
    // only surrounding whitespace (operator copy-paste) is forgiven.
    const named = quote.counterparty?.trim();
    const allowed =
      named !== undefined &&
      policy.counterpartyAllowlist.some((a) => a.trim() === named);
    reasons.push({
      check: "counterparty-allowlist",
      outcome: allowed ? "pass" : "block",
      observed: quote.counterparty ?? "(none named)",
      threshold: `${policy.counterpartyAllowlist.length} allowlisted counterparties`,
      detail: allowed
        ? "Counterparty is on the policy allowlist."
        : "Counterparty is not on the policy allowlist; the gate does not pay strangers.",
    });
  }

  const oc = onchain.snapshot;
  if (quote.mintAddress && !oc) {
    reasons.push({
      check: "onchain-data",
      outcome: "warn",
      observed: "unavailable",
      threshold: "on-chain layer required when a mint is named",
      detail: `Could not read CoinGecko onchain data for mint ${quote.mintAddress}${onchain.unavailableReason ? ` (${onchain.unavailableReason})` : ""}. Verdict is price-only; treat with suspicion.`,
    });
  }
  if (oc) {
    const trusted = policy.trustedMints.includes(oc.mintAddress);

    // The mint's own pools must price it near the named token's market
    // price. A lookalike mint with seeded pools fails here even if
    // every pool metric looks healthy.
    if (oc.priceUsd === null || !isPositiveFinite(oc.priceUsd)) {
      reasons.push({
        check: "mint-price-consistency",
        outcome: "warn",
        observed: "no on-chain spot price reported for this mint",
        threshold: `warn at >= ${policy.mintPriceDeviationWarnBps} bps from market price`,
        detail: "Cannot cross-check that this mint is the token the quote names; treat the mint as unverified.",
      });
    } else {
      const mintBps = deviationBps(oc.priceUsd, market.priceUsd);
      reasons.push({
        check: "mint-price-consistency",
        outcome:
          mintBps >= policy.mintPriceDeviationBlockBps
            ? "block"
            : mintBps >= policy.mintPriceDeviationWarnBps
              ? "warn"
              : "pass",
        observed: `mint pools price it ${mintBps} bps from the ${quote.tokenId} market price`,
        threshold: `warn at >= ${policy.mintPriceDeviationWarnBps} bps, block at >= ${policy.mintPriceDeviationBlockBps} bps`,
        detail:
          mintBps >= policy.mintPriceDeviationBlockBps
            ? "This mint trades far from the named token's market price: wrong mint or lookalike, whatever its pools claim."
            : mintBps >= policy.mintPriceDeviationWarnBps
              ? "Mint spot price drifts from the market price; verify the mint address before paying."
              : "Mint spot price agrees with the market price; the mint is the token the quote names.",
      });
    }

    if (oc.topPoolReserveUsd === null) {
      reasons.push({
        check: "pool-liquidity",
        outcome: "warn",
        observed: "no pool reserve reported",
        threshold: `warn below ${usd(policy.minPoolReserveUsd)}`,
        detail: "CoinGecko reports no DEX pool reserve for this mint; exit liquidity is unverified.",
      });
    } else {
      const reserve = oc.topPoolReserveUsd;
      const impactPct = reserve > 0 ? (quote.amountUsd / reserve) * 100 : Infinity;
      const reserveOutcome =
        reserve < policy.lowPoolReserveBlockUsd
          ? "block"
          : reserve < policy.minPoolReserveUsd
            ? "warn"
            : "pass";
      const impactOutcome =
        impactPct >= policy.poolImpactBlockPct
          ? "block"
          : impactPct >= policy.poolImpactWarnPct
            ? "warn"
            : "pass";
      const rank = { pass: 0, warn: 1, block: 2 } as const;
      const outcome =
        rank[impactOutcome] > rank[reserveOutcome]
          ? impactOutcome
          : reserveOutcome;
      reasons.push({
        check: "pool-liquidity",
        outcome,
        observed: `${usd(reserve)} in deepest pool${oc.topPoolDex ? ` (${oc.topPoolDex})` : ""}; payment is ${impactPct.toFixed(2)}% of it`,
        threshold: `warn below ${usd(policy.minPoolReserveUsd)} reserve or >= ${policy.poolImpactWarnPct}% impact, block below ${usd(policy.lowPoolReserveBlockUsd)} or >= ${policy.poolImpactBlockPct}% impact`,
        detail:
          outcome === "block"
            ? "Deepest pool is too shallow for a payment of this size; quoted price is whatever the pool says it is, and exit would move it against you."
            : outcome === "warn"
              ? "Exit liquidity is thin relative to this payment; size against the pool, not the headline market cap."
              : "Deepest pool can absorb this payment.",
      });
    }

    const poolAge = oc.oldestPoolAgeDays ?? oc.topPoolAgeDays;
    if (poolAge === null) {
      reasons.push({
        check: "pool-age",
        outcome: "warn",
        observed: "no pool creation date reported",
        threshold: `warn below ${policy.poolAgeWarnDays}d, block below ${policy.poolAgeBlockDays}d`,
        detail: "Pool track record is unverified; a mint with no dated pools gets no benefit of the doubt.",
      });
    } else {
      const age = poolAge;
      reasons.push({
        check: "pool-age",
        outcome:
          age < policy.poolAgeBlockDays
            ? "block"
            : age < policy.poolAgeWarnDays
              ? "warn"
              : "pass",
        observed: `oldest pool is ${age.toFixed(1)} days old`,
        threshold: `warn below ${policy.poolAgeWarnDays}d, block below ${policy.poolAgeBlockDays}d`,
        detail:
          age < policy.poolAgeBlockDays
            ? "Every pool for this mint was created within the last day: the classic rug setup. Do not be exit liquidity."
            : age < policy.poolAgeWarnDays
              ? "No pool for this mint has a track record yet; liquidity can be pulled as fast as it arrived."
              : "Pools for this mint have survived long enough to have a track record.",
      });
    }

    if (oc.top10HolderPct === null) {
      reasons.push({
        check: "holder-concentration",
        outcome: "warn",
        observed: "no holder distribution reported",
        threshold: `warn at >= ${policy.holderConcentrationWarnPct}%, block at >= ${policy.holderConcentrationBlockPct}%`,
        detail: "Holder concentration is unverified; concentrated supply is exactly what this check exists to catch.",
      });
    } else {
      const pct = oc.top10HolderPct;
      reasons.push({
        check: "holder-concentration",
        outcome:
          pct >= policy.holderConcentrationBlockPct
            ? "block"
            : pct >= policy.holderConcentrationWarnPct
              ? "warn"
              : "pass",
        observed: `top 10 holders own ${pct.toFixed(1)}% of supply`,
        threshold: `warn at >= ${policy.holderConcentrationWarnPct}%, block at >= ${policy.holderConcentrationBlockPct}%`,
        detail:
          pct >= policy.holderConcentrationBlockPct
            ? "Supply is controlled by a handful of wallets; price is whatever they decide."
            : pct >= policy.holderConcentrationWarnPct
              ? "Concentrated supply: a few wallets can move or dump this market."
              : "Holder distribution is not dominated by the top 10.",
      });
    }

    if (oc.isHoneypot === "yes") {
      reasons.push({
        check: "honeypot",
        outcome: "block",
        observed: "CoinGecko flags this token as a honeypot",
        threshold: "any honeypot flag blocks",
        detail: "Buys may succeed while sells are blocked. Never pay into a honeypot.",
      });
    } else if (oc.isHoneypot === "no") {
      reasons.push({
        check: "honeypot",
        outcome: "pass",
        observed: "CoinGecko reports no honeypot flag",
        threshold: "any honeypot flag blocks",
        detail: "Sell path is not flagged as blocked.",
      });
    } else {
      // CoinGecko returns "unknown" for ordinary Solana mints (USDC and
      // BONK included, verified live 2026-12-07): the check ran, the
      // data cannot settle it, and the verdict says so instead of
      // silently skipping or crying wolf on every payment.
      reasons.push({
        check: "honeypot",
        outcome: "info",
        observed: "CoinGecko honeypot status unknown for this mint",
        threshold: "any honeypot flag blocks",
        detail: "Honeypot detection does not cover this mint; pool, holder and authority checks carry the weight here.",
      });
    }

    for (const [check, flagValue, label, risk] of [
      ["mint-authority", oc.mintAuthority, "mint authority", "supply can be inflated after you are paid in it"],
      ["freeze-authority", oc.freezeAuthority, "freeze authority", "your token account can be frozen"],
    ] as const) {
      if (flagValue === "yes" && !trusted) {
        reasons.push({
          check,
          outcome: "warn",
          observed: `${label} retained by issuer`,
          threshold: "renounced, or trusted-issuer mint",
          detail: `Issuer retains ${label}: ${risk}.`,
        });
      } else if (flagValue === "yes" && trusted) {
        reasons.push({
          check,
          outcome: "pass",
          observed: `${label} retained (trusted issuer)`,
          threshold: "renounced, or trusted-issuer mint",
          detail: `Mint is on the trusted-issuer list; retained ${label} is expected and accepted by policy.`,
        });
      } else if (flagValue === "no") {
        reasons.push({
          check,
          outcome: "pass",
          observed: `${label} renounced`,
          threshold: "renounced, or trusted-issuer mint",
          detail: `No ${label}: that rug lever does not exist.`,
        });
      } else {
        reasons.push({
          check,
          outcome: "warn",
          observed: `${label} status unknown`,
          threshold: "renounced, or trusted-issuer mint",
          detail: `CoinGecko does not report ${label} for this mint; assume the lever may exist: ${risk}.`,
        });
      }
    }

    if (oc.gtScore === null) {
      reasons.push({
        check: "gt-score",
        outcome: "warn",
        observed: "no GeckoTerminal score reported",
        threshold: `warn below ${policy.gtScoreWarnBelow}`,
        detail: "Composite trust score is unavailable for this mint; unverified is not the same as trustworthy.",
      });
    } else {
      reasons.push({
        check: "gt-score",
        outcome: oc.gtScore < policy.gtScoreWarnBelow ? "warn" : "pass",
        observed: `GeckoTerminal score ${oc.gtScore.toFixed(1)}/100`,
        threshold: `warn below ${policy.gtScoreWarnBelow}`,
        detail:
          oc.gtScore < policy.gtScoreWarnBelow
            ? "CoinGecko's composite trust score (pool, transactions, creation, info, holders) is weak."
            : "Composite trust score is acceptable.",
      });
    }
  }

  const decision = reasons.some((r) => r.outcome === "block")
    ? "BLOCK"
    : reasons.some((r) => r.outcome === "warn")
      ? "FLAG"
      : "ALLOW";

  return {
    decision,
    tokenId: quote.tokenId,
    quotedPriceUsd: quote.quotedPriceUsd,
    marketPriceUsd: market.priceUsd,
    deviationBps: bps,
    amountUsd: quote.amountUsd,
    ...(quote.mintAddress ? { mintAddress: quote.mintAddress } : {}),
    ...(quote.counterparty ? { counterparty: quote.counterparty } : {}),
    reasons,
    dataSource: market.source,
    dataFetchedAt: market.fetchedAt,
    dataMode: market.mode,
    ...(oc
      ? {
          onchain: {
            symbol: oc.symbol,
            topPoolReserveUsd: oc.topPoolReserveUsd,
            topPoolAgeDays: oc.topPoolAgeDays,
            oldestPoolAgeDays: oc.oldestPoolAgeDays,
            top10HolderPct: oc.top10HolderPct,
            gtScore: oc.gtScore,
            mintAuthority: oc.mintAuthority,
            freezeAuthority: oc.freezeAuthority,
            isHoneypot: oc.isHoneypot,
            sources: oc.sources,
            fetchedAt: oc.fetchedAt,
          },
        }
      : {}),
  };
}
