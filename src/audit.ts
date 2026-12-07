import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { QuoteRequest, Verdict } from "./types.ts";

/**
 * Append one verdict to a JSONL audit log. The log is the evidence trail
 * an operator (or a judge) replays: quote in, verdict out, data sources
 * and fetch timestamps attached. No credentials are ever written here —
 * verdicts carry endpoint URLs, not keys.
 */
export async function appendAuditLog(
  path: string,
  quote: QuoteRequest,
  verdict: Verdict,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const line = JSON.stringify({
    loggedAt: new Date().toISOString(),
    quote,
    verdict,
  });
  await appendFile(path, line + "\n", "utf8");
}
