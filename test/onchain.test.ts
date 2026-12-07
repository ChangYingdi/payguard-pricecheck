import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultPolicy, MINTS } from "../src/config.ts";
import { parseOnchainSnapshot } from "../src/coingecko.ts";
import { evaluatePolicy } from "../src/policy.ts";
import type {
  MarketSnapshot,
  OnchainSnapshot,
  QuoteRequest,
} from "../src/types.ts";

const market: MarketSnapshot = {
  tokenId: "bonk",
  priceUsd: 0.00000196,
  volume24hUsd: 25_000_000,
  priceChange24hPct: 3.1,
  marketCapUsd: 172_000_000,
  fetchedAt: "2026-12-07T07:33:05.000Z",
  source: "test fixture",
  mode: "offline-fixture",
};

const healthyOnchain: OnchainSnapshot = {
  mintAddress: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
  symbol: "Bonk",
  priceUsd: 0.00000196,
  totalReserveUsd: 1_309_385,
  topPoolReserveUsd: 900_000,
  topPoolAddress: "pool",
  topPoolDex: "orca",
  topPoolAgeDays: 220,
  oldestPoolAgeDays: 900,
  top10HolderPct: 40.8,
  gtScore: 59.3,
  mintAuthority: "no",
  freezeAuthority: "no",
  isHoneypot: "unknown",
  fetchedAt: "2026-12-07T07:33:05.000Z",
  sources: ["test fixture"],
  mode: "offline-fixture",
};

const quote: QuoteRequest = {
  tokenId: "bonk",
  quotedPriceUsd: 0.00000196,
  amountUsd: 250,
  mintAddress: healthyOnchain.mintAddress,
};

function reason(v: ReturnType<typeof evaluatePolicy>, check: string) {
  return v.reasons.find((r) => r.check === check);
}

test("healthy on-chain layer allows a fair quote", () => {
  const v = evaluatePolicy(quote, market, defaultPolicy, {
    snapshot: healthyOnchain,
  });
  assert.equal(v.decision, "ALLOW");
  assert.equal(v.onchain?.gtScore, 59.3);
});

test("thin deepest pool flags, dust pool blocks", () => {
  const thin = { ...healthyOnchain, topPoolReserveUsd: 190_000 };
  const v1 = evaluatePolicy(quote, market, defaultPolicy, { snapshot: thin });
  assert.equal(v1.decision, "FLAG");
  assert.equal(reason(v1, "pool-liquidity")?.outcome, "warn");
  const dust = { ...healthyOnchain, topPoolReserveUsd: 4_000 };
  const v2 = evaluatePolicy(quote, market, defaultPolicy, { snapshot: dust });
  assert.equal(v2.decision, "BLOCK");
  assert.equal(reason(v2, "pool-liquidity")?.outcome, "block");
});

test("brand-new pools block, young pools flag", () => {
  const fresh = { ...healthyOnchain, oldestPoolAgeDays: 0.2, topPoolAgeDays: 0.2 };
  const v1 = evaluatePolicy(quote, market, defaultPolicy, { snapshot: fresh });
  assert.equal(reason(v1, "pool-age")?.outcome, "block");
  const young = { ...healthyOnchain, oldestPoolAgeDays: 5, topPoolAgeDays: 5 };
  const v2 = evaluatePolicy(quote, market, defaultPolicy, { snapshot: young });
  assert.equal(reason(v2, "pool-age")?.outcome, "warn");
});

test("new deepest pool does not flag an ancient token", () => {
  // Deepest pool opened 2 days ago (fresh CLMM), oldest pool is years old.
  const rotated = { ...healthyOnchain, topPoolAgeDays: 2, oldestPoolAgeDays: 900 };
  const v = evaluatePolicy(quote, market, defaultPolicy, { snapshot: rotated });
  assert.equal(reason(v, "pool-age")?.outcome, "pass");
});

test("holder concentration flags at 50% and blocks at 75%", () => {
  const mid = { ...healthyOnchain, top10HolderPct: 58 };
  assert.equal(
    reason(evaluatePolicy(quote, market, defaultPolicy, { snapshot: mid }), "holder-concentration")?.outcome,
    "warn",
  );
  const whale = { ...healthyOnchain, top10HolderPct: 91 };
  const v = evaluatePolicy(quote, market, defaultPolicy, { snapshot: whale });
  assert.equal(v.decision, "BLOCK");
});

