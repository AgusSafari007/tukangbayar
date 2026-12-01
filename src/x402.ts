/**
 * Minimal x402 client ("exact" scheme, EIP-3009) for paying for services
 * the agent needs (data, APIs, marketplace calls) with USD₮ on Celo.
 *
 * Flow: GET resource → HTTP 402 + payment requirements → sign a
 * transferWithAuthorization for the seller's `payTo` address → retry with
 * the X-PAYMENT header. Note (hackathon rules): x402 settlement is handled
 * by the facilitator, so attribution for x402 attaches to the registered
 * PayTo address rather than a calldata tag.
 */
import { randomBytes } from "node:crypto";
import { TypedDataEncoder, type Wallet } from "ethers";
import { CELO_CHAIN_ID, USDT_ADDRESS } from "./config.js";

export interface PaymentRequirements {
  scheme: string; // "exact"
  network: string; // "celo" or "eip155:42220"
  maxAmountRequired: string; // atomic units
  resource: string;
  description?: string;
  mimeType?: string;
  payTo: string;
  maxTimeoutSeconds?: number;
  asset: string; // token contract
  extra?: { name?: string; version?: string };
}

export interface PaymentRequiredBody {
  x402Version: number;
  error?: string;
  accepts: PaymentRequirements[];
}

const AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

export function parsePaymentRequired(body: unknown): PaymentRequirements[] {
  const b = body as PaymentRequiredBody;
  if (!b || !Array.isArray(b.accepts)) {
    throw new Error("Response did not contain x402 payment requirements.");
  }
  return b.accepts;
}

/** Pick the Celo USD₮ "exact" requirement, if offered. */
export function selectCeloUsdtRequirement(
  accepts: PaymentRequirements[],
): PaymentRequirements | null {
  return (
    accepts.find(
      (a) =>
        a.scheme === "exact" &&
        (a.network === "celo" || a.network === `eip155:${CELO_CHAIN_ID}`) &&
        a.asset.toLowerCase() === USDT_ADDRESS.toLowerCase(),
    ) ?? null
  );
}

export interface SignedPayment {
  header: string; // base64 X-PAYMENT value
  authorization: {
    from: string;
    to: string;
    value: string;
    validAfter: string;
    validBefore: string;
    nonce: string;
  };
}

/** Build + sign the EIP-3009 authorization for a payment requirement. */
export async function buildPaymentHeader(
  wallet: Wallet,
  req: PaymentRequirements,
  opts: { validForSeconds?: number } = {},
): Promise<SignedPayment> {
  const now = Math.floor(Date.now() / 1000);
  const authorization = {
    from: wallet.address,
    to: req.payTo,
    value: req.maxAmountRequired,
    validAfter: String(now - 60),
    validBefore: String(now + (opts.validForSeconds ?? req.maxTimeoutSeconds ?? 300)),
    nonce: "0x" + randomBytes(32).toString("hex"),
  };
  const domain = {
    name: req.extra?.name ?? "Tether USD",
    version: req.extra?.version ?? "1",
    chainId: CELO_CHAIN_ID,
    verifyingContract: req.asset,
  };
  const signature = await wallet.signTypedData(
    domain,
    AUTHORIZATION_TYPES as unknown as Record<string, { name: string; type: string }[]>,
    authorization,
  );
  const payload = {
    x402Version: 1,
    scheme: req.scheme,
    network: req.network,
    payload: { signature, authorization },
  };
  return {
    header: Buffer.from(JSON.stringify(payload)).toString("base64"),
    authorization,
  };
}

/**
 * fetch() that pays a 402 challenge automatically, up to `maxAmountAtomic`
 * USD₮. Returns the final response (paid or not) plus payment details.
 */
export async function fetchWithPayment(
  wallet: Wallet,
  url: string,
  init: RequestInit = {},
  maxAmountAtomic: bigint,
): Promise<{ response: Response; payment: SignedPayment | null; requirement: PaymentRequirements | null }> {
  const first = await fetch(url, init);
  if (first.status !== 402) return { response: first, payment: null, requirement: null };

  const body = (await first.json().catch(() => null)) as unknown;
  const req = selectCeloUsdtRequirement(parsePaymentRequired(body));
  if (!req) throw new Error("402 received but no Celo USD₮ payment option was offered.");
  if (BigInt(req.maxAmountRequired) > maxAmountAtomic) {
    throw new Error(
      `x402 price ${req.maxAmountRequired} exceeds caller cap ${maxAmountAtomic}.`,
    );
  }
  const payment = await buildPaymentHeader(wallet, req);
  const headers = new Headers(init.headers);
  headers.set("X-PAYMENT", payment.header);
  const second = await fetch(url, { ...init, headers });
  return { response: second, payment, requirement: req };
}

/** Re-export for tests/tools that need the EIP-712 digest shape. */
export { TypedDataEncoder };
