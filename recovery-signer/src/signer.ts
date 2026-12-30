/**
 * The only thing this service can do on-chain: act as RiftRecoveryGuardian's
 * proposer, plus the two permissionless steps it pays gas for (execute after
 * the veto window, finalize after the module's grace period) and deploying
 * the new passkey's SafeWebAuthnSignerProxy (also permissionless).
 *
 * The proposer key can't move funds or change owners by itself: proposals
 * wait out a veto window (sentinel / admin can veto), then the Social
 * Recovery Module's grace period, during which the wallet owner can cancel.
 */

import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http,
  isAddress,
  isHex,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { arbitrum, avalanche, base, baseSepolia, bsc, celo, mainnet, polygon } from "viem/chains";

export const CHAINS: Record<number, Chain> = {
  1: mainnet,
  8453: base,
  84532: baseSepolia,
  137: polygon,
  42220: celo,
  42161: arbitrum,
  43114: avalanche,
  56: bsc,
};

const DEFAULT_RPC: Record<number, string> = {
  1: "https://ethereum-rpc.publicnode.com",
  8453: "https://mainnet.base.org",
  84532: "https://sepolia.base.org",
  137: "https://polygon-bor-rpc.publicnode.com",
  42220: "https://forno.celo.org",
  42161: "https://arb1.arbitrum.io/rpc",
  43114: "https://api.avax.network/ext/bc/C/rpc",
  56: "https://bsc-dataseed.binance.org",
};

export const SIGNER_FACTORY: Address = getAddress("0x1d31F259eE307358a26dFb23EB365939E8641195");
const FCL_P256_VERIFIER = 0xa86e0054c51e4894d88762a017ecc5e5235f5dban;
export const VERIFIERS: bigint = (0x0100n << 160n) | FCL_P256_VERIFIER;

export const GUARDIAN_ABI = [
  { type: "function", name: "propose", stateMutability: "nonpayable", inputs: [{ name: "caseId", type: "bytes32" }, { name: "wallet", type: "address" }, { name: "newOwners", type: "address[]" }], outputs: [] },
  { type: "function", name: "execute", stateMutability: "nonpayable", inputs: [{ name: "caseId", type: "bytes32" }, { name: "newOwners", type: "address[]" }], outputs: [] },
  {
    type: "function",
    name: "proposalOf",
    stateMutability: "view",
    inputs: [{ name: "caseId", type: "bytes32" }],
    outputs: [
      {
        type: "tuple",
        components: [
          { name: "wallet", type: "address" },
          { name: "readyAt", type: "uint64" },
          { name: "status", type: "uint8" },
          { name: "ownersHash", type: "bytes32" },
        ],
      },
    ],
  },
  { type: "function", name: "MODULE", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
] as const;

export const SRM_ABI = [
  { type: "function", name: "finalizeRecovery", stateMutability: "nonpayable", inputs: [{ name: "wallet", type: "address" }], outputs: [] },
  { type: "function", name: "isGuardian", stateMutability: "view", inputs: [{ name: "wallet", type: "address" }, { name: "guardian", type: "address" }], outputs: [{ type: "bool" }] },
  {
    type: "function",
    name: "getRecoveryRequest",
    stateMutability: "view",
    inputs: [{ name: "wallet", type: "address" }],
    outputs: [
      {
        type: "tuple",
        components: [
          { name: "guardiansApprovalCount", type: "uint256" },
          { name: "newThreshold", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "executableAt", type: "uint64" },
          { name: "newOwners", type: "address[]" },
        ],
      },
    ],
  },
] as const;

const SIGNER_FACTORY_ABI = [
  { type: "function", name: "createSigner", stateMutability: "nonpayable", inputs: [{ name: "x", type: "uint256" }, { name: "y", type: "uint256" }, { name: "verifiers", type: "uint176" }], outputs: [{ type: "address" }] },
  { type: "function", name: "getSigner", stateMutability: "view", inputs: [{ name: "x", type: "uint256" }, { name: "y", type: "uint256" }, { name: "verifiers", type: "uint176" }], outputs: [{ type: "address" }] },
] as const;

const SAFE_ABI = [
  { type: "function", name: "getOwners", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] },
] as const;

export const STATUS = ["none", "proposed", "vetoed", "executed"] as const;

export class SignerError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

