import { readFile } from "node:fs/promises";
import { appendAuditLog } from "./audit.ts";
import { loadConfig, loadDotEnv, defaultPolicy } from "./config.ts";
import { checkQuote } from "./pricecheck.ts";
import type {
  MarketSnapshot,
  OnchainSnapshot,
  QuoteRequest,
} from "./types.ts";

/**
 * CLI front door for the PriceCheck gate.
 *
 *   node src/index.ts --quote examples/quote-fair.json [--offline]
 *   node src/index.ts --token solana --quoted 61.90 --amount 250 \
 *     [--mint So111...112] [--counterparty <address>] [--log logs/verdicts.jsonl]
 *
 * With --mint, the on-chain layer (pool liquidity/age, holder
 * concentration, mint/freeze authority, honeypot) joins the verdict.
 * --offline evaluates against examples/fixture-*.json instead of the
 * live CoinGecko API. Exit code mirrors the verdict: 0 ALLOW, 1 FLAG,
 * 2 BLOCK, 3 error. A local .env is loaded automatically when present.
 */

function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function loadQuote(args: string[]): Promise<QuoteRequest> {
  const file = argValue(args, "--quote");
  if (file) {
    return JSON.parse(await readFile(file, "utf8")) as QuoteRequest;
  }
  const tokenId = argValue(args, "--token");
  const quoted = Number(argValue(args, "--quoted"));
  const amount = Number(argValue(args, "--amount"));
  if (!tokenId || !Number.isFinite(quoted) || !Number.isFinite(amount)) {
    throw new Error(
      "Provide either --quote <file> or --token <id> --quoted <usd> --amount <usd>",
    );
  }
  const quote: QuoteRequest = { tokenId, quotedPriceUsd: quoted, amountUsd: amount };
  const mint = argValue(args, "--mint");
  if (mint) quote.mintAddress = mint;
  const counterparty = argValue(args, "--counterparty");
  if (counterparty) quote.counterparty = counterparty;
  return quote;
}

async function main(): Promise<void> {
  loadDotEnv();
  const args = process.argv.slice(2);
  const quote = await loadQuote(args);

  let snapshot: MarketSnapshot | undefined;
  let onchainSnapshot: OnchainSnapshot | undefined;
  if (args.includes("--offline")) {
    const fixtureName =
      quote.tokenId === "solana"
        ? "fixture-market.json"
        : `fixture-market-${quote.tokenId}.json`;
    snapshot = JSON.parse(
      await readFile(new URL(`../examples/${fixtureName}`, import.meta.url), "utf8"),
    ) as MarketSnapshot;
    if (quote.mintAddress) {
      onchainSnapshot = JSON.parse(
        await readFile(new URL("../examples/fixture-onchain.json", import.meta.url), "utf8"),
      ) as OnchainSnapshot;
    }
  }

  const verdict = await checkQuote(quote, {
    cfg: loadConfig(),
    policy: defaultPolicy,
    snapshot,
    onchainSnapshot,
  });

  const logPath = argValue(args, "--log");
  if (logPath) {
    try {
      await appendAuditLog(logPath, quote, verdict);
    } catch (err) {
      // The verdict stands even if the audit trail cannot be written;
      // say so on stderr instead of swallowing the decision.
      console.error(
        `warning: audit log write failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  console.log(JSON.stringify(verdict, null, 2));
  process.exitCode =
    verdict.decision === "ALLOW" ? 0 : verdict.decision === "FLAG" ? 1 : 2;
}

main().catch((err: unknown) => {
  console.error(`pricecheck failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 3;
});
