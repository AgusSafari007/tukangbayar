/**
 * ERC-8004 Identity Registry client (Celo mainnet).
 *
 * register(agentURI) mints the agent identity NFT to the caller and sets
 * agentWallet = the transaction sender. Sending the register transaction
 * WITH the ERC-8021 tag suffix satisfies both Loops House playground checks
 * in one transaction: (1) a tagged tx from the agent wallet, (2) an
 * ERC-8004 identity for that wallet.
 */
import {
  Contract,
  Interface,
  formatEther,
  type JsonRpcProvider,
  type Signer,
  type TransactionRequest,
} from "ethers";
import { ERC8004_IDENTITY_REGISTRY } from "./config.js";
import { appendTag, hasTag } from "./tag.js";

export const ERC8004_ABI = [
  "function register(string agentURI) returns (uint256 agentId)",
  "function register(string agentURI, tuple(string metadataKey, bytes metadataValue)[] metadata) returns (uint256 agentId)",
  "function setAgentURI(uint256 agentId, string newURI)",
  "function getAgentWallet(uint256 agentId) view returns (address)",
  "function setMetadata(uint256 agentId, string metadataKey, bytes metadataValue)",
  "function getMetadata(uint256 agentId, string metadataKey) view returns (bytes)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function balanceOf(address owner) view returns (uint256)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
  "event URIUpdated(uint256 indexed agentId, string newURI, address indexed updatedBy)",
] as const;

const iface = new Interface(ERC8004_ABI);

export interface Registration {
  agentId: bigint;
  agentURI: string;
  owner: string;
}

/**
 * Hard safety cap on the total planned cost of the one-shot register()
 * send: 0.199 CELO. The agent wallet holds exactly 0.20 CELO (faucet);
 * if estimated gas * chosen fee ever exceeds this cap, the send is
 * refused before broadcast (see Erc8004Client.register).
 */
export const REGISTER_MAX_TOTAL_COST = 199_000_000_000_000_000n; // 0.199 CELO

/** Legacy (type-0) fee plan for a register() send. All values in wei. */
export interface RegisterFeePlan {
  /** Network gas price (eth_gasPrice) read at runtime. */
  networkGasPrice: bigint;
  /** gasPrice actually used: ceil(networkGasPrice * 1.1). */
  fee: bigint;
  /** Estimated gas for the register() call. */
  gasLimit: bigint;
  /** gasLimit * fee — the up-front balance the node will require. */
  totalCost: bigint;
}

/** Raw register(agentURI) calldata, without any tag suffix. */
export function registerCalldata(agentURI: string): string {
  // Full signature required: register() is overloaded in ERC-8004.
  return iface.encodeFunctionData("register(string)", [agentURI]);
}

/**
 * Build the full register transaction request: register() calldata with
 * the attribution-tag suffix appended. Pure — performs no network I/O.
 */
export function buildRegisterTx(agentURI: string): TransactionRequest {
  const data = appendTag(registerCalldata(agentURI));
  if (!hasTag(data)) {
    throw new Error("Internal error: built register calldata lost its tag suffix.");
  }
  return { to: ERC8004_IDENTITY_REGISTRY, data, value: 0n };
}

/** Decode register() calldata back to its agentURI (suffix-tolerant). */
export function decodeRegisterCalldata(data: string): string {
  // Strip the tag suffix: register calldata length is determined by decoding
  // attempts over prefixes is fragile, so decode with the interface after
  // removing the known suffix bytes.
  const suffixLen = (data.length - registerCalldata("").length) % 2;
  void suffixLen;
  // The ABI decoder ignores trailing bytes beyond the encoded arguments in
  // ethers v6 only for some paths; do it explicitly: try full, then trimmed.
  try {
    const parsed = iface.parseTransaction({ data });
    if (parsed && parsed.name === "register") return String(parsed.args[0]);
  } catch {
    /* fall through to trim attempts */
  }
  // Trim trailing bytes until the payload parses (suffix is at the very end).
  for (let trim = 2; trim <= 128; trim += 2) {
    try {
      const parsed = iface.parseTransaction({ data: data.slice(0, data.length - trim) });
      if (parsed && parsed.name === "register") return String(parsed.args[0]);
    } catch {
      /* keep trimming */
    }
  }
  throw new Error("Could not decode register calldata.");
}

/**
 * Max block range per eth_getLogs call. forno.celo.org (and several other
 * public Celo RPCs) reject log queries spanning more than 5000 blocks
 * (JSON-RPC -32602 "query exceeds range"), so log scans must be chunked.
 */
const LOG_CHUNK_BLOCKS = 5000;

export class Erc8004Client {
  private readonly contract: Contract;
  private readonly provider: JsonRpcProvider;

  constructor(provider: JsonRpcProvider, signer?: Signer) {
    this.provider = provider;
    this.contract = new Contract(
      ERC8004_IDENTITY_REGISTRY,
      ERC8004_ABI,
      signer ?? provider,
    );
  }

