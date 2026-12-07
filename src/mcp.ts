import { createInterface } from "node:readline";
import { loadConfig, loadDotEnv, defaultPolicy } from "./config.ts";
import { checkQuote } from "./pricecheck.ts";
import type { QuoteRequest } from "./types.ts";

/**
 * MCP server (stdio, newline-delimited JSON-RPC 2.0) exposing the gate
 * as one tool any MCP-capable agent can call before it pays:
 *
 *   check_swap_quote { tokenId, quotedPriceUsd, amountUsd,
 *                      mintAddress?, counterparty? }
 *     -> verdict JSON (ALLOW / FLAG / BLOCK + auditable reasons)
 *
 * Zero dependencies: the protocol surface an agent needs here is
 * initialize + tools/list + tools/call, implemented directly.
 *
 * Run:  node src/mcp.ts        (reads COINGECKO_API_KEY from .env/env)
 */

const TOOL = {
  name: "check_swap_quote",
  description:
    "Pre-payment price and risk gate for Solana agents. Give it the quote your agent was offered (token, quoted USD price, payment size, optional Solana mint and counterparty) and it checks the quote against live CoinGecko market data and, when a mint is named, CoinGecko onchain data (pool liquidity and age, holder concentration, mint/freeze authority, honeypot flag). Returns ALLOW, FLAG or BLOCK with per-check reasons citing the numbers and thresholds. Call this BEFORE signing any swap or payment; do not proceed on BLOCK, and surface FLAG to the operator.",
  inputSchema: {
    type: "object",
    properties: {
      tokenId: {
        type: "string",
        description: "CoinGecko coin id, e.g. \"solana\", \"usd-coin\", \"bonk\"",
      },
      quotedPriceUsd: {
        type: "number",
        description: "Price quoted to the agent, USD per token",
      },
      amountUsd: {
        type: "number",
        description: "Total size of the proposed payment or swap, USD",
      },
      mintAddress: {
        type: "string",
        description:
          "Optional Solana mint address; enables the on-chain risk layer",
      },
      counterparty: {
        type: "string",
        description: "Optional counterparty wallet/pool address",
      },
    },
    required: ["tokenId", "quotedPriceUsd", "amountUsd"],
  },
} as const;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string | null;
  method: string;
  params?: any;
}

function send(msg: unknown): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function reply(id: JsonRpcRequest["id"], result: unknown): void {
  send({ jsonrpc: "2.0", id: id ?? null, result });
}

function replyError(id: JsonRpcRequest["id"], code: number, message: string): void {
  send({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}

async function handle(req: JsonRpcRequest): Promise<void> {
  switch (req.method) {
    case "initialize":
      reply(req.id, {
        protocolVersion: req.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "payguard-pricecheck", version: "0.1.0" },
      });
      return;
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    case "ping":
      reply(req.id, {});
      return;
    case "tools/list":
      reply(req.id, { tools: [TOOL] });
      return;
    case "tools/call": {
      if (req.params?.name !== TOOL.name) {
        replyError(req.id, -32602, `Unknown tool: ${req.params?.name}`);
        return;
      }
      const a = req.params.arguments ?? {};
      const quote: QuoteRequest = {
        tokenId: String(a.tokenId ?? ""),
        quotedPriceUsd: Number(a.quotedPriceUsd),
        amountUsd: Number(a.amountUsd),
        ...(a.mintAddress ? { mintAddress: String(a.mintAddress) } : {}),
        ...(a.counterparty ? { counterparty: String(a.counterparty) } : {}),
      };
      if (
        !quote.tokenId ||
        !Number.isFinite(quote.quotedPriceUsd) ||
        quote.quotedPriceUsd <= 0 ||
        !Number.isFinite(quote.amountUsd) ||
        quote.amountUsd <= 0
      ) {
        reply(req.id, {
          content: [
            {
              type: "text",
              text: "Invalid arguments: tokenId is required and quotedPriceUsd/amountUsd must be positive numbers.",
            },
          ],
          isError: true,
        });
        return;
      }
      try {
        const verdict = await checkQuote(quote, {
          cfg: loadConfig(),
          policy: defaultPolicy,
        });
        reply(req.id, {
          content: [{ type: "text", text: JSON.stringify(verdict, null, 2) }],
          isError: false,
        });
      } catch (err) {
        reply(req.id, {
          content: [
            {
              type: "text",
              text: `PriceCheck failed closed: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        });
      }
      return;
    }
    default:
      if (req.id !== undefined) {
        replyError(req.id, -32601, `Method not found: ${req.method}`);
      }
  }
}

loadDotEnv();
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req: JsonRpcRequest;
  try {
    req = JSON.parse(trimmed) as JsonRpcRequest;
  } catch {
    replyError(null, -32700, "Parse error");
    return;
  }
  void handle(req);
});
