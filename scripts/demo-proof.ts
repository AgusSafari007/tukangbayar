/**
 * Tahap 2(d) + tahap bukti — end-to-end product loop on Celo mainnet:
 * job USD₮ in → Textile FX firm quote (keyless, TakerControl EIP-712
 * takerProof) → approval + swap (tagged) → pay the named external
 * contributor in IDRX (tagged transfer) → receipt.
 *
 * Default mode is PROBE: preview, risk gate, firm quote and per-leg gas
 * estimates are produced, but NOTHING is broadcast. Broadcasting requires
 * BOTH `--send` and env CONFIRM_MAINNET_SEND=1, and even then the script
 * refuses to send anything when the planned total gas cost of all legs
 * exceeds the agent CELO balance (fail-closed, like scripts/register.ts).
 *
 * All sends use the legacy (type-0) fee pattern proven by the ERC-8004
 * registration: gasPrice = ceil(network gasPrice * 1.1), explicit gasLimit.
 *
 * Recipient is fixed by STATUS.md (Tahap bukti, track Corridors):
 * hayyu 0xD32d9367abc05743738B6efa07e0AA62581D9fEa — the IDRX payment MUST
 * end there, paid from the IDRX this swap settles.
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Contract,
  Interface,
  formatEther,
  formatUnits,
  hexlify,
  parseUnits,
  randomBytes,
  type JsonRpcProvider,
} from "ethers";
import {
  IDRX_ADDRESS,
  IDRX_DECIMALS,
  TEXTILE_API_BASE,
  TEXTILE_LIMIT_ORDER_REACTOR,
  USDT_ADDRESS,
  USDT_DECIMALS,
  celoProvider,
  loadAgentSigner,
  riskConfigFromEnv,
} from "../src/config.js";
import { appendTag, hasTag } from "../src/tag.js";
import { RiskGate } from "../src/risk.js";
import { appendReceipt, readReceipts, renderReceiptsHtml } from "../src/receipts.js";

const RUNTIME_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "runtime");

/** Named external contributor for the proof payment (STATUS.md). */
const CONTRIBUTOR_NAME = "hayyu";
const CONTRIBUTOR_ADDRESS = "0xD32d9367abc05743738B6efa07e0AA62581D9fEa";
/** The demo job: exactly the USD₮ the user forwarded from the faucet claim. */
const JOB_USDT = 0.09;
const JOB_ID = "demo-2026-12-01-hayyu";

const ERC20 = new Interface([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function transfer(address to, uint256 amount) returns (bool)",
]);

interface QuoteData {
  sellAmount: string;
  buyAmount: string;
  feeAmount: string;
  takerPays: string;
  rateRay: string;
  expiresAt?: string;
  reactor?: string;
}

interface FirmResult {
  rfqId: string;
  claimToken: string;
  status: string;
  quote: QuoteData;
  transactions: {
    approval?: { to: string; data: string; value?: string };
    swap: { to: string; data: string; value?: string };
  };
}

interface Leg {
  leg: string;
  gas: bigint | null;
  note: string;
}

/** Human rate (buy-token per 1 sell-token) from raw amounts + decimals. */
function humanRate(q: { sellAmount: string; buyAmount: string }): number {
  const sell = Number(q.sellAmount) / 10 ** USDT_DECIMALS;
  const buy = Number(q.buyAmount) / 10 ** IDRX_DECIMALS;
  return buy / sell;
}

