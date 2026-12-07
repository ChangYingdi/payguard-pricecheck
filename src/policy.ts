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

export interface OnchainInput {
  snapshot?: OnchainSnapshot;
  /** Set when a mint was given but the on-chain layer could not be read */
  unavailableReason?: string;
}

/**
 * The policy gate. Pure function: quote + market snapshot (+ optional
 * on-chain snapshot) + policy in, verdict out. Every check contributes
 * one reason, including the ones that pass, so a verdict can be audited
 * line by line against the data that produced it. Missing on-chain data
 * for a mint-bearing quote never silently passes: it warns.
 */
export function evaluatePolicy(
  quote: QuoteRequest,
  market: MarketSnapshot,
  policy: PolicyConfig,
  onchain: OnchainInput = {},
): Verdict {
  const reasons: Reason[] = [];
  const bps = deviationBps(quote.quotedPriceUsd, market.priceUsd);

  if (bps >= policy.deviationBlockBps) {
    reasons.push({
      check: "price-deviation",
      outcome: "block",
      observed: `${bps} bps from market`,
      threshold: `block at >= ${policy.deviationBlockBps} bps`,
      detail: `Quoted ${usd(quote.quotedPriceUsd)} vs CoinGecko market ${usd(market.priceUsd)}. Paying this quote overpays by ${(bps / 100).toFixed(2)}%.`,
    });
  } else if (bps >= policy.deviationWarnBps) {
    reasons.push({
      check: "price-deviation",
      outcome: "warn",
      observed: `${bps} bps from market`,
      threshold: `warn at >= ${policy.deviationWarnBps} bps`,
      detail: `Quoted ${usd(quote.quotedPriceUsd)} vs CoinGecko market ${usd(market.priceUsd)}. Inside the block band, outside the comfort band.`,
    });
  } else {
    reasons.push({
      check: "price-deviation",
      outcome: "pass",
      observed: `${bps} bps from market`,
      threshold: `warn at >= ${policy.deviationWarnBps} bps`,
      detail: `Quoted ${usd(quote.quotedPriceUsd)} tracks the CoinGecko market price of ${usd(market.priceUsd)}.`,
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
    const allowed =
      quote.counterparty !== undefined &&
      policy.counterpartyAllowlist.includes(quote.counterparty);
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

    if (oc.topPoolReserveUsd === null) {
      reasons.push({
        check: "pool-liquidity",
        outcome: "warn",
        observed: "no pool reserve reported",
        threshold: `warn below ${usd(policy.minPoolReserveUsd)}`,
        detail: "CoinGecko reports no DEX pool reserve for this mint; exit liquidity is unverified.",
      });
    } else if (oc.topPoolReserveUsd < policy.lowPoolReserveBlockUsd) {
      reasons.push({
        check: "pool-liquidity",
        outcome: "block",
        observed: `${usd(oc.topPoolReserveUsd)} in deepest pool${oc.topPoolDex ? ` (${oc.topPoolDex})` : ""}`,
        threshold: `block below ${usd(policy.lowPoolReserveBlockUsd)}`,
        detail: "Deepest pool is too shallow to exit a payment of this size; quoted price is whatever the pool says it is.",
      });
    } else if (oc.topPoolReserveUsd < policy.minPoolReserveUsd) {
      reasons.push({
        check: "pool-liquidity",
        outcome: "warn",
        observed: `${usd(oc.topPoolReserveUsd)} in deepest pool${oc.topPoolDex ? ` (${oc.topPoolDex})` : ""}`,
        threshold: `warn below ${usd(policy.minPoolReserveUsd)}`,
        detail: "Exit liquidity is fragmented or thin; size the payment against the pool, not the headline market cap.",
      });
    } else {
      reasons.push({
        check: "pool-liquidity",
        outcome: "pass",
        observed: `${usd(oc.topPoolReserveUsd)} in deepest pool${oc.topPoolDex ? ` (${oc.topPoolDex})` : ""}`,
        threshold: `warn below ${usd(policy.minPoolReserveUsd)}`,
        detail: "Deepest pool can absorb this payment.",
      });
    }

    const poolAge = oc.oldestPoolAgeDays ?? oc.topPoolAgeDays;
    if (poolAge !== null) {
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

    if (oc.top10HolderPct !== null) {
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
      }
    }

    if (oc.gtScore !== null) {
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
