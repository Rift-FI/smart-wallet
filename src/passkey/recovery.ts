/**
 * Passkey-loss recovery: Candide's Social Recovery Module (SRM) v0.2.0 with
 * Rift's RiftRecoveryGuardian as the only guardian (threshold 1).
 *
 *   enable  = Safe.enableModule(SRM) + SRM.addGuardianWithThreshold(guardian, 1)
 *             (one passkey-signed op per chain; also fine inside the op that
 *             deploys the Safe)
 *   cancel  = SRM.cancelRecovery(), signed by a passkey that still owns the Safe
 *
 * The SRM can only change owners, never move funds. See
 * contracts/src/RiftRecoveryGuardian.sol for the Rift side.
 *
 * Env:
 *   RECOVERY_GUARDIAN_ADDRESS  RiftRecoveryGuardian (same address on every chain).
 *                              Unset = recovery is off: no intents, status says so.
 *   RECOVERY_MODULE_ADDRESS    SRM instance (default: v0.2.0, 3-day grace).
 */

import { encodeFunctionData, getAddress, isAddress, type Address, type PublicClient } from "viem";
import { PasskeyError } from "./errors";
import type { RawCall } from "./account";

/** Candide SRM v0.2.0, 3-day grace period. Same address on every supported mainnet except Berachain. */
export const DEFAULT_RECOVERY_MODULE: Address = getAddress("0x00480F5ecC008995469fA7e12c70Ef3DC9FEe7fD");

export const SAFE_MODULE_ABI = [
  { type: "function", name: "enableModule", stateMutability: "nonpayable", inputs: [{ name: "module", type: "address" }], outputs: [] },
  { type: "function", name: "isModuleEnabled", stateMutability: "view", inputs: [{ name: "module", type: "address" }], outputs: [{ type: "bool" }] },
] as const;

