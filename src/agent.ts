/**
 * TukangBayar agent loop — sense → think → gate → act.
 *
 * A job = a named Indonesian contributor is owed payment for real work.
 * The agent holds USD₮ (received from the job's payer), converts it to
 * IDRX through Textile FX ONLY when the rate meets the operator target,
 * and pays the contributor in IDRX. Every transaction carries the
 * ERC-8021 attribution tag; every completed job lands in the receipts log.
 */
import { Contract, formatUnits, parseUnits, type Wallet } from "ethers";
import {
  IDRX_ADDRESS,
  IDRX_DECIMALS,
  USDT_ADDRESS,
  USDT_DECIMALS,
  type RiskConfig,
} from "./config.js";
import { appendTag } from "./tag.js";
import { TextileFxClient, rateRayToNumber } from "./textile.js";
import { RiskGate } from "./risk.js";
import { appendReceipt } from "./receipts.js";

export interface Job {
  id: string;
  /** Address that funded the job in USD₮. */
  payer: string;
  contributorName: string;
  contributorAddress: string;
  /** Human USD₮ amount to convert and pay out. */
  usdtAmount: number;
  memo?: string;
}

export interface StepLog {
  step: "sense" | "think" | "gate" | "act";
  detail: string;
}

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
  "function allowance(address owner, address spender) view returns (uint256)",
] as const;

export class TukangBayarAgent {
  private readonly textile = new TextileFxClient();
  private readonly gate: RiskGate;

  constructor(
    private readonly signer: Wallet,
    riskCfg: RiskConfig,
  ) {
    this.gate = new RiskGate(riskCfg);
  }

  /**
   * Run one job through the loop. With dryRun=true the loop stops after
   * the gate (no transactions are built or sent).
   */
  async runJob(job: Job, opts: { dryRun?: boolean } = {}): Promise<StepLog[]> {
    const log: StepLog[] = [];
    const dryRun = opts.dryRun ?? true;

    // ── SENSE ────────────────────────────────────────────────────────────
    const usdt = new Contract(USDT_ADDRESS, ERC20_ABI, this.signer);
    const balanceRaw = (await usdt.balanceOf(this.signer.address)) as bigint;
    const balance = Number(formatUnits(balanceRaw, USDT_DECIMALS));
    const amountAtomic = parseUnits(String(job.usdtAmount), USDT_DECIMALS).toString();
    const preview = await this.textile.preview({
      chainId: 42220,
      tokenIn: USDT_ADDRESS,
      tokenOut: IDRX_ADDRESS,
      amountIn: amountAtomic,
      taker: this.signer.address,
    });
    log.push({
      step: "sense",
      detail:
        `job ${job.id}: pay ${job.contributorName} ${job.usdtAmount} USD₮ worth of IDRX; ` +
        `agent USD₮ balance ${balance}; preview rateRay ${preview.rateRay} (expires ${preview.expiresAt})`,
    });
    if (balance < job.usdtAmount) {
      log.push({ step: "sense", detail: "insufficient USD₮ balance — job cannot be acted on" });
      return log;
    }

    // ── THINK ────────────────────────────────────────────────────────────
    const rate = rateRayToNumber(preview.rateRay); // IDRX per 1 USD₮
    const expectedIdrx = job.usdtAmount * rate;
    log.push({
      step: "think",
      detail: `expected output ≈ ${expectedIdrx.toFixed(2)} IDRX at ${rate.toFixed(2)} IDRX/USD₮`,
    });

    // ── GATE ─────────────────────────────────────────────────────────────
    const decision = this.gate.evaluate({
      jobUsdt: job.usdtAmount,
      rateIdrxPerUsdt: rate,
    });
    log.push({
      step: "gate",
      detail: decision.allow
        ? "risk gate: ALLOW"
        : `risk gate: BLOCK — ${decision.reasons.join("; ")}`,
    });
    if (!decision.allow || dryRun) {
      if (dryRun && decision.allow) log.push({ step: "act", detail: "dry run — no transactions sent" });
      return log;
    }

    // ── ACT ──────────────────────────────────────────────────────────────
    // 1) Firm quote. Keyless path: we tag the swap tx ourselves.
    //    API-key path: Textile embeds attribution via builderCodes instead.
    const firm = await this.textile.requestQuote(
      {
        chainId: 42220,
        tokenIn: USDT_ADDRESS,
        tokenOut: IDRX_ADDRESS,
        amountIn: amountAtomic,
        taker: this.signer.address,
      },
      {},
    ).catch((e: Error) => {
      throw new Error(
        `Firm RFQ failed (configure TEXTILE_API_KEY or wire takerProof signing): ${e.message}`,
      );
    });
    const firmRate = rateRayToNumber(firm.quote.rateRay);
    const firmDecision = this.gate.evaluate({
      jobUsdt: job.usdtAmount,
      rateIdrxPerUsdt: firmRate,
      previewRateIdrxPerUsdt: rate,
    });
    if (!firmDecision.allow) {
      log.push({ step: "act", detail: `aborted at firm quote — ${firmDecision.reasons.join("; ")}` });
      return log;
    }

    const txHashes: string[] = [];
    const usingApiKey = Boolean(process.env.TEXTILE_API_KEY);
    const maybeTag = (data: string) => (usingApiKey ? data : appendTag(data));

    // 2) Approval (if Textile returned one), then the swap itself.
    if (firm.transactions.approval) {
      const a = firm.transactions.approval;
      const tx = await this.signer.sendTransaction({
        to: a.to,
        data: maybeTag(a.data),
        value: a.value ? BigInt(a.value) : 0n,
      });
      await tx.wait();
      txHashes.push(tx.hash);
    }
    const swap = firm.transactions.swap;
    const swapTx = await this.signer.sendTransaction({
      to: swap.to,
      data: maybeTag(swap.data),
      value: swap.value ? BigInt(swap.value) : 0n,
    });
    await swapTx.wait();
    txHashes.push(swapTx.hash);
    await this.textile.submit(firm.rfqId, firm.claimToken, txHashes);

    // 3) Pay the contributor in IDRX (tagged ERC-20 transfer).
    const idrx = new Contract(IDRX_ADDRESS, ERC20_ABI, this.signer);
    const idrxBalanceRaw = (await idrx.balanceOf(this.signer.address)) as bigint;
    const payRaw = parseUnits(expectedIdrx.toFixed(IDRX_DECIMALS), IDRX_DECIMALS);
    const payAmount = payRaw > idrxBalanceRaw ? idrxBalanceRaw : payRaw;
    const transferData = appendTag(
      idrx.interface.encodeFunctionData("transfer", [job.contributorAddress, payAmount]),
    );
    const payTx = await this.signer.sendTransaction({ to: IDRX_ADDRESS, data: transferData });
    await payTx.wait();
    txHashes.push(payTx.hash);

    this.gate.recordConversion(job.usdtAmount);
    appendReceipt({
      ts: new Date().toISOString(),
      kind: "conversion+payment",
      jobId: job.id,
      payer: job.payer,
      contributorName: job.contributorName,
      contributorAddress: job.contributorAddress,
      usdtIn: String(job.usdtAmount),
      idrxOut: formatUnits(payAmount, IDRX_DECIMALS),
      rateIdrxPerUsdt: firmRate,
      txHashes,
      note: job.memo,
    });
    log.push({
      step: "act",
      detail: `converted at ${firmRate.toFixed(2)} IDRX/USD₮ and paid ${formatUnits(payAmount, IDRX_DECIMALS)} IDRX to ${job.contributorName}; txs: ${txHashes.join(", ")}`,
    });
    return log;
  }
}
