import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createPriceCheckPlugin } from "../src/agentkit.ts";
import { appendAuditLog } from "../src/audit.ts";
import { defaultPolicy } from "../src/config.ts";
import { evaluatePolicy } from "../src/policy.ts";
import type { MarketSnapshot, QuoteRequest, Verdict } from "../src/types.ts";

const market: MarketSnapshot = {
  tokenId: "solana",
  priceUsd: 61.83,
  volume24hUsd: 4_500_000_000,
  priceChange24hPct: -2.1,
  marketCapUsd: 36_000_000_000,
  fetchedAt: "2026-12-07T07:33:05.000Z",
  source: "test fixture",
  mode: "offline-fixture",
};
const quote: QuoteRequest = { tokenId: "solana", quotedPriceUsd: 61.9, amountUsd: 250 };

test("audit log appends one JSON line per verdict", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pricecheck-"));
  const path = join(dir, "logs", "verdicts.jsonl");
  const verdict = evaluatePolicy(quote, market, defaultPolicy);
  await appendAuditLog(path, quote, verdict);
  await appendAuditLog(path, quote, verdict);
  const lines = (await readFile(path, "utf8")).trim().split("\n");
  assert.equal(lines.length, 2);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.verdict.decision, "ALLOW");
  assert.equal(entry.quote.tokenId, "solana");
  assert.ok(entry.loggedAt);
});

test("agent kit plugin exposes CHECK_SWAP_QUOTE and returns verdicts", async () => {
  const verdict = evaluatePolicy(quote, market, defaultPolicy);
  const plugin = createPriceCheckPlugin({ check: async () => verdict });
  assert.equal(plugin.name, "payguard-pricecheck");
  assert.equal(plugin.actions.length, 1);
  assert.equal(plugin.actions[0].name, "CHECK_SWAP_QUOTE");
  const out = await plugin.actions[0].handler(null, quote);
  assert.equal(out.status, "success");
  assert.equal(out.verdict?.decision, "ALLOW");
  // Schema rejects nonsense before it reaches the gate.
  assert.equal(
    plugin.actions[0].schema.safeParse({ tokenId: "solana", quotedPriceUsd: -1, amountUsd: 5 }).success,
    false,
  );
});

test("agent kit handler fails closed on gate errors", async () => {
  const plugin = createPriceCheckPlugin({
    check: async () => {
      throw new Error("HTTP 503");
    },
  });
  const out = await plugin.actions[0].handler(null, quote);
  assert.equal(out.status, "error");
  assert.match(out.message ?? "", /failed closed/);
});

test("mcp server answers initialize, tools/list and a fixture-free error path", async () => {
  const proc = spawn("node", ["src/mcp.ts"], {
    cwd: new URL("..", import.meta.url).pathname,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines: string[] = [];
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    for (const line of chunk.split("\n")) if (line.trim()) lines.push(line);
  });
  const send = (msg: unknown) => proc.stdin.write(JSON.stringify(msg) + "\n");
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "check_swap_quote", arguments: { tokenId: "solana" } } });
  send({ jsonrpc: "2.0", id: 4, method: "nope/nope" });
  await new Promise((r) => setTimeout(r, 1500));
  proc.kill();
  const byId = new Map(lines.map((l) => { const j = JSON.parse(l); return [j.id, j]; }));
  assert.equal(byId.get(1)?.result?.serverInfo?.name, "payguard-pricecheck");
  assert.equal(byId.get(2)?.result?.tools?.[0]?.name, "check_swap_quote");
  assert.equal(byId.get(3)?.result?.isError, true);
  assert.equal(byId.get(4)?.error?.code, -32601);
});
