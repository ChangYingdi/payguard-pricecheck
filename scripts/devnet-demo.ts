/**
 * End-to-end demo replay: the gate in front of a real Solana signature.
 *
 *   node scripts/devnet-demo.ts
 *
 * Two proposed payments are checked against live CoinGecko data:
 *   1. A fair USDC quote  -> ALLOW -> the agent signs and sends a real
 *      devnet transfer (settlement leg; devnet has no USDC mint, so the
 *      transfer itself is SOL — the gate decision is what is on trial).
 *   2. A SOL quote 11% over market -> BLOCK -> nothing is signed.
 *
 * Evidence (both verdicts, the transaction signature and explorer link)
 * is written to evidence/devnet-demo.json. The devnet keypair is
 * ephemeral, generated in memory, funded by the public faucet, and
 * never persisted.
 */
import { writeFile } from "node:fs/promises";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";
import { loadConfig, loadDotEnv, defaultPolicy, MINTS } from "../src/config.ts";
import { fetchMarketSnapshot } from "../src/coingecko.ts";
import { checkQuote } from "../src/pricecheck.ts";
import type { QuoteRequest } from "../src/types.ts";

loadDotEnv();
const cfg = loadConfig();
const conn = new Connection("https://api.devnet.solana.com", "confirmed");
const agent = Keypair.generate();
const payee = Keypair.generate().publicKey;

console.log(`agent (ephemeral devnet): ${agent.publicKey.toBase58()}`);
let airdropSig: string | null = null;
let faucetNote = "";
try {
  console.log("requesting devnet airdrop…");
  airdropSig = await conn.requestAirdrop(agent.publicKey, 0.2 * LAMPORTS_PER_SOL);
  const bh = await conn.getLatestBlockhash();
  await conn.confirmTransaction({ signature: airdropSig, ...bh }, "confirmed");
  console.log(`funded: ${(await conn.getBalance(agent.publicKey)) / LAMPORTS_PER_SOL} SOL (devnet)`);
} catch (err) {
  // As of 2026-12 the public devnet/testnet RPC faucets are closed
  // (HTTP 410). The demo then falls back to signed-transaction
  // construction + RPC simulation evidence, and says so in the output.
  faucetNote = err instanceof Error ? err.message : String(err);
  console.log(`faucet unavailable (${faucetNote.slice(0, 120)}…); falling back to signed-tx + simulation evidence`);
}

// --- Leg 1: fair quote -> ALLOW -> sign and settle on devnet ---
const usdcQuote: QuoteRequest = {
  tokenId: "usd-coin",
  quotedPriceUsd: 1.0,
  amountUsd: 25,
  mintAddress: MINTS.usdc,
  counterparty: payee.toBase58(),
};
const allowVerdict = await checkQuote(usdcQuote, { cfg, policy: defaultPolicy });
console.log(`\n[1] USDC quote $1.00 x $25 -> ${allowVerdict.decision} (${allowVerdict.deviationBps} bps from market)`);
for (const r of allowVerdict.reasons) console.log(`    ${r.outcome.toUpperCase()} ${r.check}: ${r.observed}`);

let txSignature: string | null = null;
let simulation: unknown = null;
let signedTxBase64: string | null = null;
if (allowVerdict.decision === "ALLOW") {
  const tx = new Transaction().add(
    SystemProgram.transfer({
      fromPubkey: agent.publicKey,
      toPubkey: payee,
      lamports: 0.01 * LAMPORTS_PER_SOL,
    }),
  );
  if (airdropSig) {
    txSignature = await sendAndConfirmTransaction(conn, tx, [agent]);
    console.log(`    settled on devnet: https://explorer.solana.com/tx/${txSignature}?cluster=devnet`);
  } else {
    const { blockhash } = await conn.getLatestBlockhash();
    tx.recentBlockhash = blockhash;
    tx.feePayer = agent.publicKey;
    tx.sign(agent);
    signedTxBase64 = tx.serialize().toString("base64");
    const sim = await conn.simulateTransaction(tx);
    simulation = { err: sim.value.err, logs: sim.value.logs, unitsConsumed: sim.value.unitsConsumed };
    console.log(`    signed transfer constructed (${signedTxBase64.length} b64 chars); devnet simulation err=${JSON.stringify(sim.value.err)} (expected: unfunded ephemeral account, faucet closed)`);
  }
} else {
  console.log("    gate did not allow; nothing signed");
}

// --- Leg 2: inflated quote -> BLOCK -> no signature ---
const solMarket = await fetchMarketSnapshot(cfg, "solana");
const inflated = Math.round(solMarket.priceUsd * 1.11 * 100) / 100;
const solQuote: QuoteRequest = {
  tokenId: "solana",
  quotedPriceUsd: inflated,
  amountUsd: 250,
  mintAddress: MINTS.wrappedSol,
  counterparty: payee.toBase58(),
};
const blockVerdict = await checkQuote(solQuote, { cfg, policy: defaultPolicy });
console.log(`\n[2] SOL quote $${inflated} vs market $${solMarket.priceUsd} -> ${blockVerdict.decision} (${blockVerdict.deviationBps} bps from market)`);
for (const r of blockVerdict.reasons) console.log(`    ${r.outcome.toUpperCase()} ${r.check}: ${r.observed}`);
console.log(
  blockVerdict.decision === "BLOCK"
    ? "    blocked before signing; agent keeps its money"
    : "    WARNING: inflated quote was not blocked",
);

const evidence = {
  ranAt: new Date().toISOString(),
  cluster: "devnet",
  agentPubkey: agent.publicKey.toBase58(),
  payeePubkey: payee.toBase58(),
  airdropSignature: airdropSig,
  faucetNote: faucetNote || null,
  allowLeg: {
    quote: usdcQuote,
    verdict: allowVerdict,
    settlementTx: txSignature,
    explorer: txSignature
      ? `https://explorer.solana.com/tx/${txSignature}?cluster=devnet`
      : null,
    signedTxBase64,
    simulation,
    note: txSignature
      ? "Gate decision used live mainnet CoinGecko data; settlement leg is a devnet SOL transfer (devnet has no USDC mint)."
      : "Gate decision used live mainnet CoinGecko data. Public devnet faucet is closed (HTTP 410), so the settlement leg is a locally signed transfer + devnet RPC simulation instead of a landed transaction; rerun when a funded devnet keypair is available and the same script sends for real.",
  },
  blockLeg: { quote: solQuote, verdict: blockVerdict, settlementTx: null },
};
await writeFile(
  new URL("../evidence/devnet-demo.json", import.meta.url),
  JSON.stringify(evidence, null, 2) + "\n",
);
console.log("\nevidence written to evidence/devnet-demo.json");
if (allowVerdict.decision !== "ALLOW" || blockVerdict.decision !== "BLOCK" || (!txSignature && !signedTxBase64)) {
  process.exitCode = 1;
}
