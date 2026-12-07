import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultPolicy } from "../src/config.ts";
import { evaluatePolicy } from "../src/policy.ts";
import type { MarketSnapshot, QuoteRequest } from "../src/types.ts";

const calmMarket: MarketSnapshot = {
  tokenId: "solana",
  priceUsd: 184.32,
  volume24hUsd: 2_940_000_000,
  priceChange24hPct: -3.8,
  marketCapUsd: 100_400_000_000,
  fetchedAt: "2026-12-06T00:00:00.000Z",
  source: "test fixture",
  mode: "offline-fixture",
};

function quote(partial: Partial<QuoteRequest>): QuoteRequest {
  return { tokenId: "solana", quotedPriceUsd: 184.9, amountUsd: 250, ...partial };
}

test("fair quote in a calm, deep market is allowed", () => {
  const v = evaluatePolicy(quote({}), calmMarket, defaultPolicy);
  assert.equal(v.decision, "ALLOW");
  assert.ok(v.reasons.every((r) => r.outcome === "pass"));
});

test("quote 1.5% over market is flagged on deviation alone", () => {
  const v = evaluatePolicy(
    quote({ quotedPriceUsd: 187.1 }),
    calmMarket,
    defaultPolicy,
  );
  assert.equal(v.decision, "FLAG");
  assert.equal(
    v.reasons.find((r) => r.check === "price-deviation")?.outcome,
    "warn",
  );
});

test("quote 11% over market is blocked on deviation", () => {
  const v = evaluatePolicy(
    quote({ quotedPriceUsd: 205.0 }),
    calmMarket,
    defaultPolicy,
  );
  assert.equal(v.decision, "BLOCK");
  assert.equal(
    v.reasons.find((r) => r.check === "price-deviation")?.outcome,
    "block",
  );
});

test("thin market blocks even a fairly priced payment", () => {
  const thin: MarketSnapshot = { ...calmMarket, volume24hUsd: 42_000 };
  const v = evaluatePolicy(quote({}), thin, defaultPolicy);
  assert.equal(v.decision, "BLOCK");
  assert.equal(
    v.reasons.find((r) => r.check === "liquidity")?.outcome,
    "block",
  );
});

test("moderately thin market flags on liquidity", () => {
  const thin: MarketSnapshot = { ...calmMarket, volume24hUsd: 640_000 };
  const v = evaluatePolicy(quote({}), thin, defaultPolicy);
  assert.equal(v.decision, "FLAG");
});

test("violent 24h move flags, extreme move blocks", () => {
  const wild: MarketSnapshot = { ...calmMarket, priceChange24hPct: 21.5 };
  assert.equal(evaluatePolicy(quote({}), wild, defaultPolicy).decision, "FLAG");
  const extreme: MarketSnapshot = { ...calmMarket, priceChange24hPct: -44.0 };
  assert.equal(
    evaluatePolicy(quote({}), extreme, defaultPolicy).decision,
    "BLOCK",
  );
});

test("payment above the single-payment ceiling is blocked", () => {
  const v = evaluatePolicy(quote({ amountUsd: 50_000 }), calmMarket, defaultPolicy);
  assert.equal(v.decision, "BLOCK");
  assert.equal(
    v.reasons.find((r) => r.check === "payment-size")?.outcome,
    "block",
  );
});

test("verdict carries the data provenance of its snapshot", () => {
  const v = evaluatePolicy(quote({}), calmMarket, defaultPolicy);
  assert.equal(v.dataSource, "test fixture");
  assert.equal(v.dataMode, "offline-fixture");
  assert.equal(v.marketPriceUsd, 184.32);
});
