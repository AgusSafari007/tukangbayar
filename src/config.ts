/**
 * TukangBayar — central configuration and constants.
 *
 * All values below were verified against official sources on 2026-11-30
 * (docs.celo.org, Textile address book, Loops House playground inspection).
 * Secrets never live in this file: the agent private key is read from the
 * secrets JSON outside the repo (see loadAgentSigner).
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { JsonRpcProvider, Wallet } from "ethers";

/** Celo mainnet. The hackathon counts mainnet activity only. */
export const CELO_CHAIN_ID = 42220;
export const CELO_RPC_URL = process.env.CELO_RPC_URL ?? "https://forno.celo.org";
export const CELOSCAN_TX = "https://celoscan.io/tx/";

/**
 * Loops House ERC-8021 attribution tag issued to this entry.
 * Every transaction that should count must carry this code in its suffix.
 */
export const TAG_CODE = "celo_9658f5296f47";

/** ERC-8004 Identity Registry on Celo mainnet. */
export const ERC8004_IDENTITY_REGISTRY =
  "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432";

/** Textile FX address book (Celo 42220). */
export const USDT_ADDRESS = "0x48065fbBE25f71C9282ddf5e1cD6D6A887483D5e"; // 6 decimals
export const USDT_DECIMALS = 6;
export const IDRX_ADDRESS = "0x18Bc5bcC660cf2B9cE3cd51a404aFe1a0cBD3C22"; // 2 decimals
export const IDRX_DECIMALS = 2;
export const TEXTILE_LIMIT_ORDER_REACTOR =
  "0xa9AA0a64769cBed4d3B1Ceb4Df01CdE915C235b3";
export const PERMIT2_ADDRESS = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

/** Textile FX v2 API. */
export const TEXTILE_API_BASE =
  process.env.TEXTILE_API_BASE ?? "https://api.textilecredit.com/v2";
export const TEXTILE_API_KEY = process.env.TEXTILE_API_KEY ?? "";
/** Textile quotes scale rates by 1e27 (RAY). */
export const RAY = 10n ** 27n;

/** Default secrets location (outside the repo, mode 600, folder 700). */
export const AGENT_SECRETS_PATH =
  process.env.AGENT_SECRETS_PATH ??
  join(homedir(), "workspace/hackathons/loops-celo/secrets/agent-wallet.json");

export interface AgentSecrets {
  address: string;
  privateKey: string;
}

/** Read the agent secrets file. Throws with a clear message when missing. */
export function loadAgentSecrets(): AgentSecrets {
  let raw: string;
  try {
    raw = readFileSync(AGENT_SECRETS_PATH, "utf8");
  } catch {
    throw new Error(
      `Agent secrets file not found at ${AGENT_SECRETS_PATH}. ` +
        `Create it with: npm run wallet:create`,
    );
  }
  const parsed = JSON.parse(raw) as AgentSecrets;
  if (!parsed.address || !parsed.privateKey) {
    throw new Error("Agent secrets file is malformed (needs address + privateKey).");
  }
  return parsed;
}

/** Public agent address (no key material touched beyond the address field). */
export function agentAddress(): string {
  return loadAgentSecrets().address;
}

/** An ethers Wallet for the agent, optionally connected to a provider. */
export function loadAgentSigner(provider?: JsonRpcProvider): Wallet {
  const { privateKey } = loadAgentSecrets();
  const wallet = new Wallet(privateKey);
  return provider ? wallet.connect(provider) : wallet;
}

export function celoProvider(): JsonRpcProvider {
  return new JsonRpcProvider(CELO_RPC_URL, CELO_CHAIN_ID);
}

/** Risk-gate limits (human units unless noted). See src/risk.ts. */
export interface RiskConfig {
  maxJobUsdt: number;
  dailyCapUsdt: number;
  targetIdrxPerUsdt: number;
  maxRateDeviationBps: number;
  killSwitch: boolean;
}

export function riskConfigFromEnv(): RiskConfig {
  return {
    maxJobUsdt: Number(process.env.MAX_JOB_USDT ?? "25"),
    dailyCapUsdt: Number(process.env.DAILY_CAP_USDT ?? "100"),
    targetIdrxPerUsdt: Number(process.env.TARGET_IDRX_PER_USDT ?? "16000"),
    maxRateDeviationBps: Number(process.env.MAX_RATE_DEVIATION_BPS ?? "100"),
    killSwitch: process.env.AGENT_KILL_SWITCH === "1",
  };
}
