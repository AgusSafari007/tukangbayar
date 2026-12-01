/**
 * TukangBayar CLI.
 *   npm run agent             — run the job queue once (dry-run unless --live)
 *   npm run receipts          — serve the public receipts page
 * Jobs are read from runtime/jobs.json: an array of Job objects
 * (see src/agent.ts). Nothing is ever sent on-chain in dry-run mode.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { celoProvider, loadAgentSigner, riskConfigFromEnv } from "./config.js";
import { TukangBayarAgent, type Job } from "./agent.js";
import { serveReceipts } from "./receipts.js";

const RUNTIME_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "runtime");

function loadJobs(): Job[] {
  const path = join(RUNTIME_DIR, "jobs.json");
  if (!existsSync(path)) return [];
  return JSON.parse(readFileSync(path, "utf8")) as Job[];
}

async function main(): Promise<void> {
  const cmd = process.argv[2];
  if (cmd === "receipts") {
    const port = Number(process.env.RECEIPTS_PORT ?? "8787");
    serveReceipts(port);
    console.log(`Receipts page serving on http://localhost:${port}`);
    return;
  }
  const live = process.argv.includes("--live");
  const jobs = loadJobs();
  if (jobs.length === 0) {
    console.log("No jobs in runtime/jobs.json — nothing to do.");
    return;
  }
  const signer = loadAgentSigner(celoProvider());
  const agent = new TukangBayarAgent(signer, riskConfigFromEnv());
  for (const job of jobs) {
    const log = await agent.runJob(job, { dryRun: !live });
    for (const s of log) console.log(`[${s.step}] ${s.detail}`);
  }
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
