import type { AppConfig } from "./config.ts";
import { fetchMarketSnapshot, fetchOnchainSnapshot } from "./coingecko.ts";
import { evaluatePolicy, validateQuote } from "./policy.ts";
import type {
  MarketSnapshot,
  OnchainSnapshot,
  PolicyConfig,
  QuoteRequest,
  Verdict,
} from "./types.ts";

export interface CheckOptions {
  cfg: AppConfig;
  policy: PolicyConfig;
  /**
   * Pre-fetched snapshots. When provided, no network call is made for
   * that layer; this is how the offline fixture path, the unit tests and
   * deterministic replay drive the same code path the live gate uses.
   */
  snapshot?: MarketSnapshot;
  onchainSnapshot?: OnchainSnapshot;
}

/** One proposed payment in, one auditable verdict out. */
export async function checkQuote(
  quote: QuoteRequest,
  opts: CheckOptions,
): Promise<Verdict> {
  validateQuote(quote);
  const snapshot =
    opts.snapshot ?? (await fetchMarketSnapshot(opts.cfg, quote.tokenId));
  if (snapshot.tokenId !== quote.tokenId) {
    throw new Error(
      `Snapshot token "${snapshot.tokenId}" does not match quote token "${quote.tokenId}"`,
    );
  }

  let onchain = opts.onchainSnapshot;
  let unavailableReason: string | undefined;
  if (quote.mintAddress && !onchain) {
    try {
      onchain = await fetchOnchainSnapshot(opts.cfg, quote.mintAddress);
    } catch (err) {
      // Fail loud, not silent: the verdict carries a warn reason instead
      // of pretending the on-chain layer passed.
      unavailableReason = err instanceof Error ? err.message : String(err);
    }
  }
  if (onchain && quote.mintAddress && onchain.mintAddress !== quote.mintAddress) {
    throw new Error(
      `On-chain snapshot mint "${onchain.mintAddress}" does not match quote mint "${quote.mintAddress}"`,
    );
  }
  return evaluatePolicy(quote, snapshot, opts.policy, {
    snapshot: onchain,
    unavailableReason,
  });
}