async function textile<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(`${TEXTILE_API_BASE}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(75_000),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Textile ${path}: HTTP ${res.status}, non-JSON body: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new Error(`Textile ${path}: HTTP ${res.status} ${text.slice(0, 400)}`);
  }
  return json as T;
}

/**
 * Estimate the three loop legs at the legacy fee. The swap leg is only
 * estimable once a firm quote exists AND the approval has landed (the
 * reactor pulls USD₮ via allowance), so pre-approval it reports null.
 */
async function estimateLegs(
  provider: JsonRpcProvider,
  me: string,
  reactor: string,
  takerPays: bigint,
  swapTx: { to: string; data: string } | null,
  approvalDataOverride?: string,
): Promise<{ legs: Leg[]; fee: bigint; networkGasPrice: bigint; approvalData: string | null }> {
  const feeData = await provider.getFeeData();
  const networkGasPrice = feeData.gasPrice ?? 0n;
  const fee = (networkGasPrice * 11n + 9n) / 10n; // ceil(*1.1)
  const usdt = new Contract(USDT_ADDRESS, ERC20, provider);
  const allowance = (await usdt.allowance(me, reactor)) as bigint;
  const legs: Leg[] = [];

  let approvalData: string | null = null;
  if (allowance < takerPays) {
    approvalData =
      approvalDataOverride ?? ERC20.encodeFunctionData("approve", [reactor, takerPays]);
    try {
      const gas = await provider.estimateGas({ from: me, to: USDT_ADDRESS, data: approvalData });
      legs.push({ leg: "approval (USD₮ -> reactor)", gas, note: "exact eth_estimateGas" });
    } catch (e) {
      legs.push({ leg: "approval (USD₮ -> reactor)", gas: null, note: `estimate failed: ${(e as Error).message.slice(0, 160)}` });
    }
  } else {
    legs.push({ leg: "approval (USD₮ -> reactor)", gas: 0n, note: `standing allowance ${allowance} covers takerPays` });
  }

  if (swapTx) {
    try {
      const gas = await provider.estimateGas({ from: me, to: swapTx.to, data: appendTag(swapTx.data), value: 0n });
      legs.push({ leg: "swap (Textile reactor execute, tagged)", gas, note: "exact eth_estimateGas" });
    } catch (e) {
      legs.push({
        leg: "swap (Textile reactor execute, tagged)",
        gas: null,
        note: `not estimable before the approval lands (reactor pulls USD₮ via allowance): ${(e as Error).message.slice(0, 160)}`,
      });
    }
  } else {
    legs.push({ leg: "swap (Textile reactor execute, tagged)", gas: null, note: "no firm quote — leg not estimable" });
  }

  // Payment leg: IDRX transfer of 0 (legal on a zero balance) and a
  // same-shape USD₮ proxy transfer of 1 raw unit to the same recipient
  // (a real cold-slot write); take the max of the two exact estimates.
  let payGas: bigint | null = null;
  const payNotes: string[] = [];
  try {
    payGas = await provider.estimateGas({
      from: me,
      to: IDRX_ADDRESS,
      data: appendTag(ERC20.encodeFunctionData("transfer", [CONTRIBUTOR_ADDRESS, 0n])),
    });
    payNotes.push("IDRX transfer(0) exact estimate");
  } catch (e) {
    payNotes.push(`IDRX transfer(0) estimate failed: ${(e as Error).message.slice(0, 120)}`);
  }
  try {
    const proxy = await provider.estimateGas({
      from: me,
      to: USDT_ADDRESS,
      data: appendTag(ERC20.encodeFunctionData("transfer", [CONTRIBUTOR_ADDRESS, 1n])),
    });
    payGas = payGas === null || proxy > payGas ? proxy : payGas;
    payNotes.push("USD₮ proxy transfer(1 raw) exact estimate");
  } catch (e) {
    payNotes.push(`USD₮ proxy estimate failed: ${(e as Error).message.slice(0, 120)}`);
  }
  legs.push({ leg: "payment (IDRX transfer to hayyu, tagged)", gas: payGas, note: payNotes.join("; ") });

  return { legs, fee, networkGasPrice, approvalData };
}

function gasReport(
  legs: Leg[],
  fee: bigint,
  networkGasPrice: bigint,
  celoBalance: bigint,
): Record<string, unknown> {
  const knownGas = legs.reduce((a, l) => a + (l.gas ?? 0n), 0n);
  return {
    networkGasPriceWei: networkGasPrice.toString(),
    legacyFeeWei: fee.toString(),
    legs: legs.map((l) => ({
      leg: l.leg,
      gas: l.gas?.toString() ?? null,
      costCelo: l.gas === null ? null : formatEther(l.gas * fee),
      note: l.note,
    })),
    knownGasTotal: knownGas.toString(),
    knownCostCelo: formatEther(knownGas * fee),
    agentCeloBalance: formatEther(celoBalance),
  };
}

function printLegs(legs: Leg[], fee: bigint, networkGasPrice: bigint, celoBalance: bigint): void {
  for (const l of legs) {
    console.log(
      `== gas == ${l.leg}: ${l.gas === null ? "n/a" : l.gas.toString()} gas` +
        `${l.gas === null ? "" : ` = ${formatEther(l.gas * fee)} CELO`} — ${l.note}`,
    );
  }
  const known = legs.reduce((a, l) => a + (l.gas ?? 0n), 0n) * fee;
  console.log(
    `== gas == fee ${formatEther(fee)} CELO/gas (network ${formatEther(networkGasPrice)} * 1.1); ` +
      `known legs total ${formatEther(known)} CELO vs balance ${formatEther(celoBalance)} CELO`,
  );
}

async function main(): Promise<void> {
  const send = process.argv.includes("--send");
  if (send && process.env.CONFIRM_MAINNET_SEND !== "1") {
    throw new Error("Refusing to send: set CONFIRM_MAINNET_SEND=1 to broadcast on mainnet.");
  }
  const provider = celoProvider();
  const signer = loadAgentSigner(provider);
  const me = signer.address;
  const gate = new RiskGate(riskConfigFromEnv());
  const report: Record<string, unknown> = { mode: send ? "send" : "probe", agent: me };
  const save = () =>
    writeFileSync(join(RUNTIME_DIR, "demo-probe-2026-12-01.json"), JSON.stringify(report, null, 2) + "\n");

  // ── Snapshot ──────────────────────────────────────────────────────────
  const usdt = new Contract(USDT_ADDRESS, ERC20, provider);
  const idrx = new Contract(IDRX_ADDRESS, ERC20, provider);
  const celoBefore = await provider.getBalance(me);
  const usdtBefore = (await usdt.balanceOf(me)) as bigint;
  const idrxBefore = (await idrx.balanceOf(me)) as bigint;
  const hayyuIdrxBefore = (await idrx.balanceOf(CONTRIBUTOR_ADDRESS)) as bigint;
  report.balancesBefore = {
    celo: formatEther(celoBefore),
    usdt: formatUnits(usdtBefore, USDT_DECIMALS),
    idrx: formatUnits(idrxBefore, IDRX_DECIMALS),
    hayyuIdrx: formatUnits(hayyuIdrxBefore, IDRX_DECIMALS),
  };
  console.log("== balances before ==", JSON.stringify(report.balancesBefore));
  if (usdtBefore < parseUnits(String(JOB_USDT), USDT_DECIMALS)) {
    throw new Error(`Agent USD₮ balance below job size ${JOB_USDT} — cannot run the loop.`);
  }

  // ── Preview (indicative) ──────────────────────────────────────────────
  const sellAmount = parseUnits(String(JOB_USDT), USDT_DECIMALS).toString();
  const previewRes = await textile<{ data: QuoteData }>("/rfq/preview", {
    method: "POST",
    body: JSON.stringify({
      chainId: 42220,
      sellToken: USDT_ADDRESS,
      buyToken: IDRX_ADDRESS,
      sellAmount,
      taker: me,
    }),
  });
  const preview = previewRes.data;
  const previewRate = humanRate(preview);
  report.preview = { ...preview, humanRateIdrxPerUsdt: previewRate };
  console.log(
    `== preview == ${JOB_USDT} USD₮ -> ${formatUnits(BigInt(preview.buyAmount), IDRX_DECIMALS)} IDRX ` +
      `@ ${previewRate.toFixed(2)} IDRX/USD₮ (fee ${preview.feeAmount} raw IDRX, rateRay ${preview.rateRay})`,
  );

  // ── Risk gate on the preview rate ─────────────────────────────────────
  const gatePreview = gate.evaluate({ jobUsdt: JOB_USDT, rateIdrxPerUsdt: previewRate });
  report.gatePreview = gatePreview;
  console.log(`== gate (preview) == ${gatePreview.allow ? "ALLOW" : "BLOCK: " + gatePreview.reasons.join("; ")}`);
  if (!gatePreview.allow) {
    report.outcome = "blocked_by_risk_gate_preview";
    save();
    return;
  }

  // ── Firm quote (keyless: TakerControl EIP-712 takerProof) ────────────
  const nonce = hexlify(randomBytes(32));
  const issuedAt = Date.now();
  const signature = await signer.signTypedData(
    { name: "Textile Taker Control", version: "1", chainId: 42220 },
    {
      TakerControl: [
        { name: "taker", type: "address" },
        { name: "chainId", type: "uint256" },
        { name: "nonce", type: "bytes32" },
        { name: "issuedAt", type: "uint256" },
      ],
    },
    { taker: me, chainId: 42220, nonce, issuedAt },
  );
  let firm: FirmResult | null = null;
  try {
    const firmRes = await textile<{ data: FirmResult }>("/rfq/request", {
      method: "POST",
      body: JSON.stringify({
        chainId: 42220,
        sellToken: USDT_ADDRESS,
        buyToken: IDRX_ADDRESS,
        sellAmount,
        taker: me,
        takerProof: { nonce, issuedAt, signature },
      }),
    });
    firm = firmRes.data;
  } catch (e) {
    // Hard external constraint (e.g. the corridor's RFQ minimum): record
    // it, still quantify the gas legs against the address-book reactor,
    // and stop — nothing can be broadcast without a firm quote.
    report.firmRequestError = (e as Error).message;
    console.log(`== firm quote == FAILED: ${(e as Error).message}`);
    const { legs, fee, networkGasPrice } = await estimateLegs(
      provider,
      me,
      TEXTILE_LIMIT_ORDER_REACTOR,
      BigInt(sellAmount),
      null,
    );
    report.gasPlan = gasReport(legs, fee, networkGasPrice, celoBefore);
    printLegs(legs, fee, networkGasPrice, celoBefore);
    report.outcome = "blocked_firm_quote_unavailable";
    save();
    console.log(`== outcome == ${report.outcome} (nothing broadcast)`);
    return;
  }
  if (firm.status !== "quoted" || !firm.transactions?.swap) {
    report.firm = firm as unknown as Record<string, unknown>;
    report.outcome = `no_firm_quote (status=${firm.status})`;
    save();
    console.log(`== firm quote == NO QUOTE (status=${firm.status})`);
    return;
  }
  const firmRate = humanRate(firm.quote);
  report.firm = {
    rfqId: firm.rfqId,
    status: firm.status,
    quote: firm.quote,
    humanRateIdrxPerUsdt: firmRate,
    hasApprovalTx: Boolean(firm.transactions.approval),
    swapTo: firm.transactions.swap.to,
  };
  console.log(
    `== firm quote == rfq ${firm.rfqId}: takerPays ${firm.quote.takerPays} raw USD₮, ` +
      `buyAmount ${firm.quote.buyAmount} raw IDRX (${formatUnits(BigInt(firm.quote.buyAmount), IDRX_DECIMALS)} IDRX) ` +
      `@ ${firmRate.toFixed(2)} IDRX/USD₮, reactor ${firm.quote.reactor}, expires ${firm.quote.expiresAt}`,
  );

  // ── Risk gate on the firm rate (incl. deviation vs preview) ──────────
  const gateFirm = gate.evaluate({
    jobUsdt: JOB_USDT,
    rateIdrxPerUsdt: firmRate,
    previewRateIdrxPerUsdt: previewRate,
  });
  report.gateFirm = gateFirm;
  console.log(`== gate (firm) == ${gateFirm.allow ? "ALLOW" : "BLOCK: " + gateFirm.reasons.join("; ")}`);
  if (!gateFirm.allow) {
    report.outcome = "blocked_by_risk_gate_firm";
    save();
    return;
  }

  // ── Gas plan (legacy type-0, fee = ceil(gasPrice * 1.1)) ─────────────
  const reactor = firm.quote.reactor ?? firm.transactions.swap.to;
  const { legs, fee, networkGasPrice, approvalData } = await estimateLegs(
    provider,
    me,
    reactor,
    BigInt(firm.quote.takerPays),
    firm.transactions.swap,
    firm.transactions.approval?.data,
  );
  report.gasPlan = gasReport(legs, fee, networkGasPrice, celoBefore);
  printLegs(legs, fee, networkGasPrice, celoBefore);

  const knownCost = legs.reduce((a, l) => a + (l.gas ?? 0n), 0n) * fee;
  const swapUnknown = legs[1].gas === null;
  const affordable = !swapUnknown && knownCost <= celoBefore;
  if (!send) {
    report.outcome = swapUnknown
      ? "probe_complete_swap_gas_unestimable_pre_approval"
      : affordable
        ? "probe_complete_affordable"
        : "probe_complete_insufficient_celo_for_gas";
    save();
    console.log(`== outcome == ${report.outcome} (probe — nothing broadcast)`);
    return;
  }
  if (!affordable) {
    report.outcome = "blocked_insufficient_celo_for_gas";
    save();
    console.log("== outcome == BLOCKED: planned gas cost exceeds agent CELO balance — nothing broadcast.");
    return;
  }

  // ── EXECUTE (only reachable when fully estimable + affordable) ───────
  const txHashes: string[] = [];
  const sendLegacy = async (to: string, data: string, gasLimit: bigint) => {
    const tx = await signer.sendTransaction({ to, data, value: 0n, type: 0, gasPrice: fee, gasLimit });
    const rc = await tx.wait();
    if (!rc || rc.status !== 1) throw new Error(`tx ${tx.hash} failed (status ${rc?.status})`);
    txHashes.push(tx.hash);
    return tx.hash;
  };
  if (approvalData) {
    const gas = legs[0].gas as bigint;
    console.log(`== send == approval ${await sendLegacy(USDT_ADDRESS, approvalData, (gas * 12n) / 10n)}`);
  }
  const taggedSwapData = appendTag(firm.transactions.swap.data);
  console.log(`== send == swap ${await sendLegacy(firm.transactions.swap.to, taggedSwapData, ((legs[1].gas as bigint) * 12n) / 10n)}`);
  const submitRes = await textile(`/rfq/${firm.rfqId}/submit`, {
    method: "POST",
    headers: { "x-rfq-claim": firm.claimToken },
    body: JSON.stringify({ txHashes }),
  }).catch((e: Error) => ({ submitError: e.message }));
  report.submit = submitRes;

  // Wait for the IDRX to land, then pay the contributor from it.
  let idrxAfterSwap = idrxBefore;
  for (let i = 0; i < 15; i++) {
    idrxAfterSwap = (await idrx.balanceOf(me)) as bigint;
    if (idrxAfterSwap > idrxBefore) break;
    await new Promise((r) => setTimeout(r, 4000));
  }
  const received = idrxAfterSwap - idrxBefore;
  if (received <= 0n) throw new Error("Swap tx confirmed but no IDRX arrived — refusing to pay from other funds.");
  const expected = BigInt(firm.quote.buyAmount);
  const payAmount = received < expected ? received : expected;
  const payData = appendTag(ERC20.encodeFunctionData("transfer", [CONTRIBUTOR_ADDRESS, payAmount]));
  if (!hasTag(payData)) throw new Error("internal: payment calldata lost its tag");
  console.log(`== send == payment ${await sendLegacy(IDRX_ADDRESS, payData, ((legs[2].gas as bigint) * 12n) / 10n)}`);

  gate.recordConversion(JOB_USDT);
  appendReceipt({
    ts: new Date().toISOString(),
    kind: "conversion+payment",
    jobId: JOB_ID,
    payer: me,
    contributorName: CONTRIBUTOR_NAME,
    contributorAddress: CONTRIBUTOR_ADDRESS,
    usdtIn: String(JOB_USDT),
    idrxOut: formatUnits(payAmount, IDRX_DECIMALS),
    rateIdrxPerUsdt: firmRate,
    txHashes,
    note: `Textile FX RFQ ${firm.rfqId}; demo proof payment (Tahap 2d)`,
  });
  writeFileSync(join(RUNTIME_DIR, "receipts.html"), renderReceiptsHtml(readReceipts()));
  report.outcome = "executed";
  report.txHashes = txHashes;
  report.paidIdrx = formatUnits(payAmount, IDRX_DECIMALS);
  save();
  console.log(`== outcome == executed; paid ${report.paidIdrx} IDRX to ${CONTRIBUTOR_NAME}; txs ${txHashes.join(", ")}`);
}

main().catch((e: Error) => {
  console.error(`ERROR: ${e.message}`);
  process.exit(1);
});
