import type { AppConfig } from "./config.ts";
import type {
  AuthorityFlag,
  MarketSnapshot,
  OnchainSnapshot,
} from "./types.ts";

/**
 * GET with one retry on transient failure (429, 5xx, network error).
 * Rate limits are a fact of life for an agent gate; a single backoff
 * retry keeps a momentary 429 from becoming a refused payment, while
 * a hard failure still throws and the gate fails closed.
 */
async function getJson(cfg: AppConfig, path: string): Promise<unknown> {
  const url = `${cfg.baseUrl}${path}`;
  let lastError: Error | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await new Promise((r) => setTimeout(r, 600));
    }
    let res: Response;
    try {
      res = await fetch(url, {
        headers: { accept: "application/json", ...cfg.keyHeader },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (err) {
      lastError = new Error(
        `CoinGecko request failed: ${err instanceof Error ? err.message : String(err)} (${url})`,
      );
      continue;
    }
    if (res.ok) {
      try {
        return await res.json();
      } catch {
        throw new Error(`CoinGecko returned invalid JSON (${url})`);
      }
    }
    lastError = new Error(
      `CoinGecko request failed: HTTP ${res.status} (${url})`,
    );
    if (res.status !== 429 && res.status < 500) break;
  }
  throw lastError ?? new Error(`CoinGecko request failed (${url})`);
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
  const rows = await getJson(cfg, path);
  if (!Array.isArray(rows)) {
    throw new Error(
      `CoinGecko markets response for id "${tokenId}" was not a list; refusing to judge against it`,
    );
  }
  const row = (rows as MarketsRow[]).find((r) => r?.id === tokenId);
  if (!row) {
    throw new Error(`CoinGecko returned no market row for id "${tokenId}"`);
  }
  // Null prices/volumes happen for illiquid listings. They must stop
  // the gate here, not flow into NaN comparisons that read as "pass".
  if (
    typeof row.current_price !== "number" ||
    !Number.isFinite(row.current_price) ||
    row.current_price <= 0
  ) {
    throw new Error(
      `CoinGecko reports no usable price for id "${tokenId}" (${String(row.current_price)}); refusing to judge a quote against it`,
    );
  }
  if (
    typeof row.total_volume !== "number" ||
    !Number.isFinite(row.total_volume) ||
    row.total_volume < 0
  ) {
    throw new Error(
      `CoinGecko reports no usable 24h volume for id "${tokenId}" (${String(row.total_volume)}); refusing to judge liquidity`,
    );
  }
  return {
    tokenId,
    priceUsd: row.current_price,
    volume24hUsd: row.total_volume,
    priceChange24hPct:
      typeof row.price_change_percentage_24h === "number" &&
      Number.isFinite(row.price_change_percentage_24h)
        ? row.price_change_percentage_24h
        : null,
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
  address?: string;
  name?: string;
  dex?: string;
  pool_created_at?: string | null;
  reserve_in_usd?: string | null;
  attributes?: {
    address: string;
    name: string;
    pool_created_at: string | null;
    reserve_in_usd: string | null;
  };
  relationships?: { dex?: { data?: { id?: string } } };
}

/**
 * CoinGecko's onchain endpoints answer JSON:API style
 * ({ data: { attributes: {...} } }); the trimmed samples archived in
 * evidence/samples/ are flat. Accept both so archived evidence replays
 * through the same parser the live gate uses, and an upstream shape
 * drift degrades to missing fields (warned) instead of a crash.
 */
function attrs(node: any): Record<string, any> {
  const data = node?.data;
  if (data && typeof data === "object" && !Array.isArray(data)) {
    return data.attributes ?? data;
  }
  return {};
}

function poolFields(p: PoolRow) {
  const a: Record<string, any> = p?.attributes ?? p ?? {};
  return {
    address: a.address ?? null,
    dex: p?.relationships?.dex?.data?.id ?? a.dex ?? null,
    createdAt: a.pool_created_at ?? null,
    reserve: num(a.reserve_in_usd),
  };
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
  const t = attrs(token);
  const i = attrs(info);
  const poolRows: PoolRow[] = Array.isArray(pools?.data) ? pools.data : [];
  const poolsParsed = poolRows.map(poolFields);
  const deepest = poolsParsed
    .filter((p) => p.reserve !== null && p.reserve >= 0)
    .sort((a, b) => (b.reserve ?? 0) - (a.reserve ?? 0))[0];
  const createdAt = deepest?.createdAt ? Date.parse(deepest.createdAt) : NaN;
  const oldestCreatedAt = poolsParsed
    .map((p) => Date.parse(p.createdAt ?? ""))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b)[0];
  const holderRows: Array<{ percentage: string }> =
    attrs(holders).holders ?? holders?.data?.holders ?? [];
  const top10 = holderRows.length
    ? Math.min(
        100,
        holderRows.reduce((sum, h) => sum + Math.max(0, num(h.percentage) ?? 0), 0),
      )
    : null;
  const gt = num(i.gt_score);
  return {
    mintAddress,
    symbol: t.symbol ?? i.symbol ?? null,
    priceUsd: num(t.price_usd),
    totalReserveUsd: num(t.total_reserve_in_usd),
    topPoolReserveUsd: deepest ? deepest.reserve : null,
    topPoolAddress: deepest?.address ?? null,
    topPoolDex: deepest?.dex ?? null,
    topPoolAgeDays: Number.isFinite(createdAt)
      ? Math.max(0, (Date.parse(fetchedAt) - createdAt) / 86_400_000)
      : null,
    oldestPoolAgeDays:
      oldestCreatedAt !== undefined
        ? Math.max(0, (Date.parse(fetchedAt) - oldestCreatedAt) / 86_400_000)
        : null,
    top10HolderPct: top10,
    gtScore: gt === null ? null : Math.min(100, Math.max(0, gt)),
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
  // Partial failure degrades, it does not blind the gate: one dead
  // endpoint leaves its fields null and the policy warns on each,
  // while the surviving endpoints still judge. All four dead throws.
  const settled = await Promise.allSettled(paths.map((p) => getJson(cfg, p)));
  const values = settled.map((r) => (r.status === "fulfilled" ? r.value : null));
  if (values.every((v) => v === null)) {
    const first = settled.find((r) => r.status === "rejected");
    throw first && first.status === "rejected"
      ? first.reason
      : new Error(`CoinGecko onchain data unavailable for mint ${mintAddress}`);
  }
  const sources = paths
    .filter((_, idx) => settled[idx].status === "fulfilled")
    .map((p) => `${cfg.baseUrl}${p}`);
  return parseOnchainSnapshot(
    mintAddress,
    values[0],
    values[1],
    values[2],
    values[3],
    sources,
    new Date().toISOString(),
  );
}
