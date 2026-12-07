# Payguard PriceCheck

**A pre-payment price and risk gate for Solana agents, grounded in CoinGecko data.**

An autonomous agent that pays or swaps on Solana is only as safe as the
quote it accepts. Quotes go stale, thin pools quote fantasy prices, a
token can be a honeypot with a fair-looking spot price, and a market in
freefall moves 20% between quote and settlement. PriceCheck sits between
the agent and the signature: before any value moves, it checks the
proposed payment against live CoinGecko market **and** on-chain data and
an operator-controlled policy, and returns an auditable verdict —
**ALLOW**, **FLAG**, or **BLOCK** — with every reason tied to the number
that produced it.

This is not a due-diligence memo generator, a pool scout, or a
dashboard. Those inform a human after the fact; PriceCheck is a
synchronous gate inside the agent's execution path that can stop the
payment, and it judges the quote the agent actually holds — from any
venue, not one DEX's router. It is the Payguard policy-gate pattern
(per-payment ceilings, counterparty allowlists, verdict audit records,
exit codes a runtime can branch on) moved from payment authorization
to quote verification, with CoinGecko as the data core. Malformed
quotes and unusable market data throw instead of sliding through as
NaN comparisons that read as "pass"; missing on-chain fields warn by
name instead of silently skipping the check.

![BLOCK verdict: SOL quoted 11% over market](docs/screenshot-block.png)

## The checks

Every check contributes one reason to the verdict — passes included — so
a verdict can be audited line by line against its data sources and fetch
timestamps. Any block → **BLOCK**; any warning → **FLAG**; otherwise
**ALLOW**.

