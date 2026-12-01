/**
 * Textile FX v2 client (RFQ flow) — USD₮ → IDRX on Celo (42220).
 *
 * Flow (per official docs, verified 2026-11-30):
 *   GET  /rfq/levels?chainId=42220          — indicative levels (no auth)
 *   POST /rfq/preview                       — indicative quote (no auth)
 *   POST /rfq/request                       — firm quote; auth = Bearer API
 *                                             key OR `takerProof` wallet
 *                                             signature. Response carries
 *                                             rfqId, claimToken (shown ONCE),
 *                                             quote{...rateRay} and ready-to-
 *                                             sign transactions{approval, swap}.
 *   POST /rfq/{id}/submit                   — submit signed txs (X-Rfq-Claim)
 *   GET  /rfq/{id}                          — status (X-Rfq-Claim)
 *
 * Amounts are atomic-unit strings; rates are scaled by 1e27 (RAY).
 * Attribution: when the API-key path is used we pass the Loops tag via
 * Textile `builderCodes`; on the keyless path the caller appends the
 * ERC-8021 suffix itself. NEVER both — indexers read only the last tag.
 */
import { RAY, TAG_CODE, TEXTILE_API_BASE, TEXTILE_API_KEY } from "./config.js";

export interface RfqQuote {
  takerPays: string; // atomic units of tokenIn the taker pays
  takerReceives?: string; // atomic units of tokenOut, when provided
  reactor: string;
  expiresAt: string; // ISO timestamp
  rateRay: string; // tokenOut per tokenIn, scaled by 1e27 (decimal-adjusted by API)
}

export interface RfqTransactions {
  approval?: { to: string; data: string; value?: string };
  swap: { to: string; data: string; value?: string };
}

export interface RfqRequestResult {
  rfqId: string;
  claimToken: string;
  quote: RfqQuote;
  transactions: RfqTransactions;
}

export interface RfqStatus {
  rfqId: string;
  status: string;
  settlementTxHash?: string;
  [k: string]: unknown;
}

export interface QuoteParams {
  chainId: number;
  tokenIn: string;
  tokenOut: string;
  /** Atomic-unit string of tokenIn to sell. */
  amountIn: string;
  taker: string;
}

const TIMEOUT_MS = 75_000;

async function http<T>(
  path: string,
  init: RequestInit & { claimToken?: string; auth?: boolean } = {},
): Promise<T> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(init.headers as Record<string, string> | undefined),
  };
  if (init.auth && TEXTILE_API_KEY) headers.authorization = `Bearer ${TEXTILE_API_KEY}`;
  if (init.claimToken) headers["x-rfq-claim"] = init.claimToken;
  const res = await fetch(`${TEXTILE_API_BASE}${path}`, {
    ...init,
    headers,
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Textile ${path} failed: HTTP ${res.status} ${body.slice(0, 300)}`);
  }
  return (await res.json()) as T;
}

export class TextileFxClient {
  /** Indicative liquidity levels for a chain. */
  async getLevels(chainId: number): Promise<unknown> {
    return http(`/rfq/levels?chainId=${chainId}`);
  }

  /** Indicative (non-binding) quote. */
  async preview(params: QuoteParams): Promise<RfqQuote> {
    const res = await http<{ quote: RfqQuote }>("/rfq/preview", {
      method: "POST",
      body: JSON.stringify(params),
    });
    return res.quote;
  }

  /**
   * Request a firm quote. With an API key configured this uses the
   * builderCodes attribution path (tag = TAG_CODE). Without a key the
   * caller must supply a takerProof signature and tag the swap tx itself.
   */
  async requestQuote(
    params: QuoteParams,
    opts: { takerProof?: string } = {},
  ): Promise<RfqRequestResult> {
    const body: Record<string, unknown> = { ...params };
    if (TEXTILE_API_KEY) {
      body.includeAttribution = true;
      body.builderCodes = [TAG_CODE];
    } else if (opts.takerProof) {
      body.takerProof = opts.takerProof;
    } else {
      throw new Error(
        "requestQuote needs either TEXTILE_API_KEY or a takerProof signature.",
      );
    }
    return http<RfqRequestResult>("/rfq/request", {
      method: "POST",
      auth: true,
      body: JSON.stringify(body),
    });
  }

  /** Submit the signed approval/swap transaction hashes for an RFQ. */
  async submit(rfqId: string, claimToken: string, txHashes: string[]): Promise<RfqStatus> {
    return http<RfqStatus>(`/rfq/${rfqId}/submit`, {
      method: "POST",
      claimToken,
      body: JSON.stringify({ txHashes }),
    });
  }

  /** Poll an RFQ's status. */
  async getStatus(rfqId: string, claimToken: string): Promise<RfqStatus> {
    return http<RfqStatus>(`/rfq/${rfqId}`, { claimToken });
  }
}

/** Convert a RAY-scaled rate to a human float (IDRX per 1 USD₮, etc.). */
export function rateRayToNumber(rateRay: string): number {
  const r = BigInt(rateRay);
  const whole = r / RAY;
  const frac = Number(r % RAY) / 1e27;
  return Number(whole) + frac;
}
