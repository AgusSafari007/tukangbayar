/**
 * Create the TukangBayar agent wallet (a fresh local EOA) and store it in
 * the secrets file OUTSIDE the repo:
 *   ~/workspace/hackathons/loops-celo/secrets/agent-wallet.json  (mode 600)
 *
 * The private key is written to that file only — it is never printed.
 * Only the public address is printed. Refuses to overwrite an existing file.
 */
import { existsSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { dirname } from "node:path";
import { Wallet } from "ethers";
import { AGENT_SECRETS_PATH } from "../src/config.js";

function main(): void {
  if (existsSync(AGENT_SECRETS_PATH)) {
    console.error(
      `Refusing to overwrite existing secrets file: ${AGENT_SECRETS_PATH}`,
    );
    process.exit(1);
  }
  const wallet = Wallet.createRandom();
  mkdirSync(dirname(AGENT_SECRETS_PATH), { recursive: true, mode: 0o700 });
  writeFileSync(
    AGENT_SECRETS_PATH,
    JSON.stringify(
      { address: wallet.address, privateKey: wallet.privateKey },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
  chmodSync(AGENT_SECRETS_PATH, 0o600);
  console.log(`Agent wallet created.`);
  console.log(`Address (public): ${wallet.address}`);
  console.log(`Secrets file: ${AGENT_SECRETS_PATH} (mode 600)`);
}

main();