test("honeypot flag blocks outright", () => {
  const hp = { ...healthyOnchain, isHoneypot: "yes" as const };
  const v = evaluatePolicy(quote, market, defaultPolicy, { snapshot: hp });
  assert.equal(v.decision, "BLOCK");
  assert.equal(reason(v, "honeypot")?.outcome, "block");
});

test("retained mint/freeze authority warns for untrusted mints", () => {
  const risky = {
    ...healthyOnchain,
    mintAuthority: "yes" as const,
    freezeAuthority: "yes" as const,
  };
  const v = evaluatePolicy(quote, market, defaultPolicy, { snapshot: risky });
  assert.equal(v.decision, "FLAG");
  assert.equal(reason(v, "mint-authority")?.outcome, "warn");
  assert.equal(reason(v, "freeze-authority")?.outcome, "warn");
});

test("trusted-issuer mints pass authority checks", () => {
  const usdc: OnchainSnapshot = {
    ...healthyOnchain,
    mintAddress: MINTS.usdc,
    symbol: "USDC",
    mintAuthority: "yes",
    freezeAuthority: "yes",
  };
  const v = evaluatePolicy(
    { ...quote, tokenId: "usd-coin", mintAddress: MINTS.usdc },
    { ...market, tokenId: "usd-coin" },
    defaultPolicy,
    { snapshot: usdc },
  );
  assert.equal(reason(v, "mint-authority")?.outcome, "pass");
  assert.equal(reason(v, "freeze-authority")?.outcome, "pass");
});

test("missing on-chain data for a named mint warns, never silently passes", () => {
  const v = evaluatePolicy(quote, market, defaultPolicy, {
    unavailableReason: "HTTP 429",
  });
  assert.equal(v.decision, "FLAG");
  assert.equal(reason(v, "onchain-data")?.outcome, "warn");
});

test("counterparty allowlist blocks strangers and unnamed counterparties", () => {
  const policy = { ...defaultPolicy, counterpartyAllowlist: ["GoodWallet111"] };
  const stranger = evaluatePolicy(
    { ...quote, counterparty: "StrangerWallet" },
    market,
    policy,
    { snapshot: healthyOnchain },
  );
  assert.equal(stranger.decision, "BLOCK");
  const unnamed = evaluatePolicy(quote, market, policy, {
    snapshot: healthyOnchain,
  });
  assert.equal(unnamed.decision, "BLOCK");
  const friend = evaluatePolicy(
    { ...quote, counterparty: "GoodWallet111" },
    market,
    policy,
    { snapshot: healthyOnchain },
  );
  assert.equal(friend.decision, "ALLOW");
});

test("weak gt score warns", () => {
  const weak = { ...healthyOnchain, gtScore: 31 };
  const v = evaluatePolicy(quote, market, defaultPolicy, { snapshot: weak });
  assert.equal(reason(v, "gt-score")?.outcome, "warn");
});

test("parser assembles snapshot from recorded response shapes", () => {
  const snap = parseOnchainSnapshot(
    "Mint111",
    { data: { attributes: { symbol: "TKN", price_usd: "1.5", total_reserve_in_usd: "123456.7" } } },
    {
      data: [
        { attributes: { address: "p1", name: "TKN/SOL", pool_created_at: "2026-12-06T00:00:00Z", reserve_in_usd: "5000" }, relationships: { dex: { data: { id: "raydium" } } } },
        { attributes: { address: "p2", name: "TKN/USDC", pool_created_at: "2024-01-01T00:00:00Z", reserve_in_usd: "900000" }, relationships: { dex: { data: { id: "orca" } } } },
      ],
    },
    { data: { attributes: { holders: [{ percentage: "10.5" }, { percentage: "9.5" }] } } },
    { data: { attributes: { gt_score: 72.5, mint_authority: "no", freeze_authority: "yes", is_honeypot: "unknown" } } },
    ["src"],
    "2026-12-07T00:00:00.000Z",
  );
  assert.equal(snap.topPoolAddress, "p2");
  assert.equal(snap.topPoolReserveUsd, 900000);
  assert.equal(snap.top10HolderPct, 20);
  assert.equal(snap.freezeAuthority, "yes");
  assert.ok((snap.oldestPoolAgeDays ?? 0) > 700);
  assert.ok((snap.topPoolAgeDays ?? 0) > 700);
});
