import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { defaultPolicy, MINTS, type AppConfig } from "../src/config.ts";
import {
  fetchMarketSnapshot,
  fetchOnchainSnapshot,
  parseOnchainSnapshot,
} from "../src/coingecko.ts";
import { evaluatePolicy, validateQuote } from "../src/policy.ts";
import { checkQuote } from "../src/pricecheck.ts";
import type {
  MarketSnapshot,
  OnchainSnapshot,
  QuoteRequest,
} from "../src/types.ts";

/**
 * Adversarial recheck tests (2026-12-07): every case here was a live
 * fail-open or silent skip before the fix. The gate must refuse, warn,
 * or block — never ALLOW on data it cannot judge.
 */

const market: MarketSnapshot = {
  tokenId: "solana",
  priceUsd: 100,
  volume24hUsd: 5_000_000_000,
  priceChange24hPct: 1,
  marketCapUsd: 100_000_000_000,
  fetchedAt: new Date().toISOString(),
  source: "test fixture",
  mode: "live",
};

const quote: QuoteRequest = {
  tokenId: "solana",
  quotedPriceUsd: 100,
  amountUsd: 250,
};

const healthyOnchain: OnchainSnapshot = {
  mintAddress: MINTS.wrappedSol,
  symbol: "SOL",
  priceUsd: 100,
  totalReserveUsd: 50_000_000,
  topPoolReserveUsd: 20_000_000,
  topPoolAddress: "pool",
  topPoolDex: "orca",
  topPoolAgeDays: 900,
  oldestPoolAgeDays: 1400,
  top10HolderPct: 39.4,
  gtScore: 79.2,
  mintAuthority: "no",
  freezeAuthority: "no",
  isHoneypot: "unknown",
  fetchedAt: market.fetchedAt,
  sources: ["test fixture"],
  mode: "live",
};

function reason(v: ReturnType<typeof evaluatePolicy>, check: string) {
  return v.reasons.find((r) => r.check === check);
}

test("malformed quotes throw instead of ALLOWing on NaN comparisons", () => {
  for (const bad of [
    { ...quote, quotedPriceUsd: NaN },
    { ...quote, quotedPriceUsd: 0 },
    { ...quote, quotedPriceUsd: -50 },
    { ...quote, quotedPriceUsd: Infinity },
    { ...quote, amountUsd: NaN },
    { ...quote, amountUsd: -100_000 },
    { ...quote, amountUsd: 0 },
    { ...quote, tokenId: "" },
    { ...quote, quotedPriceUsd: "100" as unknown as number },
  ]) {
    assert.throws(() => validateQuote(bad), /must be/);
    assert.throws(() => evaluatePolicy(bad, market, defaultPolicy));
  }
});

test("malformed market data throws instead of passing or crashing", () => {
  for (const bad of [
    { ...market, priceUsd: NaN },
    { ...market, priceUsd: 0 },
    { ...market, priceUsd: null as unknown as number },
    { ...market, volume24hUsd: NaN },
    { ...market, volume24hUsd: null as unknown as number },
    { ...market, priceChange24hPct: NaN },
  ]) {
    assert.throws(
      () => evaluatePolicy(quote, bad, defaultPolicy),
      /refusing|malformed/,
    );
  }
});

test("unknown 24h move warns instead of reading as zero volatility", () => {
  const v = evaluatePolicy(
    quote,
    { ...market, priceChange24hPct: null },
    defaultPolicy,
  );
  assert.equal(reason(v, "volatility")?.outcome, "warn");
  assert.equal(v.decision, "FLAG");
});

test("quote far under market blocks with bait wording, not overpay wording", () => {
  const v = evaluatePolicy({ ...quote, quotedPriceUsd: 50 }, market, defaultPolicy);
  assert.equal(v.decision, "BLOCK");
  assert.match(reason(v, "price-deviation")?.detail ?? "", /bait/);
  assert.doesNotMatch(reason(v, "price-deviation")?.detail ?? "", /overpays/);
});

test("stale live data warns; fresh live data passes; fixtures exempt", () => {
  const stale = evaluatePolicy(
    quote,
    { ...market, fetchedAt: new Date(Date.now() - 3_600_000).toISOString() },
    defaultPolicy,
  );
  assert.equal(reason(stale, "data-freshness")?.outcome, "warn");
  assert.equal(stale.decision, "FLAG");
  const fresh = evaluatePolicy(quote, market, defaultPolicy);
  assert.equal(reason(fresh, "data-freshness")?.outcome, "pass");
  const fixture = evaluatePolicy(
    quote,
    { ...market, mode: "offline-fixture", fetchedAt: "2026-12-06T00:00:00.000Z" },
    defaultPolicy,
  );
  assert.equal(reason(fixture, "data-freshness"), undefined);
  assert.equal(fixture.decision, "ALLOW");
});