export interface Config {
  account: PrivateKeyAccount;
  guardian: Address;
  rpc: (chainId: number) => string;
  allowedChains: Set<number>;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const key = env.PROPOSER_PRIVATE_KEY;
  if (!key || !isHex(key) || key.length !== 66) throw new Error("PROPOSER_PRIVATE_KEY must be a 0x-prefixed 32-byte hex key");
  const g = env.GUARDIAN_ADDRESS;
  if (!g || !isAddress(g, { strict: false })) throw new Error("GUARDIAN_ADDRESS must be an address");
  const allowed = new Set(
    (env.RECOVERY_CHAINS || "8453")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => CHAINS[n] !== undefined)
  );
  return {
    account: privateKeyToAccount(key as Hex),
    guardian: getAddress(g),
    rpc: (chainId) => env[`RPC_URL_${chainId}`] || DEFAULT_RPC[chainId]!,
    allowedChains: allowed,
  };
}

export class RecoverySigner {
  private pub = new Map<number, PublicClient>();
  private wal = new Map<number, WalletClient>();
  // One in-flight transaction per chain: nonces stay in order.
  private queues = new Map<number, Promise<unknown>>();

  constructor(private cfg: Config) {}

  get address(): Address {
    return this.cfg.account.address;
  }

  chain(chainIdRaw: unknown): number {
    const chainId = Number(chainIdRaw);
    if (!this.cfg.allowedChains.has(chainId)) throw new SignerError("UNSUPPORTED_CHAIN", `chain ${chainIdRaw} is not enabled for recovery`);
    return chainId;
  }

  publicClient(chainId: number): PublicClient {
    let c = this.pub.get(chainId);
    if (!c) {
      c = createPublicClient({ chain: CHAINS[chainId], transport: http(this.cfg.rpc(chainId)) }) as PublicClient;
      this.pub.set(chainId, c);
    }
    return c;
  }

  private walletClient(chainId: number): WalletClient {
    let c = this.wal.get(chainId);
    if (!c) {
      c = createWalletClient({ account: this.cfg.account, chain: CHAINS[chainId], transport: http(this.cfg.rpc(chainId)) });
      this.wal.set(chainId, c);
    }
    return c;
  }