| Check | Data | Default policy |
|---|---|---|
| Price deviation | Quoted price vs CoinGecko market price | warn ≥ 100 bps, block ≥ 300 bps, either direction (far under market is bait or a stale pool, not a gift) |
| Data freshness | Live fetch timestamp | warn when live data is older than 180s |
| Mint price consistency | Mint's own pool spot price vs named token's market price | warn ≥ 300 bps, block ≥ 1,000 bps (lookalike-mint trap) |
| Liquidity | 24h traded volume | warn < $1M, block < $100k |
| Volatility | Absolute 24h price move | warn ≥ 15%, block ≥ 35% |
| Payment size | Amount vs per-payment ceiling | block > $10,000 |
| Counterparty allowlist | Payee vs operator allowlist (when configured) | block if not listed |
| Pool liquidity + impact | Deepest DEX pool reserve; payment as % of it | warn < $250k or ≥ 5% impact, block < $25k or ≥ 25% impact |
| Pool age | Oldest pool age for the mint | warn < 14d, block < 1d |
| Holder concentration | Top-10 holder share of supply | warn ≥ 50%, block ≥ 75% |
| Honeypot | CoinGecko honeypot flag | block if flagged; "unknown" (CoinGecko's normal Solana answer) is recorded, not skipped |
| Mint / freeze authority | Issuer-retained authorities | warn, unless trusted-issuer mint |
| GT score | GeckoTerminal composite trust score | warn < 50/100 |

Calibration notes from live data (2026-12-07): even BONK's deepest pool
holds under $200k, so pool-reserve warnings are set to catch genuinely
thin exits rather than flag every memecoin. The deepest pool is often a
freshly opened CLMM pool even for ancient tokens, so pool age is judged
on the **oldest** pool, not the deepest. USDC/USDT retain mint and
freeze authority by design (Circle/Tether), so trusted-issuer mints pass
the authority checks while every other check still applies. If a mint
is named but on-chain data cannot be read, the verdict warns instead of
silently passing; individual unknown fields (pool age, holders, score,
authority) warn by name, and one dead on-chain endpoint degrades to
warned fields while the surviving endpoints still judge. The gate
fails loud, never silent.

![ALLOW verdict: fair USDC quote](docs/screenshot-allow.png)
![FLAG verdict: BONK thin exit liquidity](docs/screenshot-flag.png)

## Quick start

Requires Node.js ≥ 22.

```bash
npm install
cp .env.example .env   # add your CoinGecko API key (optional, see below)

# Live verdicts (real CoinGecko data)
node src/index.ts --quote examples/quote-usdc.json    # ALLOW
node src/index.ts --quote examples/quote-bonk.json    # FLAG (thin pool)
node src/index.ts --token solana --quoted 68.46 --amount 250 \
  --mint So11111111111111111111111111111111111111112  # BLOCK at recording-time prices (11% over market); adjust --quoted to ~11% over the live SOL price

# Offline: recorded fixtures, no key, no network
node src/index.ts --quote examples/quote-fair.json --offline
node src/index.ts --quote examples/quote-inflated.json --offline

# Append every verdict to a JSONL audit log
node src/index.ts --quote examples/quote-usdc.json --log logs/verdicts.jsonl

# Tests (40 unit tests: policy matrix, on-chain layer, MCP, Agent Kit, adversarial fail-closed cases)
npm test

# End-to-end demo: gate in front of a Solana signature
node scripts/devnet-demo.ts
```

CLI exit code mirrors the verdict (`0` ALLOW, `1` FLAG, `2` BLOCK,
`3` error) so an agent runtime can branch on it directly.

With `COINGECKO_API_KEY` set (`.env` is loaded automatically), requests
use the CoinGecko Pro endpoint (`x-cg-pro-api-key`). Without a key the
client falls back to the public endpoint — rate-limited, and the
on-chain endpoints may not be available there. Keys are read from the
environment only, never written to disk or logs by this code, and the
repository contains only `.env.example`.

## Use it from an agent

### MCP tool

```bash
node src/mcp.ts   # stdio MCP server, zero dependencies
```

Exposes one tool, `check_swap_quote`
(`tokenId`, `quotedPriceUsd`, `amountUsd`, optional `mintAddress`,
`counterparty`), returning the full verdict JSON. Point any MCP client
at it and instruct the agent to call it before signing.

### Solana Agent Kit plugin

```ts
import { PriceCheckPlugin } from "./src/agentkit.ts";

const agent = new SolanaAgentKit(wallet, rpcUrl, config)
  .use(PriceCheckPlugin);
// The agent now has a CHECK_SWAP_QUOTE action. It never signs;
// it returns ALLOW / FLAG / BLOCK with reasons.
```

The plugin follows the solana-agent-kit v2 shape
(`name` / `methods` / `actions` / `initialize`, zod action schema) and
is declared structurally, so this package does not need the full kit as
a dependency.

## How CoinGecko API is used

CoinGecko is the product's core data source — every check is grounded
in it, and no verdict is ever produced from operator-supplied numbers.
The quote comes from the agent; the truth comes from CoinGecko.

| Endpoint | Fields used | Checks fed |
|---|---|---|
| `GET /coins/markets` | `current_price`, `total_volume`, `price_change_percentage_24h`, `market_cap` | price deviation, liquidity, volatility |
| `GET /onchain/networks/solana/tokens/{mint}` | `price_usd`, `total_reserve_in_usd`, `symbol` | on-chain price/reserve context |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | `reserve_in_usd`, `pool_created_at`, dex | pool liquidity, pool age |
| `GET /onchain/networks/solana/tokens/{mint}/top_holders` | holder `percentage` | holder concentration |
| `GET /onchain/networks/solana/tokens/{mint}/info` | `mint_authority`, `freeze_authority`, `is_honeypot`, `gt_score` | authority, honeypot, GT score |

The four on-chain calls run in parallel. Trimmed real Analyst-plan
responses are archived in `evidence/samples/` so the data shapes can be
inspected without a key. Every verdict records the exact endpoint URLs
and fetch timestamps it was judged on.

Market data by CoinGecko. On-chain pool/holder data via CoinGecko
(GeckoTerminal).

## How Solana is used

- **Solana mint risk layer**: when a quote names a Solana mint, the gate
  evaluates that mint's DEX pools, holder distribution and token
  authorities — the risks that actually bite Solana agents (thin pools,
  day-old pools, concentrated supply, retained freeze authority,
  honeypots).
- **Solana Agent Kit plugin** (`src/agentkit.ts`): a native
  `CHECK_SWAP_QUOTE` action an agent calls before signing a swap or
  payment transaction.
- **Devnet end-to-end replay** (`scripts/devnet-demo.ts`): a fair USDC
  quote is ALLOWed and the agent signs a real Solana transfer; a SOL
  quote 11% over market is BLOCKed and nothing is signed. Evidence in
  `evidence/devnet-demo.json`. Note: the public devnet RPC faucet is
  currently closed (HTTP 410), so the recorded run's settlement leg is a
  locally signed transfer plus devnet RPC simulation; with a funded
  devnet keypair the same script lands the transaction for real. The
  gate decisions themselves use live mainnet CoinGecko data either way.

## Layout

```
src/
  types.ts       quote, snapshots, policy, verdict types
  config.ts      environment handling, default policy, known mints
  coingecko.ts   CoinGecko client: markets + on-chain snapshot assembly
  policy.ts      the gate: pure function, fully unit-tested
  pricecheck.ts  orchestrator: quote in, verdict out (fails loud)
  audit.ts       JSONL verdict audit log
  mcp.ts         MCP stdio server exposing check_swap_quote
  agentkit.ts    Solana Agent Kit plugin (CHECK_SWAP_QUOTE)
  index.ts       CLI front door
scripts/
  devnet-demo.ts        gate-in-front-of-signature replay + evidence
  render-screenshots.py typesets evidence verdicts into docs/*.png
test/            40 tests: policy matrix, on-chain layer, integrations, adversarial
examples/        sample quotes + recorded fixtures for offline runs
evidence/        real verdicts, devnet demo record, API samples
docs/            screenshots rendered from the evidence verdicts
```

## Policy configuration

Thresholds live in `defaultPolicy` in `src/config.ts` and are passed
explicitly to `checkQuote`, so each deployment tunes its own risk
appetite: deviation bands, liquidity floors, per-payment ceiling,
trusted-issuer mints, and the counterparty allowlist. The verdict
always states the threshold each observation was judged against.

## Status

Built during the Long Tail hackathon window (project created
2026-12-06). Working today: live market + on-chain gate, CLI, MCP tool,
Agent Kit plugin, audit log, devnet replay, 40 unit tests
(including adversarial fail-closed cases: NaN/negative quotes,
null market fields, unknown on-chain data, lookalike mints, dead
endpoints). Remaining before submission: demo video.