export const SRM_ABI = [
  { type: "function", name: "addGuardianWithThreshold", stateMutability: "nonpayable", inputs: [{ name: "guardian", type: "address" }, { name: "threshold", type: "uint256" }], outputs: [] },
  { type: "function", name: "cancelRecovery", stateMutability: "nonpayable", inputs: [], outputs: [] },
  { type: "function", name: "finalizeRecovery", stateMutability: "nonpayable", inputs: [{ name: "wallet", type: "address" }], outputs: [] },
  { type: "function", name: "isGuardian", stateMutability: "view", inputs: [{ name: "wallet", type: "address" }, { name: "guardian", type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "threshold", stateMutability: "view", inputs: [{ name: "wallet", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "guardiansCount", stateMutability: "view", inputs: [{ name: "wallet", type: "address" }], outputs: [{ type: "uint256" }] },
  { type: "function", name: "nonce", stateMutability: "view", inputs: [{ name: "wallet", type: "address" }], outputs: [{ type: "uint256" }] },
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

export interface RecoveryConfig {
  module: Address;
  guardian: Address;
}

/** null when recovery isn't configured in this environment. */
export function recoveryConfig(): RecoveryConfig | null {
  const g = process.env.RECOVERY_GUARDIAN_ADDRESS;
  if (!g || !isAddress(g, { strict: false })) return null;
  const m = process.env.RECOVERY_MODULE_ADDRESS;
  const module = m && isAddress(m, { strict: false }) ? getAddress(m) : DEFAULT_RECOVERY_MODULE;
  return { module, guardian: getAddress(g) };
}

export function requireRecoveryConfig(): RecoveryConfig {
  const cfg = recoveryConfig();
  if (!cfg) throw new PasskeyError("RECOVERY_UNAVAILABLE", "wallet recovery is not configured");
  return cfg;
}

// Contracts present on a chain (module + guardian). Bytecode never goes away,
// so a positive answer is cached for the process; a negative one for 10 min.
const supportCache = new Map<string, { ok: boolean; at: number }>();

export async function recoverySupportedOn(client: PublicClient, chainId: number, cfg: RecoveryConfig): Promise<boolean> {
  const key = `${chainId}:${cfg.module}:${cfg.guardian}`;
  const hit = supportCache.get(key);
  if (hit && (hit.ok || Date.now() - hit.at < 600_000)) return hit.ok;
  const [m, g] = await Promise.all([client.getCode({ address: cfg.module }), client.getCode({ address: cfg.guardian })]);
  const ok = !!m && m !== "0x" && !!g && g !== "0x";
  supportCache.set(key, { ok, at: Date.now() });
  return ok;
}

export interface PendingRecovery {
  approvals: number;
  newOwners: Address[];
  newThreshold: number;
  /** unix seconds; 0 = no recovery started */
  executableAt: number;
  nonce: string;
}

export interface RecoveryStatus {
  chainId: number;
  configured: boolean;
  supported: boolean;
  deployed: boolean;
  moduleEnabled: boolean;
  guardianSet: boolean;
  /** module enabled AND Rift's guardian added */
  enabled: boolean;
  guardiansCount: number;
  threshold: number;
  module: Address | null;
  guardian: Address | null;
  pending: PendingRecovery | null;
}

export async function readRecoveryStatus(client: PublicClient, chainId: number, safe: Address): Promise<RecoveryStatus> {
  const cfg = recoveryConfig();
  const base: RecoveryStatus = {
    chainId,
    configured: !!cfg,
    supported: false,
    deployed: false,
    moduleEnabled: false,
    guardianSet: false,
    enabled: false,
    guardiansCount: 0,
    threshold: 0,
    module: cfg?.module ?? null,
    guardian: cfg?.guardian ?? null,
    pending: null,
  };
  if (!cfg) return base;
  base.supported = await recoverySupportedOn(client, chainId, cfg);
  const code = await client.getCode({ address: safe });
  base.deployed = !!code && code !== "0x";
  if (!base.supported || !base.deployed) return base;

  const [moduleEnabled, guardianSet, count, threshold, req] = await Promise.all([
    client.readContract({ address: safe, abi: SAFE_MODULE_ABI, functionName: "isModuleEnabled", args: [cfg.module] }),
    client.readContract({ address: cfg.module, abi: SRM_ABI, functionName: "isGuardian", args: [safe, cfg.guardian] }),
    client.readContract({ address: cfg.module, abi: SRM_ABI, functionName: "guardiansCount", args: [safe] }),
    client.readContract({ address: cfg.module, abi: SRM_ABI, functionName: "threshold", args: [safe] }),
    client.readContract({ address: cfg.module, abi: SRM_ABI, functionName: "getRecoveryRequest", args: [safe] }),
  ]);
  base.moduleEnabled = moduleEnabled as boolean;
  base.guardianSet = guardianSet as boolean;
  base.enabled = base.moduleEnabled && base.guardianSet;
  base.guardiansCount = Number(count);
  base.threshold = Number(threshold);
  const r = req as { guardiansApprovalCount: bigint; newThreshold: bigint; nonce: bigint; executableAt: bigint; newOwners: readonly Address[] };
  if (r.executableAt > 0n || r.guardiansApprovalCount > 0n) {
    base.pending = {
      approvals: Number(r.guardiansApprovalCount),
      newOwners: r.newOwners.map((o) => getAddress(o)),
      newThreshold: Number(r.newThreshold),
      executableAt: Number(r.executableAt),
      nonce: r.nonce.toString(),
    };
  }
  return base;
}

/**
 * Calls that switch recovery on for `safe`. Skips whatever is already done,
 * so it's safe to repeat. Undeployed Safes get both calls (they run right
 * after deployment, inside the same op).
 */
export function buildEnableRecoveryCalls(
  safe: Address,
  cfg: RecoveryConfig,
  current: { moduleEnabled: boolean; guardianSet: boolean } = { moduleEnabled: false, guardianSet: false }
): RawCall[] {
  const calls: RawCall[] = [];
  if (!current.moduleEnabled) {
    calls.push({
      to: safe,
      value: 0n,
      data: encodeFunctionData({ abi: SAFE_MODULE_ABI, functionName: "enableModule", args: [cfg.module] }),
    });
  }
  if (!current.guardianSet) {
    calls.push({
      to: cfg.module,
      value: 0n,
      data: encodeFunctionData({ abi: SRM_ABI, functionName: "addGuardianWithThreshold", args: [cfg.guardian, 1n] }),
    });
  }
  return calls;
}

export function buildCancelRecoveryCall(cfg: RecoveryConfig): RawCall {
  return { to: cfg.module, value: 0n, data: encodeFunctionData({ abi: SRM_ABI, functionName: "cancelRecovery", args: [] }) };
}