test("on-chain layer with every field unknown warns, never silently ALLOWs", () => {
  const blank: OnchainSnapshot = {
    ...healthyOnchain,
    priceUsd: null,
    topPoolReserveUsd: null,
    topPoolAgeDays: null,
    oldestPoolAgeDays: null,
    top10HolderPct: null,
    gtScore: null,
    mintAuthority: "unknown",
    freezeAuthority: "unknown",
    isHoneypot: "unknown",
  };
  const v = evaluatePolicy(
    { ...quote, mintAddress: blank.mintAddress },
    market,
    defaultPolicy,
    { snapshot: blank },
  );
  assert.equal(v.decision, "FLAG");
  for (const check of [
    "mint-price-consistency",
    "pool-liquidity",
    "pool-age",
    "holder-concentration",
    "mint-authority",
    "freeze-authority",
    "gt-score",
  ]) {
    assert.equal(reason(v, check)?.outcome, "warn", check);
  }
  // Honeypot "unknown" is CoinGecko's normal Solana answer: recorded
  // as info, not cried wolf, not silently skipped.
  assert.equal(reason(v, "honeypot")?.outcome, "info");
});

test("healthy mint still ALLOWs with honeypot unknown recorded as info", () => {
  const v = evaluatePolicy(
    { ...quote, mintAddress: healthyOnchain.mintAddress },
    market,
    defaultPolicy,
    { snapshot: healthyOnchain },
  );
  assert.equal(v.decision, "ALLOW");
  assert.equal(reason(v, "honeypot")?.outcome, "info");
  assert.equal(reason(v, "mint-price-consistency")?.outcome, "pass");
});

test("lookalike mint priced far from market blocks on consistency", () => {
  const fake = { ...healthyOnchain, priceUsd: 0.5 }; // pools say $0.50, market $100
  const v = evaluatePolicy(
    { ...quote, mintAddress: fake.mintAddress },
    market,
    defaultPolicy,
    { snapshot: fake },
  );
  assert.equal(v.decision, "BLOCK");
  assert.equal(reason(v, "mint-price-consistency")?.outcome, "block");
});

test("payment large against the deepest pool blocks on impact", () => {
  const shallow = { ...healthyOnchain, topPoolReserveUsd: 30_000 };
  const big = evaluatePolicy(
    { ...quote, amountUsd: 9_999, mintAddress: shallow.mintAddress },
    market,
    defaultPolicy,
    { snapshot: shallow },
  );
  assert.equal(reason(big, "pool-liquidity")?.outcome, "block");
  const small = evaluatePolicy(
    { ...quote, amountUsd: 250, mintAddress: shallow.mintAddress },
    market,
    defaultPolicy,
    { snapshot: shallow },
  );
  assert.equal(reason(small, "pool-liquidity")?.outcome, "warn");
});

test("allowlist forgives whitespace, never case", () => {
  const policy = { ...defaultPolicy, counterpartyAllowlist: ["GoodWallet111"] };
  const padded = evaluatePolicy(
    { ...quote, counterparty: "  GoodWallet111 " },
    market,
    policy,
  );
  assert.equal(reason(padded, "counterparty-allowlist")?.outcome, "pass");
  const wrongCase = evaluatePolicy(
    { ...quote, counterparty: "goodwallet111" },
    market,
    policy,
  );
  assert.equal(reason(wrongCase, "counterparty-allowlist")?.outcome, "block");
});

test("parser accepts flat archived-sample shape and cleans garbage", () => {
  const snap = parseOnchainSnapshot(
    "Mint111",
    { data: { symbol: "USDC", price_usd: "1.0", total_reserve_in_usd: "5000" } },
    {
      data: [
        { address: "p1", reserve_in_usd: "-500", pool_created_at: "2020-01-01T00:00:00Z", dex: "orca" },
        { address: "p2", reserve_in_usd: "900000", pool_created_at: "2024-01-01T00:00:00Z", dex: "raydium" },
      ],
    },
    { data: { holders: [{ percentage: "80" }, { percentage: "80" }] } },
    { data: { gt_score: 140, mint_authority: "yes", freeze_authority: "yes", is_honeypot: "unknown" } },
    ["src"],
    "2026-12-07T00:00:00.000Z",
  );
  assert.equal(snap.symbol, "USDC");
  assert.equal(snap.topPoolAddress, "p2"); // negative-reserve pool ignored
  assert.equal(snap.top10HolderPct, 100); // capped, not 160
  assert.equal(snap.gtScore, 100); // clamped
  const empty = parseOnchainSnapshot("Mint111", null, null, null, null, [], "2026-12-07T00:00:00.000Z");
  assert.equal(empty.topPoolReserveUsd, null);
  assert.equal(empty.isHoneypot, "unknown");
});

