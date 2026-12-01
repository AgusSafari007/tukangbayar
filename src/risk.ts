/**
 * Risk gate — Horizon-Agent-style hard limits, enforced in code before the
 * agent is allowed to act. Every check returns explicit reasons; a single
 * failed check blocks the action. State (daily totals) persists to a small
 * JSON file under runtime/ so restarts cannot reset the daily cap.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RiskConfig } from "./config.js";

const RUNTIME_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "runtime");
const STATE_PATH = join(RUNTIME_DIR, "risk-state.json");

interface RiskState {
  day: string; // YYYY-MM-DD (UTC)
  convertedUsdt: number; // human units converted today
  jobsActed: number;
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function loadState(): RiskState {
  const fresh: RiskState = { day: todayUtc(), convertedUsdt: 0, jobsActed: 0 };
  try {
    if (!existsSync(STATE_PATH)) return fresh;
    const s = JSON.parse(readFileSync(STATE_PATH, "utf8")) as RiskState;
    return s.day === todayUtc() ? s : fresh;
  } catch {
    return fresh;
  }
}

function saveState(s: RiskState): void {
  mkdirSync(RUNTIME_DIR, { recursive: true });
  writeFileSync(STATE_PATH, JSON.stringify(s, null, 2) + "\n");
}

export interface GateInput {
  /** Job size in human USD₮. */
  jobUsdt: number;
  /** Firm/preview rate: IDRX received per 1 USD₮ (human units). */
  rateIdrxPerUsdt: number;
  /** Optional second rate (preview) to check firm-quote deviation against. */
  previewRateIdrxPerUsdt?: number;
}

export interface GateDecision {
  allow: boolean;
  reasons: string[];
}

export class RiskGate {
  private state: RiskState;

  constructor(private readonly cfg: RiskConfig) {
    this.state = loadState();
  }

  /** Evaluate all hard limits for a prospective conversion. Pure check. */
  evaluate(input: GateInput): GateDecision {
    const reasons: string[] = [];
    if (this.cfg.killSwitch) reasons.push("kill switch is ON (AGENT_KILL_SWITCH=1)");
    if (input.jobUsdt <= 0) reasons.push("job amount must be positive");
    if (input.jobUsdt > this.cfg.maxJobUsdt) {
      reasons.push(
        `job ${input.jobUsdt} USD₮ exceeds per-job cap ${this.cfg.maxJobUsdt} USD₮`,
      );
    }
    if (this.state.convertedUsdt + input.jobUsdt > this.cfg.dailyCapUsdt) {
      reasons.push(
        `daily cap would be exceeded (${this.state.convertedUsdt} + ${input.jobUsdt} > ${this.cfg.dailyCapUsdt} USD₮)`,
      );
    }
    if (input.rateIdrxPerUsdt < this.cfg.targetIdrxPerUsdt) {
      reasons.push(
        `rate ${input.rateIdrxPerUsdt} IDRX/USD₮ below target ${this.cfg.targetIdrxPerUsdt}`,
      );
    }
    if (input.previewRateIdrxPerUsdt && input.previewRateIdrxPerUsdt > 0) {
      const devBps = Math.abs(
        (input.rateIdrxPerUsdt - input.previewRateIdrxPerUsdt) /
          input.previewRateIdrxPerUsdt,
      ) * 10_000;
      if (devBps > this.cfg.maxRateDeviationBps) {
        reasons.push(
          `firm rate deviates ${devBps.toFixed(1)} bps from preview (max ${this.cfg.maxRateDeviationBps})`,
        );
      }
    }
    return { allow: reasons.length === 0, reasons };
  }

  /** Record a completed conversion against the daily totals. */
  recordConversion(jobUsdt: number): void {
    this.state.convertedUsdt += jobUsdt;
    this.state.jobsActed += 1;
    saveState(this.state);
  }

  snapshot(): RiskState & { config: RiskConfig } {
    return { ...this.state, config: this.cfg };
  }
}