  private serial<T>(chainId: number, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(chainId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.queues.set(chainId, next);
    return next;
  }

  /** simulate → send → wait; throws SignerError on revert. */
  private async write(chainId: number, req: { address: Address; abi: readonly unknown[]; functionName: string; args: readonly unknown[] }): Promise<Hex> {
    return this.serial(chainId, async () => {
      const pc = this.publicClient(chainId);
      try {
        const { request } = await pc.simulateContract({ ...(req as any), account: this.cfg.account });
        const hash = await this.walletClient(chainId).writeContract(request as any);
        const receipt = await pc.waitForTransactionReceipt({ hash, timeout: 120_000 });
        if (receipt.status !== "success") throw new SignerError("TX_REVERTED", `transaction ${hash} reverted`, 502);
        return hash;
      } catch (e: any) {
        if (e instanceof SignerError) throw e;
        const reason = e?.cause?.data?.errorName || e?.shortMessage || e?.message || "transaction failed";
        throw new SignerError("TX_FAILED", reason, 502);
      }
    });
  }

  async proposal(chainId: number, caseId: Hex) {
    const p = (await this.publicClient(chainId).readContract({
      address: this.cfg.guardian,
      abi: GUARDIAN_ABI,
      functionName: "proposalOf",
      args: [caseId],
    })) as { wallet: Address; readyAt: bigint; status: number; ownersHash: Hex };
    return { wallet: getAddress(p.wallet), readyAt: Number(p.readyAt), status: STATUS[p.status] ?? "unknown" };
  }

  async proxyFor(chainId: number, x: bigint, y: bigint): Promise<Address> {
    return getAddress(
      (await this.publicClient(chainId).readContract({ address: SIGNER_FACTORY, abi: SIGNER_FACTORY_ABI, functionName: "getSigner", args: [x, y, VERIFIERS] })) as Address
    );
  }

  /**
   * Deploy the new passkey's signer proxy (if needed), then propose
   * handing `wallet` to it. Idempotent per caseId.
   */
  async propose(input: { chainId: number; caseId: Hex; wallet: Address; passkey: { x: bigint; y: bigint } }) {
    const { chainId, caseId, wallet, passkey } = input;
    const pc = this.publicClient(chainId);
    const proxy = await this.proxyFor(chainId, passkey.x, passkey.y);

    const existing = await this.proposal(chainId, caseId);
    if (existing.status !== "none") {
      if (existing.wallet !== wallet) throw new SignerError("CASE_CONFLICT", "caseId already used for another wallet", 409);
      return { ...existing, newOwners: [proxy], proposeTx: null as Hex | null, proxyTx: null as Hex | null };
    }

    let proxyTx: Hex | null = null;
    const code = await pc.getCode({ address: proxy });
    if (!code || code === "0x") {
      proxyTx = await this.write(chainId, { address: SIGNER_FACTORY, abi: SIGNER_FACTORY_ABI, functionName: "createSigner", args: [passkey.x, passkey.y, VERIFIERS] });
    }
    const proposeTx = await this.write(chainId, { address: this.cfg.guardian, abi: GUARDIAN_ABI, functionName: "propose", args: [caseId, wallet, [proxy]] });
    const after = await this.proposal(chainId, caseId);
    return { ...after, newOwners: [proxy], proposeTx, proxyTx };
  }

  /** Chain time, not wall-clock time: what the contracts compare against. */
  private async now(chainId: number): Promise<number> {
    return Number((await this.publicClient(chainId).getBlock({ blockTag: "latest" })).timestamp);
  }

  async execute(input: { chainId: number; caseId: Hex; newOwners: Address[] }) {
    const p = await this.proposal(input.chainId, input.caseId);
    if (p.status === "executed") return { ...p, executeTx: null as Hex | null };
    if (p.status !== "proposed") throw new SignerError("NOT_PROPOSED", `proposal is ${p.status}`, 409);
    if (p.readyAt > (await this.now(input.chainId))) throw new SignerError("NOT_READY", `executable from ${new Date(p.readyAt * 1000).toISOString()}`, 409);
    const executeTx = await this.write(input.chainId, { address: this.cfg.guardian, abi: GUARDIAN_ABI, functionName: "execute", args: [input.caseId, input.newOwners] });
    return { ...(await this.proposal(input.chainId, input.caseId)), executeTx };
  }

  async module(chainId: number): Promise<Address> {
    return getAddress((await this.publicClient(chainId).readContract({ address: this.cfg.guardian, abi: GUARDIAN_ABI, functionName: "MODULE" })) as Address);
  }

  async recoveryState(chainId: number, wallet: Address) {
    const pc = this.publicClient(chainId);
    const module = await this.module(chainId);
    const [req, owners] = await Promise.all([
      pc.readContract({ address: module, abi: SRM_ABI, functionName: "getRecoveryRequest", args: [wallet] }) as Promise<{
        guardiansApprovalCount: bigint;
        executableAt: bigint;
        newOwners: readonly Address[];
      }>,
      pc.readContract({ address: wallet, abi: SAFE_ABI, functionName: "getOwners" }) as Promise<readonly Address[]>,
    ]);
    return {
      owners: owners.map((o) => getAddress(o)),
      pending:
        req.executableAt > 0n
          ? { executableAt: Number(req.executableAt), newOwners: req.newOwners.map((o) => getAddress(o)), approvals: Number(req.guardiansApprovalCount) }
          : null,
    };
  }

  async finalize(input: { chainId: number; wallet: Address }) {
    const state = await this.recoveryState(input.chainId, input.wallet);
    if (!state.pending) return { ...state, finalizeTx: null as Hex | null };
    if (state.pending.executableAt > (await this.now(input.chainId))) {
      throw new SignerError("NOT_READY", `finalizable from ${new Date(state.pending.executableAt * 1000).toISOString()}`, 409);
    }
    const module = await this.module(input.chainId);
    const finalizeTx = await this.write(input.chainId, { address: module, abi: SRM_ABI, functionName: "finalizeRecovery", args: [input.wallet] });
    return { ...(await this.recoveryState(input.chainId, input.wallet)), finalizeTx };
  }

  async health() {
    const chains: Record<string, unknown> = {};
    await Promise.all(
      [...this.cfg.allowedChains].map(async (id) => {
        try {
          const pc = this.publicClient(id);
          const [balance, code] = await Promise.all([pc.getBalance({ address: this.address }), pc.getCode({ address: this.cfg.guardian })]);
          chains[id] = { balanceWei: balance.toString(), guardianDeployed: !!code && code !== "0x" };
        } catch (e: any) {
          chains[id] = { error: e?.shortMessage || e?.message || "rpc error" };
        }
      })
    );
    return { proposer: this.address, guardian: this.cfg.guardian, chains };
  }
}
