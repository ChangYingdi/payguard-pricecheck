import { z } from "zod";
import { loadConfig, defaultPolicy } from "./config.ts";
import { checkQuote } from "./pricecheck.ts";
import type { PolicyConfig, QuoteRequest, Verdict } from "./types.ts";

/**
 * Solana Agent Kit plugin: one action, `CHECK_SWAP_QUOTE`, that an agent
 * calls before signing a swap or payment. The plugin shape follows
 * solana-agent-kit v2 (name / methods / actions / initialize); it is
 * declared structurally so this package does not need the full kit as a
 * dependency — register it the v2 way,
 * `new SolanaAgentKit(wallet, rpcUrl, config).use(PriceCheckPlugin)`,
 * and the action is live.
 *
 * The handler never signs anything. It returns the verdict; the agent's
 * own policy decides whether FLAG proceeds. BLOCK means do not sign.
 */

export const checkSwapQuoteSchema = z.object({
  tokenId: z
    .string()
    .describe("CoinGecko coin id, e.g. 'solana', 'usd-coin', 'bonk'"),
  quotedPriceUsd: z
    .number()
    .positive()
    .describe("Price quoted to the agent, USD per token"),
  amountUsd: z
    .number()
    .positive()
    .describe("Total size of the proposed payment or swap, USD"),
  mintAddress: z
    .string()
    .optional()
    .describe("Solana mint address; enables the on-chain risk layer"),
  counterparty: z
    .string()
    .optional()
    .describe("Counterparty wallet/pool address"),
});

export type CheckSwapQuoteInput = z.infer<typeof checkSwapQuoteSchema>;

export interface PriceCheckPluginOptions {
  policy?: PolicyConfig;
  /** Injectable for tests/replay; defaults to the live gate */
  check?: (quote: QuoteRequest) => Promise<Verdict>;
}

export function createPriceCheckPlugin(opts: PriceCheckPluginOptions = {}) {
  const runCheck =
    opts.check ??
    ((quote: QuoteRequest) =>
      checkQuote(quote, {
        cfg: loadConfig(),
        policy: opts.policy ?? defaultPolicy,
      }));

  const checkSwapQuote = async (
    _agent: unknown,
    input: CheckSwapQuoteInput,
  ): Promise<{ status: "success" | "error"; verdict?: Verdict; message?: string }> => {
    try {
      const verdict = await runCheck(input);
      return { status: "success", verdict };
    } catch (err) {
      return {
        status: "error",
        message: `PriceCheck failed closed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };

  return {
    name: "payguard-pricecheck",
    methods: { checkSwapQuote },
    actions: [
      {
        name: "CHECK_SWAP_QUOTE",
        similes: [
          "check quote",
          "verify price before paying",
          "is this swap price fair",
          "price check",
          "gate this payment",
        ],
        description:
          "Check a swap/payment quote against live CoinGecko market and on-chain data before signing. Returns ALLOW, FLAG or BLOCK with per-check reasons (price deviation, liquidity, volatility, pool depth and age, holder concentration, mint/freeze authority, honeypot). Do not sign on BLOCK; surface FLAG to the operator.",
        examples: [
          [
            {
              input: {
                tokenId: "solana",
                quotedPriceUsd: 68.7,
                amountUsd: 250,
                mintAddress: "So11111111111111111111111111111111111111112",
              },
              output: {
                status: "success",
                verdict: { decision: "BLOCK", deviationBps: 1133 },
              },
              explanation:
                "Quote is 11.3% over the CoinGecko market price; the gate blocks it before any signature.",
            },
          ],
          [
            {
              input: {
                tokenId: "usd-coin",
                quotedPriceUsd: 1.0,
                amountUsd: 250,
                mintAddress: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
              },
              output: {
                status: "success",
                verdict: { decision: "ALLOW", deviationBps: 2 },
              },
              explanation:
                "Fair price, deep pools, trusted issuer: the payment may proceed.",
            },
          ],
        ],
        schema: checkSwapQuoteSchema,
        handler: checkSwapQuote,
      },
    ],
    initialize(_agent: unknown): void {
      // Stateless: configuration comes from the environment at call time.
    },
  };
}

export const PriceCheckPlugin = createPriceCheckPlugin();
export default PriceCheckPlugin;
