/**
 * Receipts — an append-only public log of what the agent did, rendered as
 * a simple HTML page. Every entry links its transactions on Celoscan so
 * judges (and the named external recipient) can verify the flow on-chain:
 * job in (USD₮) → conversion (Textile FX) → contributor paid (IDRX).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CELOSCAN_TX } from "./config.js";

const RUNTIME_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "runtime");
const RECEIPTS_PATH = join(RUNTIME_DIR, "receipts.jsonl");

export interface Receipt {
  ts: string; // ISO timestamp
  kind: "conversion+payment" | "payment" | "registration" | "note";
  jobId?: string;
  /** Who funded the job (payer address), when known. */
  payer?: string;
  /** Named external contributor who received IDRX. */
  contributorName?: string;
  contributorAddress?: string;
  usdtIn?: string; // human units
  idrxOut?: string; // human units
  rateIdrxPerUsdt?: number;
  txHashes: string[];
  note?: string;
}

export function appendReceipt(r: Receipt): void {
  mkdirSync(RUNTIME_DIR, { recursive: true });
  appendFileSync(RECEIPTS_PATH, JSON.stringify(r) + "\n");
}

export function readReceipts(): Receipt[] {
  if (!existsSync(RECEIPTS_PATH)) return [];
  return readFileSync(RECEIPTS_PATH, "utf8")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as Receipt)
    .reverse(); // newest first
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function renderReceiptsHtml(receipts: Receipt[]): string {
  const rows = receipts
    .map((r) => {
      const txs = r.txHashes
        .map((h) => `<a href="${CELOSCAN_TX}${esc(h)}">${esc(h.slice(0, 10))}…</a>`)
        .join(" ");
      const flow =
        r.usdtIn && r.idrxOut
          ? `${esc(r.usdtIn)} USD₮ → ${esc(r.idrxOut)} IDRX` +
            (r.rateIdrxPerUsdt ? ` @ ${r.rateIdrxPerUsdt.toFixed(2)}` : "")
          : esc(r.note ?? "");
      const who = r.contributorName
        ? `${esc(r.contributorName)} (${esc(r.contributorAddress ?? "")})`
        : "";
      return `<tr><td>${esc(r.ts)}</td><td>${esc(r.kind)}</td><td>${flow}</td><td>${who}</td><td>${txs}</td></tr>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>TukangBayar — Receipts</title>
<style>body{font-family:system-ui,sans-serif;margin:2rem;max-width:64rem}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #ccc;padding:.4rem .6rem;text-align:left}
</style></head><body>
<h1>TukangBayar — public receipts</h1>
<p>Every conversion and contributor payment, verifiable on Celoscan.
All transactions carry the Loops House ERC-8021 attribution tag.</p>
<table><thead><tr><th>Time (UTC)</th><th>Kind</th><th>Flow</th><th>Contributor</th><th>Transactions</th></tr></thead>
<tbody>${rows || '<tr><td colspan="5">No receipts yet.</td></tr>'}</tbody></table>
</body></html>`;
}

/** Serve the receipts page (default port 8787). */
export function serveReceipts(port = 8787): Server {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(renderReceiptsHtml(readReceipts()));
  });
  server.listen(port);
  return server;
}
