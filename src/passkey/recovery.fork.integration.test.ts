/**
 * Wallet recovery on an anvil fork of Base, end to end with real contracts:
 * Safe v1.4.1 + passkey module, Candide's Social Recovery Module v0.2.0
 * (3-day instance) and RiftRecoveryGuardian (deployed into the fork).
 *
 *   ~/.foundry/bin/anvil --fork-url https://mainnet.base.org --port 8546
 *   (cd contracts && forge build)   # guardian artifact
 *   ANVIL_RPC_URL=http://127.0.0.1:8546 npx vitest run src/passkey/recovery.fork.integration.test.ts
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { encodeAbiParameters, getAddress, keccak256, parseEther, toHex, type Address, type Hex } from "viem";
import { forkClients, randomAddress, useForkEnv } from "../testing/fork";
import { createVirtualPasskey, passkeyCoords, type VirtualPasskey } from "../testing/virtualPasskey";
import { SAFE_WEBAUTHN_SHARED_SIGNER, SAFE_WEBAUTHN_SIGNER_FACTORY, SIGNER_FACTORY_ABI, VERIFIERS } from "./constants";
import { PasskeyError } from "./errors";
import { getOwners, getRecoveryStatus, passkeyNativeAddress, passkeyProxyAddress, prepareOperation, submitOperation } from "./service";
import { DEFAULT_RECOVERY_MODULE, SRM_ABI } from "./recovery";

const up = process.env.FORK_AVAILABLE === "1";
const CHAIN = 8453;
const VETO_DELAY = 12 * 3600;

const GUARDIAN_ABI = [
  { type: "function", name: "grantRole", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "address" }], outputs: [] },
  { type: "function", name: "PROPOSER_ROLE", stateMutability: "view", inputs: [], outputs: [{ type: "bytes32" }] },
  { type: "function", name: "propose", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "address" }, { type: "address[]" }], outputs: [] },
  { type: "function", name: "execute", stateMutability: "nonpayable", inputs: [{ type: "bytes32" }, { type: "address[]" }], outputs: [] },
] as const;

function nativeRef(pk: VirtualPasskey, address: Address, extras: VirtualPasskey[] = []) {
  return {
    kind: "passkey_native",
    address,
    firstPasskey: { ...passkeyCoords(pk), credentialId: pk.credentialId },
    extraPasskeys: extras.map(passkeyCoords),
  };
}

function guardianBytecode(): Hex {
  const p = path.join(__dirname, "../../contracts/out/RiftRecoveryGuardian.sol/RiftRecoveryGuardian.json");
  return JSON.parse(readFileSync(p, "utf8")).bytecode.object as Hex;
}

describe.skipIf(!up)("wallet recovery on a Base fork", () => {
  const { publicClient, testClient } = forkClients();
  const admin = getAddress("0x00000000000000000000000000000000000a11CE");
  const proposer = getAddress("0x000000000000000000000000000000000000B0b0");
  let guardian: Address;

  async function asAccount(from: Address, fn: () => Promise<Hex>): Promise<void> {
    await testClient.impersonateAccount({ address: from });
    await testClient.setBalance({ address: from, value: parseEther("10") });
    const hash = await fn();
    await testClient.mine({ blocks: 1 });
    const r = await publicClient.waitForTransactionReceipt({ hash });
    await testClient.stopImpersonatingAccount({ address: from });
    if (r.status !== "success") throw new Error(`tx from ${from} reverted`);
  }

  async function send(from: Address, to: Address, data: Hex) {
    await asAccount(from, () => testClient.request({ method: "eth_sendTransaction", params: [{ from, to, data }] } as any) as Promise<Hex>);
  }

  async function warp(seconds: number) {
    await testClient.increaseTime({ seconds });
    await testClient.mine({ blocks: 1 });
  }

  async function newSafe(pk: VirtualPasskey): Promise<Address> {
    const safe = (await passkeyNativeAddress(passkeyCoords(pk))).address;
    await testClient.setBalance({ address: safe, value: parseEther("1") });
    return safe;
  }

  async function deployProxy(pk: VirtualPasskey): Promise<Address> {
    const { encodeFunctionData } = await import("viem");
    const c = passkeyCoords(pk);
    await send(proposer, SAFE_WEBAUTHN_SIGNER_FACTORY, encodeFunctionData({ abi: SIGNER_FACTORY_ABI, functionName: "createSigner", args: [BigInt(c.x), BigInt(c.y), VERIFIERS] }));
    return (await passkeyProxyAddress(c)).proxyAddress;
  }

  async function proposeAndExecute(caseLabel: string, safe: Address, owners: Address[]) {
    const { encodeFunctionData } = await import("viem");
    const caseId = keccak256(toHex(caseLabel));
    await send(proposer, guardian, encodeFunctionData({ abi: GUARDIAN_ABI, functionName: "propose", args: [caseId, safe, owners] }));
    await warp(VETO_DELAY);
    await send(randomAddress(), guardian, encodeFunctionData({ abi: GUARDIAN_ABI, functionName: "execute", args: [caseId, owners] }));
  }

  beforeAll(async () => {
    useForkEnv();
    // Deploy the guardian into the fork: admin, 3-day admin delay, SRM 3-day, 12h veto, 10/day.
    const args = encodeAbiParameters(
      [{ type: "address" }, { type: "uint48" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "address[]" }, { type: "address[]" }],
      [admin, 3 * 86400, DEFAULT_RECOVERY_MODULE, BigInt(VETO_DELAY), 10n, [proposer], [admin]]
    );
    const deployer = randomAddress();
    await testClient.impersonateAccount({ address: deployer });
    await testClient.setBalance({ address: deployer, value: parseEther("10") });
    const hash = (await testClient.request({
      method: "eth_sendTransaction",
      params: [{ from: deployer, data: (guardianBytecode() + args.slice(2)) as Hex, gas: toHex(5_000_000) }],
    } as any)) as Hex;
    await testClient.mine({ blocks: 1 });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    guardian = getAddress(receipt.contractAddress!);
    process.env.RECOVERY_GUARDIAN_ADDRESS = guardian;
    delete process.env.RECOVERY_MODULE_ADDRESS;

  }, 120_000);

  it("switches recovery on inside the op that deploys the Safe, then hands the Safe to a new passkey", async () => {
    const A = createVirtualPasskey(); // lost phone
    const C = createVirtualPasskey(); // new phone
    const safe = await newSafe(A);

    const before = await getRecoveryStatus(CHAIN, safe);
    expect(before).toMatchObject({ configured: true, supported: true, deployed: false, enabled: false });

    // First send on this chain: deploy + enable recovery + the send, one signature.
    const recipient = randomAddress();
    const prep = await prepareOperation({
      chainId: CHAIN,
      account: nativeRef(A, safe),
      calls: [{ to: recipient, value: "1000" }],
      intent: { type: "enable_recovery" },
      gas: { mode: "sponsored" },
    });
    expect(prep.deployed).toBe(false);
    const res = await submitOperation({ ticketId: prep.ticketId, signer: { kind: "shared" }, authProof: A.signHash(prep.hashToSign) });
    expect(res.success).toBe(true);
    expect(await publicClient.getBalance({ address: recipient })).toBe(1000n);

    const on = await getRecoveryStatus(CHAIN, safe);
    expect(on).toMatchObject({ deployed: true, moduleEnabled: true, guardianSet: true, enabled: true, guardiansCount: 1, threshold: 1, pending: null });

    // Repeating the intent on an already-enabled Safe adds no calls.
    await expect(
      prepareOperation({ chainId: CHAIN, account: nativeRef(A, safe), intent: { type: "enable_recovery" } })
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Passkey A is lost. Rift: new passkey's proxy, propose, veto window, execute.
    const proxyC = await deployProxy(C);
    await proposeAndExecute("case-e2e-1", safe, [proxyC]);

    const pending = await getRecoveryStatus(CHAIN, safe);
    expect(pending.pending).not.toBeNull();
    expect(pending.pending!.newOwners).toEqual([proxyC]);
    const latest = await publicClient.getBlock();
    expect(pending.pending!.executableAt).toBeGreaterThan(Number(latest.timestamp));

    // SRM grace period (3 days), then anyone finalizes.
    await warp(pending.pending!.executableAt - Number(latest.timestamp) + 1);
    const { encodeFunctionData } = await import("viem");
    await send(randomAddress(), DEFAULT_RECOVERY_MODULE, encodeFunctionData({ abi: SRM_ABI, functionName: "finalizeRecovery", args: [safe] }));

    const owners = await getOwners(CHAIN, safe);
    expect(owners.owners).toEqual([proxyC]);
    expect((await getRecoveryStatus(CHAIN, safe)).pending).toBeNull();
    // Recovery stays on for the next time.
    expect((await getRecoveryStatus(CHAIN, safe)).enabled).toBe(true);

    // The new passkey sends as an extra (proxy) passkey of the same native account.
    const r2 = randomAddress();
    const sendC = await prepareOperation({ chainId: CHAIN, account: nativeRef(A, safe, [C]), calls: [{ to: r2, value: "77" }] });
    const okC = await submitOperation({ ticketId: sendC.ticketId, signer: { address: proxyC, kind: "proxy" }, authProof: C.signHash(sendC.hashToSign) });
    expect(okC.success).toBe(true);
    expect(await publicClient.getBalance({ address: r2 })).toBe(77n);

    // The lost passkey can't sign any more.
    const sendA = await prepareOperation({ chainId: CHAIN, account: nativeRef(A, safe), calls: [{ to: r2, value: "1" }] });
    await expect(
      submitOperation({ ticketId: sendA.ticketId, signer: { address: SAFE_WEBAUTHN_SHARED_SIGNER, kind: "shared" }, authProof: A.signHash(sendA.hashToSign) })
    ).rejects.toMatchObject({ code: "SIGNER_NOT_OWNER" });
  }, 240_000);

  it("enables recovery on an already-deployed Safe, and the owner cancels a recovery they didn't ask for", async () => {
    const A = createVirtualPasskey();
    const attackerKey = createVirtualPasskey();
    const safe = await newSafe(A);

    // Deploy first, without recovery.
    const dep = await prepareOperation({ chainId: CHAIN, account: nativeRef(A, safe), calls: [{ to: randomAddress(), value: "1" }], gas: { mode: "sponsored" } });
    expect((await submitOperation({ ticketId: dep.ticketId, signer: { kind: "shared" }, authProof: A.signHash(dep.hashToSign) })).success).toBe(true);
    expect((await getRecoveryStatus(CHAIN, safe)).enabled).toBe(false);

    // Settings → "Turn on recovery": just the intent.
    const en = await prepareOperation({ chainId: CHAIN, account: nativeRef(A, safe), intent: { type: "enable_recovery" }, gas: { mode: "sponsored" } });
    expect((await submitOperation({ ticketId: en.ticketId, signer: { kind: "shared" }, authProof: A.signHash(en.hashToSign) })).success).toBe(true);
    expect((await getRecoveryStatus(CHAIN, safe)).enabled).toBe(true);

    // Someone gets a recovery through Rift's checks for this wallet.
    const proxyX = await deployProxy(attackerKey);
    await proposeAndExecute("case-e2e-hostile", safe, [proxyX]);
    expect((await getRecoveryStatus(CHAIN, safe)).pending).not.toBeNull();

    // The real owner still has passkey A: one tap cancels it.
    const cancel = await prepareOperation({ chainId: CHAIN, account: nativeRef(A, safe), intent: { type: "cancel_recovery" }, gas: { mode: "sponsored" } });
    expect((await submitOperation({ ticketId: cancel.ticketId, signer: { kind: "shared" }, authProof: A.signHash(cancel.hashToSign) })).success).toBe(true);
    expect((await getRecoveryStatus(CHAIN, safe)).pending).toBeNull();

    await warp(4 * 86400);
    const { encodeFunctionData } = await import("viem");
    await expect(
      send(randomAddress(), DEFAULT_RECOVERY_MODULE, encodeFunctionData({ abi: SRM_ABI, functionName: "finalizeRecovery", args: [safe] }))
    ).rejects.toThrow();
    expect((await getOwners(CHAIN, safe)).owners).toEqual([SAFE_WEBAUTHN_SHARED_SIGNER]);
  }, 240_000);

  it("refuses recovery intents when recovery isn't configured", async () => {
    const saved = process.env.RECOVERY_GUARDIAN_ADDRESS;
    delete process.env.RECOVERY_GUARDIAN_ADDRESS;
    try {
      const A = createVirtualPasskey();
      const safe = await newSafe(A);
      const err = await prepareOperation({ chainId: CHAIN, account: nativeRef(A, safe), intent: { type: "enable_recovery" } }).catch((e) => e);
      expect(err).toBeInstanceOf(PasskeyError);
      expect((err as PasskeyError).code).toBe("RECOVERY_UNAVAILABLE");
      expect(await getRecoveryStatus(CHAIN, safe)).toMatchObject({ configured: false, enabled: false });
    } finally {
      process.env.RECOVERY_GUARDIAN_ADDRESS = saved;
    }
  });
});
