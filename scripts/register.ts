/**
 * Register TukangBayar on the ERC-8004 Identity Registry (Celo mainnet)
 * with the ERC-8021 attribution tag appended to the register() calldata.
 *
 * One tagged register() transaction satisfies BOTH Loops House playground
 * checks: (1) a tagged transaction from the agent wallet, and
 * (2) an ERC-8004 identity owned by that wallet (register() sets
 * agentWallet = tx sender).
 *
 * Default mode is DRY-RUN: builds the exact transaction and prints a
 * summary — nothing is broadcast and no network is touched.
 * Sending (Tahap 2) requires BOTH:
 *   tsx scripts/register.ts --send   AND   env CONFIRM_MAINNET_SEND=1
 * plus a funded agent wallet (faucet CELO) and the playground agent
 * wallet already updated to this address.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatEther } from "ethers";
import {
  ERC8004_IDENTITY_REGISTRY,
  TAG_CODE,
  agentAddress,
  celoProvider,
  loadAgentSigner,
} from "../src/config.js";
import { buildRegisterTx, decodeRegisterCalldata, Erc8004Client } from "../src/erc8004.js";
import { decodeSuffixFromCalldata, hasTag } from "../src/tag.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Agent URI: env override, else a data: URI built from agent-card.json. */
export function resolveAgentURI(): string {
  if (process.env.AGENT_URI) return process.env.AGENT_URI;
  const card = readFileSync(join(ROOT, "agent-card.json"), "utf8");
  return (
    "data:application/json;base64," +
    Buffer.from(card, "utf8").toString("base64")
  );
}

function summarize(agentURI: string): void {
  const tx = buildRegisterTx(agentURI);
  const data = String(tx.data);
  const decoded = decodeSuffixFromCalldata(data);
  console.log("── ERC-8004 registration — DRY RUN (nothing sent) ──");
  console.log(`Agent wallet (sender) : ${agentAddress()}`);
  console.log(`To (Identity Registry): ${ERC8004_IDENTITY_REGISTRY}`);
  console.log(`Function              : register(string agentURI)`);
  console.log(
    `agentURI              : ${agentURI.length > 96 ? agentURI.slice(0, 96) + "…" : agentURI}`,
  );
  console.log(`Decoded agentURI      : ${decodeRegisterCalldata(data) === agentURI ? "matches input" : "MISMATCH"}`);
  console.log(`Calldata              : ${data.length / 2 - 1} bytes (incl. tag suffix)`);
  console.log(`Tag suffix present    : ${hasTag(data) ? "YES" : "NO"}`);
  console.log(
    `Suffix codes          : ${decoded ? decoded.codes.join(", ") : "(none)"} (schema ${decoded?.schemaId ?? "?"})`,
  );
  console.log(`Required tag          : ${TAG_CODE} — ${decoded?.codes.includes(TAG_CODE) ? "FOUND" : "MISSING"}`);
  console.log(`Value                 : 0 CELO (gas only)`);
}

async function send(agentURI: string): Promise<void> {
  if (process.env.CONFIRM_MAINNET_SEND !== "1") {
    throw new Error(
      "Refusing to send: set CONFIRM_MAINNET_SEND=1 to broadcast on mainnet.",
    );
  }
  const provider = celoProvider();
  const signer = loadAgentSigner(provider);
  const client = new Erc8004Client(provider, signer);
  if (await client.isRegistered(signer.address)) {
    throw new Error("Agent wallet already holds an ERC-8004 identity — aborting.");
  }
  const balance = await provider.getBalance(signer.address);
  if (balance === 0n) {
    throw new Error("Agent wallet has 0 CELO — claim faucet gas first (Tahap 2b).");
  }
  // Legacy (type-0) fee plan: explicit gasPrice = current network gas
  // price * 1.1. A default type-2 send would demand ~2x maxFee headroom
  // up front (~0.356 CELO) — more than this wallet holds — even though
  // the real cost at the network gas price is ~0.179 CELO. The client
  // refuses to broadcast if the planned total exceeds the 0.199 CELO cap.
  const plan = await client.planRegisterFee(signer, agentURI);
  console.log(`Network gas price : ${formatEther(plan.networkGasPrice)} CELO`);
  console.log(`Chosen gasPrice   : ${formatEther(plan.fee)} CELO (network * 1.1, legacy type-0)`);
  console.log(`Estimated gas     : ${plan.gasLimit}`);
  console.log(`Planned total cost: ${formatEther(plan.totalCost)} CELO (agent balance ${formatEther(balance)} CELO)`);
  const tx = await client.register(signer, agentURI, plan);
  console.log(`register() sent: ${tx.hash}`);
  const receipt = await tx.wait();
  console.log(`confirmed in block ${receipt?.blockNumber}`);
}

async function main(): Promise<void> {
  const agentURI = resolveAgentURI();
  if (process.argv.includes("--send")) {
    await send(agentURI);
  } else {
    summarize(agentURI);
  }
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
