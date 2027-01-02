/**
 * The only things this service can do on-chain:
 *   proposer: propose on RiftRecoveryGuardian, plus the permissionless steps
 *             (deploy the new passkey's SafeWebAuthnSignerProxy, execute after
 *             the veto window, finalize after the module's grace period).
 *   sentinel: veto a proposal, pause the guardian.
 *
 * Neither key can move funds or change owners by itself: proposals wait out
 * a veto window (sentinel / admin can veto), then the Social Recovery
 * Module's grace period, during which the wallet owner can cancel.
 *
 * Gas: each key owns a small Safe (Safe 1.4.1 + 4337 module, same address on
 * every chain) that sends through Pimlico with a sponsoring paymaster, so the
 * keys hold no native tokens. The guardian grants each role to BOTH the Safe
 * and the plain key address: if Pimlico ever fails, a little native gas on
 * the key address is enough for the same call to go out as an ordinary
 * transaction (the fallback below, taken automatically when it has gas).
 */

import { createSmartAccountClient } from "permissionless";
import { toSafeSmartAccount } from "permissionless/accounts";
import { createPimlicoClient } from "permissionless/clients/pimlico";
import {
  createPublicClient,
  createWalletClient,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  isAddress,
  isHex,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type WalletClient,
} from "viem";
import { entryPoint07Address } from "viem/account-abstraction";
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

/** Same env names smart-wallet uses: <PREFIX>_BUNDLER_URL, <PREFIX>_PAYMASTER_RPC, <PREFIX>_RPC_URL. */
export const ENV_PREFIX: Record<number, string> = {
  1: "ETHEREUM",
  8453: "BASE",
  84532: "BASE_SEPOLIA",
  137: "POLYGON",
  42220: "CELO",
  42161: "ARBITRUM",
  43114: "AVALANCHE",
  56: "BSC",
};

