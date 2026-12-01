/**
 * ERC-8021 attribution-tag helpers (Loops House "CELO VERIFY TAG").
 *
 * Every transaction TukangBayar sends that should count toward the
 * hackathon must end with the ERC-8021 data suffix for TAG_CODE.
 * Implemented on top of the official @celo/attribution-tags SDK.
 */
import {
  toDataSuffix,
  fromDataSuffix,
  verifyTx,
  type DecodedSuffix,
  type TxClient,
} from "@celo/attribution-tags";
import type { JsonRpcProvider } from "ethers";
import { TAG_CODE } from "./config.js";

/** The ERC-8021 suffix (hex) for this entry's tag code. */
export function tagSuffix(): string {
  return toDataSuffix(TAG_CODE);
}

/**
 * Append the tag suffix to existing calldata. Plain value transfers use
 * the suffix as the entire `data` payload (this is also the cheapest
 * standalone "verify tag" transaction: a 0-value self-transfer).
 */
export function appendTag(calldata: string): string {
  const data = calldata && calldata !== "0x" ? calldata : "0x";
  return data + tagSuffix().slice(2);
}

/** True when the calldata ends with a suffix containing this entry's code. */
export function hasTag(calldata: string): boolean {
  if (!calldata || calldata === "0x") return false;
  const decoded = decodeSuffixFromCalldata(calldata);
  return decoded?.codes.includes(TAG_CODE) ?? false;
}

/**
 * Decode the ERC-8021 suffix from full calldata, if present.
 * The suffix layout ends with the 16-byte marker; the schema byte and code
 * length sit right before it. We reconstruct candidate suffixes by trying
 * the standard suffix produced for a single code first, then a generic scan.
 */
export function decodeSuffixFromCalldata(calldata: string): DecodedSuffix | null {
  const own = tagSuffix();
  if (calldata.toLowerCase().endsWith(own.slice(2).toLowerCase())) {
    return fromDataSuffix(own as `0x${string}`);
  }
  // Generic: suffix = [codes...][schemaId:1][marker:16]. Code length is not
  // self-describing for schema 0, so try plausible suffix lengths.
  const hex = calldata.startsWith("0x") ? calldata.slice(2) : calldata;
  for (let byteLen = 20; byteLen <= Math.min(96, hex.length / 2); byteLen++) {
    const candidate = ("0x" + hex.slice(hex.length - byteLen * 2)) as `0x${string}`;
    try {
      const decoded = fromDataSuffix(candidate);
      if (decoded && decoded.codes.length > 0) return decoded;
    } catch {
      /* not a suffix of this length */
    }
  }
  return null;
}

/**
 * Verify (via the official SDK) that an on-chain transaction carries a tag.
 * Adapts an ethers provider to the SDK's minimal TxClient shape.
 */
export async function verifyTaggedTx(
  provider: JsonRpcProvider,
  hash: string,
): Promise<DecodedSuffix | null> {
  const client: TxClient = {
    getTransaction: async ({ hash: h }) => {
      const tx = await provider.getTransaction(h);
      if (!tx) return null;
      return { input: tx.data, to: tx.to };
    },
    getTransactionReceipt: async ({ hash: h }) => {
      const r = await provider.getTransactionReceipt(h);
      if (!r) return null;
      return {
        status: r.status,
        logs: r.logs.map((l) => ({
          address: l.address,
          topics: [...l.topics],
          data: l.data,
        })),
      };
    },
  };
  return verifyTx({ client, hash: hash as `0x${string}` });
}