test("archived evidence samples replay through the live parser", async () => {
  const load = async (name: string) =>
    JSON.parse(
      await readFile(new URL(`../evidence/samples/${name}`, import.meta.url), "utf8"),
    );
  const snap = parseOnchainSnapshot(
    MINTS.usdc,
    await load("onchain-token-usdc.json"),
    await load("onchain-pools-usdc.json"),
    await load("onchain-top-holders-usdc.json"),
    await load("onchain-info-usdc.json"),
    ["evidence/samples"],
    "2026-12-07T07:45:35.423Z",
  );
  assert.equal(snap.symbol, "USDC");
  assert.equal(snap.mintAuthority, "yes");
  assert.ok((snap.gtScore ?? 0) > 79 && (snap.gtScore ?? 0) < 80);
  assert.ok((snap.top10HolderPct ?? 0) > 39 && (snap.top10HolderPct ?? 0) < 40);
});

const cfg: AppConfig = {
  apiKey: null,
  baseUrl: "https://example.invalid/api/v3",
  keyHeader: {},
};

function stubFetch(handler: (url: string) => Promise<unknown>) {
  const original = globalThis.fetch;
  globalThis.fetch = handler as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

const jsonRes = (body: unknown, status = 200) => ({
  ok: status < 300,
  status,
  json: async () => body,
});

test("fetch layer refuses null price, non-array body, and retries a 429 once", async () => {
  let restore = stubFetch(async () =>
    jsonRes([{ id: "solana", current_price: null, total_volume: null, price_change_percentage_24h: null, market_cap: null }]),
  );
  await assert.rejects(fetchMarketSnapshot(cfg, "solana"), /no usable price/);
  restore();

  restore = stubFetch(async () => jsonRes({ status: { error_code: 429 } }));
  await assert.rejects(fetchMarketSnapshot(cfg, "solana"), /not a list/);
  restore();

  let calls = 0;
  restore = stubFetch(async () => {
    calls++;
    return calls === 1
      ? jsonRes({}, 429)
      : jsonRes([{ id: "solana", current_price: 100, total_volume: 5e9, price_change_percentage_24h: null, market_cap: null }]);
  });
  const snap = await fetchMarketSnapshot(cfg, "solana");
  assert.equal(calls, 2);
  assert.equal(snap.priceUsd, 100);
  assert.equal(snap.priceChange24hPct, null); // unknown, not zero
  restore();
});

test("one dead onchain endpoint degrades to warned fields, not blindness", async () => {
  const restore = stubFetch(async (url: string) =>
    url.endsWith("/info")
      ? jsonRes({}, 500)
      : jsonRes({ data: { attributes: { symbol: "SOL", price_usd: "100" } } }),
  );
  const snap = await fetchOnchainSnapshot(cfg, MINTS.wrappedSol);
  restore();
  assert.equal(snap.symbol, "SOL");
  assert.equal(snap.gtScore, null);
  assert.equal(snap.sources.length, 3);
  const v = evaluatePolicy(
    { ...quote, mintAddress: MINTS.wrappedSol },
    market,
    defaultPolicy,
    { snapshot: snap },
  );
  assert.equal(v.decision, "FLAG"); // missing info fields warn
});

test("all onchain endpoints dead still throws (gate fails loud)", async () => {
  const restore = stubFetch(async () => jsonRes({}, 503));
  await assert.rejects(fetchOnchainSnapshot(cfg, MINTS.wrappedSol), /HTTP 503/);
  restore();
});

test("checkQuote validates before fetching anything", async () => {
  await assert.rejects(
    checkQuote(
      { tokenId: "solana", quotedPriceUsd: NaN, amountUsd: 250 },
      { cfg, policy: defaultPolicy, snapshot: market },
    ),
    /quotedPriceUsd/,
  );
});