const ENTRY_POINT = { address: entryPoint07Address, version: "0.7" as const };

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
  { type: "function", name: "veto", stateMutability: "nonpayable", inputs: [{ name: "caseId", type: "bytes32" }], outputs: [] },
  { type: "function", name: "pause", stateMutability: "nonpayable", inputs: [], outputs: [] },
  { type: "function", name: "MODULE", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "paused", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
  { type: "function", name: "hasRole", stateMutability: "view", inputs: [{ name: "role", type: "bytes32" }, { name: "account", type: "address" }], outputs: [{ type: "bool" }] },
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

export type Role = "proposer" | "sentinel";

/** "sponsored": Safe + Pimlico first, plain transaction from the key if that fails and it has gas. "direct": plain transactions only. */
export type GasMode = "sponsored" | "direct";

export interface Config {
  keys: Record<Role, PrivateKeyAccount | null>;
  guardian: Address;
  rpc: (chainId: number) => string;
  bundler: (chainId: number) => { bundlerUrl: string; paymasterRPC: string } | null;
  allowedChains: Set<number>;
  gasMode: GasMode;
}

function keyFrom(raw: string | undefined, name: string): PrivateKeyAccount | null {
  if (!raw) return null;
  if (!isHex(raw) || raw.length !== 66) throw new Error(`${name} must be a 0x-prefixed 32-byte hex key`);
  return privateKeyToAccount(raw as Hex);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const proposer = keyFrom(env.PROPOSER_PRIVATE_KEY, "PROPOSER_PRIVATE_KEY");
  if (!proposer) throw new Error("PROPOSER_PRIVATE_KEY must be a 0x-prefixed 32-byte hex key");
  const sentinel = keyFrom(env.SENTINEL_PRIVATE_KEY, "SENTINEL_PRIVATE_KEY");
  if (sentinel && sentinel.address === proposer.address) throw new Error("SENTINEL_PRIVATE_KEY must differ from PROPOSER_PRIVATE_KEY");
  const g = env.GUARDIAN_ADDRESS;
  if (!g || !isAddress(g, { strict: false })) throw new Error("GUARDIAN_ADDRESS must be an address");
  const allowed = new Set(
    (env.RECOVERY_CHAINS || "8453")
      .split(",")
      .map((s) => Number(s.trim()))
      .filter((n) => CHAINS[n] !== undefined)
  );
  const gasMode: GasMode = env.RECOVERY_GAS_MODE === "direct" ? "direct" : "sponsored";
  return {
    keys: { proposer, sentinel },
    guardian: getAddress(g),
    rpc: (chainId) => env[`RPC_URL_${chainId}`] || env[`${ENV_PREFIX[chainId]}_RPC_URL`] || DEFAULT_RPC[chainId]!,
    bundler: (chainId) => {
      const prefix = ENV_PREFIX[chainId];
      const bundlerUrl = (prefix && env[`${prefix}_BUNDLER_URL`]) || "";
      if (!bundlerUrl) return null;
      return { bundlerUrl, paymasterRPC: env[`${prefix}_PAYMASTER_RPC`] || bundlerUrl };
    },
    allowedChains: allowed,
    gasMode,
  };
}

/** What RiftRecoveryGuardian stores: keccak256(abi.encode(newOwners)). */
export function ownersHash(owners: Address[]): Hex {
  return keccak256(encodeAbiParameters([{ type: "address[]" }], [owners]));
}

function errMessage(e: any): string {
  return e?.cause?.data?.errorName || e?.details || e?.shortMessage || e?.message || "transaction failed";
}

export class RecoverySigner {
  private pub = new Map<number, PublicClient>();
  private wal = new Map<string, WalletClient>();
  private safes = new Map<string, Promise<Awaited<ReturnType<typeof toSafeSmartAccount>>>>();
  // One in-flight send per (role, chain): nonces stay in order.
  private queues = new Map<string, Promise<unknown>>();

  constructor(private cfg: Config) {}

  /** The proposer key's own address (kept for log lines / old callers). */
  get address(): Address {
    return this.key("proposer").address;
  }

  get gasMode(): GasMode {
    return this.cfg.gasMode;
  }

  private key(role: Role): PrivateKeyAccount {
    const k = this.cfg.keys[role];
    if (!k) throw new SignerError("ROLE_NOT_CONFIGURED", `${role} key is not configured`, 503);
    return k;
  }

  hasRole(role: Role): boolean {
    return !!this.cfg.keys[role];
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

  private walletClient(role: Role, chainId: number): WalletClient {
    const k = `${role}:${chainId}`;
    let c = this.wal.get(k);
    if (!c) {
      c = createWalletClient({ account: this.key(role), chain: CHAINS[chainId], transport: http(this.cfg.rpc(chainId)) });
      this.wal.set(k, c);
    }
    return c;
  }

  /** The role's Safe smart account on `chainId` (counterfactual until its first op). */
  safeAccount(role: Role, chainId: number) {
    const k = `${role}:${chainId}`;
    let a = this.safes.get(k);
    if (!a) {
      a = toSafeSmartAccount({
        client: this.publicClient(chainId),
        owners: [this.key(role)],
        version: "1.4.1",
        entryPoint: ENTRY_POINT,
      });
      a.catch(() => this.safes.delete(k));
      this.safes.set(k, a);
    }
    return a;
  }

  /** Both addresses that hold `role` on the guardian: [Safe, key]. */
  async roleAddresses(role: Role, chainId: number): Promise<{ safe: Address; key: Address }> {
    return { safe: getAddress((await this.safeAccount(role, chainId)).address), key: this.key(role).address };
  }

  private serial<T>(k: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(k) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.queues.set(k, next);
    return next;
  }

  /** eth_call from `from`; a revert becomes TX_REVERTED (never retried another way). */
  private async simulate(chainId: number, from: Address, to: Address, data: Hex): Promise<void> {
    try {
      await this.publicClient(chainId).call({ account: from, to, data });
    } catch (e: any) {
      throw new SignerError("TX_REVERTED", `would revert: ${errMessage(e)}`, 409);
    }
  }

  private async sendSponsored(role: Role, chainId: number, to: Address, data: Hex): Promise<Hex> {
    const b = this.cfg.bundler(chainId);
    if (!b) throw new Error(`no bundler configured for chain ${chainId}`);
    const pimlico = createPimlicoClient({ chain: CHAINS[chainId], transport: http(b.paymasterRPC), entryPoint: ENTRY_POINT });
    const client = createSmartAccountClient({
      account: await this.safeAccount(role, chainId),
      chain: CHAINS[chainId],
      bundlerTransport: http(b.bundlerUrl),
      paymaster: pimlico,
      userOperation: { estimateFeesPerGas: async () => (await pimlico.getUserOperationGasPrice()).fast },
    });
    const opHash = await client.sendUserOperation({ calls: [{ to, data, value: 0n }] });
    const r = await client.waitForUserOperationReceipt({ hash: opHash, timeout: 180_000 });
    if (!r.success) throw new SignerError("TX_REVERTED", `user operation ${opHash} reverted`, 502);
    return r.receipt.transactionHash;
  }

  private async sendDirect(role: Role, chainId: number, to: Address, data: Hex): Promise<Hex> {
    const pc = this.publicClient(chainId);
    const wc = this.walletClient(role, chainId);
    const hash = await wc.sendTransaction({ account: this.key(role), chain: CHAINS[chainId], to, data } as any);
    const receipt = await pc.waitForTransactionReceipt({ hash, timeout: 180_000 });
    if (receipt.status !== "success") throw new SignerError("TX_REVERTED", `transaction ${hash} reverted`, 502);
    return hash;
  }

  /**
   * Send one call as `role`. Sponsored mode: simulate as the role's Safe and
   * send it through Pimlico; if that fails for any reason other than the
   * call itself reverting, fall back to a plain transaction from the key,
   * which only works if someone has put native gas on the key address.
   */
  async send(role: Role, chainId: number, to: Address, data: Hex): Promise<Hex> {
    return this.serial(`${role}:${chainId}`, async () => {
      const key = this.key(role);
      let sponsoredError: string | null = null;
      if (this.cfg.gasMode === "sponsored" && this.cfg.bundler(chainId)) {
        const safe = getAddress((await this.safeAccount(role, chainId)).address);
        await this.simulate(chainId, safe, to, data);
        try {
          return await this.sendSponsored(role, chainId, to, data);
        } catch (e: any) {
          if (e instanceof SignerError && e.code === "TX_REVERTED") throw e;
          sponsoredError = errMessage(e);
          console.warn(`[recovery-signer] ${role} chain=${chainId}: sponsored send failed (${sponsoredError}); trying a plain transaction`);
        }
      }
      // Plain transaction from the key itself (it holds the same role).
      await this.simulate(chainId, key.address, to, data);
      const balance = await this.publicClient(chainId).getBalance({ address: key.address });
      if (balance === 0n) {
        throw new SignerError(
          "RELAY_UNAVAILABLE",
          sponsoredError
            ? `sponsored send failed (${sponsoredError}) and ${key.address} has no native gas on chain ${chainId}`
            : `${key.address} has no native gas on chain ${chainId}`,
          503
        );
      }
      try {
        return await this.sendDirect(role, chainId, to, data);
      } catch (e: any) {
        if (e instanceof SignerError) throw e;
        throw new SignerError("TX_FAILED", errMessage(e), 502);
      }
    });
  }

  private write(chainId: number, role: Role, req: { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] }): Promise<Hex> {
    const data = encodeFunctionData({ abi: req.abi as any, functionName: req.functionName, args: (req.args ?? []) as any });
    return this.send(role, chainId, req.address, data);
  }

  async proposal(chainId: number, caseId: Hex) {
    const p = (await this.publicClient(chainId).readContract({
      address: this.cfg.guardian,
      abi: GUARDIAN_ABI,
      functionName: "proposalOf",
      args: [caseId],
    })) as { wallet: Address; readyAt: bigint; status: number; ownersHash: Hex };
    return { wallet: getAddress(p.wallet), readyAt: Number(p.readyAt), status: STATUS[p.status] ?? "unknown", ownersHash: p.ownersHash };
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
      // Never answer with an owner the proposal on-chain does not carry:
      // executing it with a different one can only revert.
      if (existing.ownersHash.toLowerCase() !== ownersHash([proxy])) {
        throw new SignerError("CASE_CONFLICT", "caseId already proposed with a different passkey", 409);
      }
      return { ...existing, newOwners: [proxy], proposeTx: null as Hex | null, proxyTx: null as Hex | null };
    }

    let proxyTx: Hex | null = null;
    const code = await pc.getCode({ address: proxy });
    if (!code || code === "0x") {
      proxyTx = await this.write(chainId, "proposer", { address: SIGNER_FACTORY, abi: SIGNER_FACTORY_ABI, functionName: "createSigner", args: [passkey.x, passkey.y, VERIFIERS] });
    }
    const proposeTx = await this.write(chainId, "proposer", { address: this.cfg.guardian, abi: GUARDIAN_ABI, functionName: "propose", args: [caseId, wallet, [proxy]] });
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
    const executeTx = await this.write(input.chainId, "proposer", { address: this.cfg.guardian, abi: GUARDIAN_ABI, functionName: "execute", args: [input.caseId, input.newOwners] });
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
    const finalizeTx = await this.write(input.chainId, "proposer", { address: module, abi: SRM_ABI, functionName: "finalizeRecovery", args: [input.wallet] });
    return { ...(await this.recoveryState(input.chainId, input.wallet)), finalizeTx };
  }

  /** Sentinel: veto a proposal. Idempotent; refuses once executed (then only the owner can cancel). */
  async veto(input: { chainId: number; caseId: Hex }) {
    const p = await this.proposal(input.chainId, input.caseId);
    if (p.status === "vetoed") return { ...p, vetoTx: null as Hex | null };
    if (p.status !== "proposed") throw new SignerError("NOT_PROPOSED", `proposal is ${p.status}`, 409);
    const vetoTx = await this.write(input.chainId, "sentinel", { address: this.cfg.guardian, abi: GUARDIAN_ABI, functionName: "veto", args: [input.caseId] });
    return { ...(await this.proposal(input.chainId, input.caseId)), vetoTx };
  }

  async paused(chainId: number): Promise<boolean> {
    return (await this.publicClient(chainId).readContract({ address: this.cfg.guardian, abi: GUARDIAN_ABI, functionName: "paused" })) as boolean;
  }

  /** Sentinel: pause the guardian (no new proposals or executions). Idempotent. */
  async pause(input: { chainId: number }) {
    if (await this.paused(input.chainId)) return { paused: true, pauseTx: null as Hex | null };
    const pauseTx = await this.write(input.chainId, "sentinel", { address: this.cfg.guardian, abi: GUARDIAN_ABI, functionName: "pause" });
    return { paused: await this.paused(input.chainId), pauseTx };
  }

  async health() {
    const roles = (["proposer", "sentinel"] as Role[]).filter((r) => this.hasRole(r));
    const chains: Record<string, unknown> = {};
    const accounts: Record<string, { safe: Address | null; key: Address }> = {};
    await Promise.all(
      [...this.cfg.allowedChains].map(async (id) => {
        try {
          const pc = this.publicClient(id);
          const out: Record<string, unknown> = { sponsored: this.cfg.gasMode === "sponsored" && !!this.cfg.bundler(id) };
          const code = await pc.getCode({ address: this.cfg.guardian });
          out.guardianDeployed = !!code && code !== "0x";
          if (out.guardianDeployed) out.paused = await this.paused(id);
          for (const r of roles) {
            const key = this.key(r).address;
            const safe = await this.safeAccount(r, id).then((a) => getAddress(a.address)).catch(() => null);
            accounts[r] ??= { safe, key };
            out[`${r}KeyGasWei`] = (await pc.getBalance({ address: key })).toString();
          }
          chains[id] = out;
        } catch (e: any) {
          chains[id] = { error: e?.shortMessage || e?.message || "rpc error" };
        }
      })
    );
    return { proposer: this.address, guardian: this.cfg.guardian, gasMode: this.cfg.gasMode, accounts, chains };
  }
}
