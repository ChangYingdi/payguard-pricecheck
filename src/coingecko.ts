import type { AppConfig } from "./config.ts";
import type {
  AuthorityFlag,
  MarketSnapshot,
  OnchainSnapshot,
} from "./types.ts";

async function getJson(cfg: AppConfig, path: string): Promise<unknown> {
  const url = `${cfg.baseUrl}${path}`;
  const res = await fetch(url, {
    headers: { accept: "application/json", ...cfg.keyHeader },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    throw new Error(`CoinGecko request failed: HTTP ${res.status} (${url})`);
  }
  return res.json();
}

interface MarketsRow {
  id: string;
  current_price: number;
  total_volume: number;
  price_change_percentage_24h: number | null;
  market_cap: number | null;
}

/**
 * Spot market snapshot for one token from CoinGecko's /coins/markets
 * endpoint: current price, 24h volume and 24h price change.
 */
export async function fetchMarketSnapshot(
  cfg: AppConfig,
  tokenId: string,
): Promise<MarketSnapshot> {
  const path = `/coins/markets?vs_currency=usd&ids=${encodeURIComponent(tokenId)}`;
  const rows = (await getJson(cfg, path)) as MarketsRow[];
  const row = rows.find((r) => r.id === tokenId);
  if (!row) {
    throw new Error(`CoinGecko returned no market row for id "${tokenId}"`);
  }
  return {
    tokenId,
    priceUsd: row.current_price,
    volume24hUsd: row.total_volume,
    priceChange24hPct: row.price_change_percentage_24h ?? 0,
    marketCapUsd: row.market_cap,
    fetchedAt: new Date().toISOString(),
    source: `${cfg.baseUrl}${path}`,
    mode: "live",
  };
}

function num(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function flag(v: unknown): AuthorityFlag {
  return v === "yes" || v === "no" ? v : "unknown";
}

interface PoolRow {
  attributes: {
    address: string;
    name: string;
    pool_created_at: string | null;
    reserve_in_usd: string | null;
  };
  relationships?: { dex?: { data?: { id?: string } } };
}

/**
 * Assemble the on-chain risk snapshot for a Solana mint from four
 * CoinGecko onchain endpoints, fetched in parallel:
 *   /onchain/networks/solana/tokens/{mint}            price, total reserve
 *   /onchain/networks/solana/tokens/{mint}/pools      deepest pool + age
 *   /onchain/networks/solana/tokens/{mint}/top_holders concentration
 *   /onchain/networks/solana/tokens/{mint}/info       authority/honeypot/score
 * The parse step is exported separately so unit tests can drive it with
 * recorded response shapes.
 */
export function parseOnchainSnapshot(
  mintAddress: string,
  token: any,
  pools: any,
  holders: any,
  info: any,
  sources: string[],
  fetchedAt: string,
): OnchainSnapshot {
  const t = token?.data?.attributes ?? {};
  const i = info?.data?.attributes ?? {};
  const poolRows: PoolRow[] = Array.isArray(pools?.data) ? pools.data : [];
  const deepest = poolRows
    .map((p) => ({ p, reserve: num(p.attributes.reserve_in_usd) ?? -1 }))
    .sort((a, b) => b.reserve - a.reserve)[0];
  const createdAt = deepest?.p.attributes.pool_created_at
    ? Date.parse(deepest.p.attributes.pool_created_at)
    : NaN;
  const oldestCreatedAt = poolRows
    .map((p) => Date.parse(p.attributes.pool_created_at ?? ""))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b)[0];
  const holderRows: Array<{ percentage: string }> =
    holders?.data?.attributes?.holders ?? [];
  const top10 = holderRows.length
    ? holderRows.reduce((s, h) => s + (num(h.percentage) ?? 0), 0)
    : null;
  return {
    mintAddress,
    symbol: t.symbol ?? i.symbol ?? null,
    priceUsd: num(t.price_usd),
    totalReserveUsd: num(t.total_reserve_in_usd),
    topPoolReserveUsd: deepest ? num(deepest.p.attributes.reserve_in_usd) : null,
    topPoolAddress: deepest?.p.attributes.address ?? null,
    topPoolDex: deepest?.p.relationships?.dex?.data?.id ?? null,
    topPoolAgeDays: Number.isFinite(createdAt)
      ? Math.max(0, (Date.parse(fetchedAt) - createdAt) / 86_400_000)
      : null,
    oldestPoolAgeDays:
      oldestCreatedAt !== undefined
        ? Math.max(0, (Date.parse(fetchedAt) - oldestCreatedAt) / 86_400_000)
        : null,
    top10HolderPct: top10,
    gtScore: num(i.gt_score),
    mintAuthority: flag(i.mint_authority),
    freezeAuthority: flag(i.freeze_authority),
    isHoneypot: flag(i.is_honeypot),
    fetchedAt,
    sources,
    mode: "live",
  };
}

export async function fetchOnchainSnapshot(
  cfg: AppConfig,
  mintAddress: string,
): Promise<OnchainSnapshot> {
  const base = `/onchain/networks/solana/tokens/${encodeURIComponent(mintAddress)}`;
  const paths = [base, `${base}/pools?page=1`, `${base}/top_holders`, `${base}/info`];
  const [token, pools, holders, info] = await Promise.all(
    paths.map((p) => getJson(cfg, p)),
  );
  return parseOnchainSnapshot(
    mintAddress,
    token,
    pools,
    holders,
    info,
    paths.map((p) => `${cfg.baseUrl}${p}`),
    new Date().toISOString(),
  );
}