  /**
   * All registrations owned by an address (via Registered events).
   *
   * The registry is NOT ERC721Enumerable (supportsInterface(0x780e9d63)
   * is false on-chain, and totalSupply() reverts), so owned token ids
   * cannot be enumerated by index. Instead, scan Registered events
   * backwards from the chain head in ≤5000-block chunks (the RPC range
   * limit), stopping as soon as balanceOf() says every token the owner
   * currently holds has been found. A zero balance short-circuits to
   * an empty list with no log query at all.
   */
  async findRegistrations(owner: string): Promise<Registration[]> {
    const balance = BigInt(await this.contract.balanceOf(owner));
    if (balance === 0n) return [];
    const filter = this.contract.filters.Registered(null, null, owner);
    const out: Registration[] = [];
    let to = await this.provider.getBlockNumber();
    while (to >= 0 && BigInt(out.length) < balance) {
      const from = Math.max(0, to - LOG_CHUNK_BLOCKS + 1);
      const events = await this.contract.queryFilter(filter, from, to);
      for (const ev of events) {
        const args = (ev as unknown as { args?: unknown[] }).args;
        if (!args) continue;
        out.push({
          agentId: BigInt(args[0] as bigint),
          agentURI: String(args[1]),
          owner: String(args[2]),
        });
      }
      if (from === 0) break;
      to = from - 1;
    }
    out.sort((a, b) => (a.agentId < b.agentId ? -1 : a.agentId > b.agentId ? 1 : 0));
    return out;
  }

  /**
   * Playground check #2: does this wallet already hold an ERC-8004 identity?
   * A single balanceOf() view call — no log scan. (The previous
   * implementation scanned Registered events from block 0, which the
   * RPC rejects for ranges > 5000 blocks and broke the register
   * pre-check on mainnet.)
   */
  async isRegistered(owner: string): Promise<boolean> {
    return BigInt(await this.contract.balanceOf(owner)) > 0n;
  }

  async getAgentWallet(agentId: bigint): Promise<string> {
    return (await this.contract.getAgentWallet(agentId)) as string;
  }

  async ownerOf(agentId: bigint): Promise<string> {
    return (await this.contract.ownerOf(agentId)) as string;
  }

  /**
   * Compute the legacy (type-0) fee plan for a register() send.
   *
   * Why legacy with an explicit gasPrice: an ethers-default type-2 send
   * fills maxFeePerGas with ~2x headroom over the current gas price, and
   * the node then requires balance >= gasLimit * maxFeePerGas up front.
   * register() needs ~885k gas (the ~1 KB agentURI data-URI is stored
   * on-chain), so at a 202.5 gwei network gas price the type-2 up-front
   * requirement was ~0.356 CELO — more than the agent wallet's 0.20 CELO
   * faucet balance — even though the real cost at the network gas price
   * is only ~0.179 CELO. A legacy transaction is checked against
   * gasLimit * gasPrice instead, which the balance covers.
   *
   * The fee is derived from the network gas price read at runtime
   * (eth_gasPrice via FeeData), marked up by 1.1x and rounded up —
   * never a hardcoded value. Read-only: performs no broadcast.
   */
  async planRegisterFee(signer: Signer, agentURI: string): Promise<RegisterFeePlan> {
    const tx = buildRegisterTx(agentURI);
    const feeData = await this.provider.getFeeData();
    if (feeData.gasPrice == null) {
      throw new Error("RPC did not report a legacy gasPrice — cannot plan register fee.");
    }
    const networkGasPrice = feeData.gasPrice;
    // ceil(networkGasPrice * 1.1)
    const fee = (networkGasPrice * 11n + 9n) / 10n;
    const gasLimit = await signer.estimateGas({ ...tx, type: 0, gasPrice: fee });
    return {
      networkGasPrice,
      fee,
      gasLimit,
      totalCost: gasLimit * fee,
    };
  }

  /**
   * Send the tagged register() transaction as a LEGACY (type-0)
   * transaction with the explicit gasPrice from planRegisterFee().
   * Only call this from the register script's explicit --send path
   * (Tahap 2) — never implicitly.
   *
   * Hard pre-check: if the planned total cost (estimated gas * fee)
   * exceeds REGISTER_MAX_TOTAL_COST (0.199 CELO), this throws BEFORE any
   * broadcast — the agent wallet's 0.20 CELO faucet balance must never
   * be put at risk by an unexpectedly expensive send.
   */
  async register(signer: Signer, agentURI: string, plan?: RegisterFeePlan) {
    const feePlan = plan ?? (await this.planRegisterFee(signer, agentURI));
    if (feePlan.totalCost > REGISTER_MAX_TOTAL_COST) {
      throw new Error(
        `Refusing to send register(): planned total cost ${formatEther(feePlan.totalCost)} CELO ` +
          `exceeds the ${formatEther(REGISTER_MAX_TOTAL_COST)} CELO safety cap ` +
          `(network gasPrice ${formatEther(feePlan.networkGasPrice)} CELO, ` +
          `chosen fee ${formatEther(feePlan.fee)} CELO, estimated gas ${feePlan.gasLimit}). ` +
          `No transaction was sent.`,
      );
    }
    const tx = buildRegisterTx(agentURI);
    return signer.sendTransaction({
      ...tx,
      type: 0,
      gasPrice: feePlan.fee,
      gasLimit: feePlan.gasLimit,
    });
  }
}
