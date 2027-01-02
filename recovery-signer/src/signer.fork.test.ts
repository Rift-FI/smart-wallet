/**
 * The signer's HTTP API against an anvil fork of Base with the real Social
 * Recovery Module and a RiftRecoveryGuardian deployed into the fork.
 *
 *   ~/.foundry/bin/anvil --fork-url https://mainnet.base.org --port 8546
 *   (cd ../contracts && forge build)
 *   ANVIL_RPC_URL=http://127.0.0.1:8546 npx vitest run
 */

import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPublicClient,
  createTestClient,
  encodeAbiParameters,
  encodeFunctionData,
  getAddress,
  http,
  keccak256,
  parseEther,
  toHex,
  type Address,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
import { createApp } from "./server";
import { RecoverySigner, loadConfig } from "./signer";

const RPC = process.env.ANVIL_RPC_URL || "http://127.0.0.1:8546";
const SRM = getAddress("0x00480F5ecC008995469fA7e12c70Ef3DC9FEe7fD");
const SHARED_SIGNER = getAddress("0x94a4F6affBd8975951142c3999aEAB7ecee555c2");
const SAFE_L2 = getAddress("0x29fcB43b46531BcA003ddC8FCB67FFE91900C762");
const PROXY_FACTORY = getAddress("0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67");
// anvil's well-known dev key #0: test-only.
const TEST_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex;
// anvil's dev key #1: test-only sentinel.
const SENTINEL_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex;
// Nothing listens here: every sponsored send fails, so the fallback path runs.
const DEAD_BUNDLER = "http://127.0.0.1:1";
const TOKEN = "t".repeat(40);

async function anvilUp(): Promise<boolean> {
  try {
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) });
    return r.ok;
  } catch {
    return false;
  }
}
const up = await anvilUp();

describe.skipIf(!up)("recovery signer on a Base fork", () => {
  const pc = createPublicClient({ chain: base, transport: http(RPC) });
  const tc = createTestClient({ chain: base, mode: "anvil", transport: http(RPC) });
  const proposer = privateKeyToAccount(TEST_KEY).address;
  const sentinel = privateKeyToAccount(SENTINEL_KEY).address;
  const env = (guardian: Address) =>
    ({ PROPOSER_PRIVATE_KEY: TEST_KEY, SENTINEL_PRIVATE_KEY: SENTINEL_KEY, GUARDIAN_ADDRESS: guardian, RECOVERY_CHAINS: "8453", RPC_URL_8453: RPC, BASE_BUNDLER_URL: DEAD_BUNDLER }) as any;
  let guardian: Address;
  let safe: Address;
  let url: string;
  let close: () => void;

  async function sendAs(from: Address, to: Address | undefined, data: Hex): Promise<Address | null> {
    await tc.impersonateAccount({ address: from });
    await tc.setBalance({ address: from, value: parseEther("10") });
    const hash = (await tc.request({ method: "eth_sendTransaction", params: [{ from, ...(to ? { to } : {}), data, gas: toHex(6_000_000) }] } as any)) as Hex;
    await tc.mine({ blocks: 1 });
    const r = await pc.waitForTransactionReceipt({ hash });
    await tc.stopImpersonatingAccount({ address: from });
    if (r.status !== "success") throw new Error("reverted");
    return r.contractAddress ? getAddress(r.contractAddress) : null;
  }

  const call = async (method: "GET" | "POST", p: string, body?: unknown, auth = true) => {
    const r = await fetch(url + p, {
      method,
      headers: { "content-type": "application/json", ...(auth ? { authorization: `Bearer ${TOKEN}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: (await r.json()) as any };
  };

  const warp = async (s: number) => {
    await tc.increaseTime({ seconds: s });
    await tc.mine({ blocks: 1 });
  };

  beforeAll(async () => {
    // Role holders as in production: each key AND its Safe.
    const probe = new RecoverySigner(loadConfig(env(SRM)));
    const p = await probe.roleAddresses("proposer", 8453);
    const sn = await probe.roleAddresses("sentinel", 8453);
    const art = JSON.parse(readFileSync(path.join(__dirname, "../../contracts/out/RiftRecoveryGuardian.sol/RiftRecoveryGuardian.json"), "utf8"));
    const args = encodeAbiParameters(
      [{ type: "address" }, { type: "uint48" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "address[]" }, { type: "address[]" }],
      [getAddress("0x00000000000000000000000000000000000a11CE"), 259200, SRM, 43200n, 10n, [p.safe, p.key], [sn.safe, sn.key]]
    );
    guardian = (await sendAs(getAddress("0x000000000000000000000000000000000000dE91"), undefined, (art.bytecode.object + args.slice(2)) as Hex))!;
    await tc.setBalance({ address: proposer, value: parseEther("5") });
    await tc.setBalance({ address: sentinel, value: parseEther("5") });

    // A Safe owned by the shared signer with recovery switched on (as its passkey op would).
    const setup = encodeFunctionData({
      abi: [{ type: "function", name: "setup", stateMutability: "nonpayable", inputs: [{ type: "address[]" }, { type: "uint256" }, { type: "address" }, { type: "bytes" }, { type: "address" }, { type: "address" }, { type: "uint256" }, { type: "address" }], outputs: [] }],
      functionName: "setup",
      args: [[SHARED_SIGNER], 1n, "0x0000000000000000000000000000000000000000", "0x", "0x0000000000000000000000000000000000000000", "0x0000000000000000000000000000000000000000", 0n, "0x0000000000000000000000000000000000000000"],
    });
    const salt = BigInt(keccak256(toHex(`signer-test-${Date.now()}`)));
    const created = encodeFunctionData({
      abi: [{ type: "function", name: "createProxyWithNonce", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "bytes" }, { type: "uint256" }], outputs: [{ type: "address" }] }],
      functionName: "createProxyWithNonce",
      args: [SAFE_L2, setup, salt],
    });
    const sim = await pc.simulateContract({
      address: PROXY_FACTORY,
      abi: [{ type: "function", name: "createProxyWithNonce", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "bytes" }, { type: "uint256" }], outputs: [{ type: "address" }] }],
      functionName: "createProxyWithNonce",
      args: [SAFE_L2, setup, salt],
      account: proposer,
    });
    safe = getAddress(sim.result as Address);
    await sendAs(proposer, PROXY_FACTORY, created);
    await sendAs(safe, safe, encodeFunctionData({ abi: [{ type: "function", name: "enableModule", stateMutability: "nonpayable", inputs: [{ type: "address" }], outputs: [] }], functionName: "enableModule", args: [SRM] }));
    await sendAs(safe, SRM, encodeFunctionData({ abi: [{ type: "function", name: "addGuardianWithThreshold", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "uint256" }], outputs: [] }], functionName: "addGuardianWithThreshold", args: [guardian, 1n] }));

    const signer = new RecoverySigner(loadConfig(env(guardian)));
    const server = createApp(signer, TOKEN).listen(0);
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => server.close();
  }, 180_000);

  afterAll(() => close?.());

  it("rejects calls without the token; health is public and shows nothing secret", async () => {
    expect((await call("POST", "/v1/propose", {}, false)).status).toBe(401);
    const h = await call("GET", "/health", undefined, false);
    expect(h.status).toBe(200);
    expect(h.body.proposer).toBe(proposer);
    expect(h.body.chains["8453"].guardianDeployed).toBe(true);
    expect(JSON.stringify(h.body)).not.toContain(TEST_KEY.slice(2, 20));
  });

  it("validates input and refuses chains that aren't enabled", async () => {
    const bad = await call("POST", "/v1/propose", { chainId: 8453, caseId: "0x12", wallet: safe, passkey: { x: "1", y: "2" } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toBe("VALIDATION_ERROR");
    const chain = await call("POST", "/v1/propose", { chainId: 137, caseId: keccak256(toHex("x")), wallet: safe, passkey: { x: "1", y: "2" } });
    expect(chain.body.error).toBe("UNSUPPORTED_CHAIN");
  });

  it("sentinel vetoes a proposal (sponsored send fails → plain transaction from the key)", async () => {
    const caseId = keccak256(toHex("signer-veto-case"));
    const passkey = { x: BigInt(keccak256(toHex(`vx-${Date.now()}`))).toString(), y: BigInt(keccak256(toHex(`vy-${Date.now()}`))).toString() };
    const p = await call("POST", "/v1/propose", { chainId: 8453, caseId, wallet: safe, passkey });
    expect(p.body.data.status).toBe("proposed");
    const v = await call("POST", "/v1/veto", { chainId: 8453, caseId });
    expect(v.status).toBe(200);
    expect(v.body.data.status).toBe("vetoed");
    expect(v.body.data.vetoTx).toMatch(/^0x/);
    const again = await call("POST", "/v1/veto", { chainId: 8453, caseId });
    expect(again.body.data.vetoTx).toBeNull();
    await warp(43200);
    const ex = await call("POST", "/v1/execute", { chainId: 8453, caseId, newOwners: [p.body.data.newOwners[0]] });
    expect(ex.body.error).toBe("NOT_PROPOSED");
  }, 180_000);

  it("pause: no gas anywhere → RELAY_UNAVAILABLE; with gas on the key it pauses", async () => {
    await tc.setBalance({ address: sentinel, value: 0n });
    const dry = await call("POST", "/v1/pause", { chainId: 8453 });
    expect(dry.status).toBe(503);
    expect(dry.body.error).toBe("RELAY_UNAVAILABLE");
    await tc.setBalance({ address: sentinel, value: parseEther("1") });
    const ok = await call("POST", "/v1/pause", { chainId: 8453 });
    expect(ok.body.data.paused).toBe(true);
    const blocked = await call("POST", "/v1/propose", { chainId: 8453, caseId: keccak256(toHex("while-paused")), wallet: safe, passkey: { x: "5", y: "6" } });
    expect(blocked.body.error).toBe("TX_REVERTED");
    // Admin unpauses (here: impersonated) so the next test runs.
    await sendAs(getAddress("0x00000000000000000000000000000000000a11CE"), guardian, encodeFunctionData({ abi: [{ type: "function", name: "unpause", stateMutability: "nonpayable", inputs: [], outputs: [] }], functionName: "unpause" }));
  }, 180_000);

  it("propose (deploys the passkey proxy) → execute after 12h → finalize after 3 days hands the Safe over", async () => {
    const caseId = keccak256(toHex("signer-case-1"));
    const passkey = { x: BigInt(keccak256(toHex(`px-${Date.now()}`))).toString(), y: BigInt(keccak256(toHex(`py-${Date.now()}`))).toString() };

    const p = await call("POST", "/v1/propose", { chainId: 8453, caseId, wallet: safe, passkey });
    expect(p.status).toBe(200);
    expect(p.body.data.status).toBe("proposed");
    expect(p.body.data.proxyTx).toMatch(/^0x/);
    const proxy: Address = p.body.data.newOwners[0];
    expect((await pc.getCode({ address: proxy }))?.length).toBeGreaterThan(2);

    // Idempotent.
    const again = await call("POST", "/v1/propose", { chainId: 8453, caseId, wallet: safe, passkey });
    expect(again.body.data.proposeTx).toBeNull();

    // A different passkey for the same case is refused, never answered with an owner the chain doesn't hold.
    const other = await call("POST", "/v1/propose", { chainId: 8453, caseId, wallet: safe, passkey: { x: "7", y: "8" } });
    expect(other.status).toBe(409);
    expect(other.body.error).toBe("CASE_CONFLICT");

    const early = await call("POST", "/v1/execute", { chainId: 8453, caseId, newOwners: [proxy] });
    expect(early.body.error).toBe("NOT_READY");

    await warp(43200);
    const ex = await call("POST", "/v1/execute", { chainId: 8453, caseId, newOwners: [proxy] });
    expect(ex.status).toBe(200);
    expect(ex.body.data.status).toBe("executed");

    const st = await call("GET", `/v1/state/8453/${safe}`);
    expect(st.body.data.pending.newOwners).toEqual([proxy]);

    const earlyFin = await call("POST", "/v1/finalize", { chainId: 8453, wallet: safe });
    expect(earlyFin.body.error).toBe("NOT_READY");

    await warp(3 * 86400 + 1);
    const fin = await call("POST", "/v1/finalize", { chainId: 8453, wallet: safe });
    expect(fin.status).toBe(200);
    expect(fin.body.data.owners).toEqual([proxy]);
    expect(fin.body.data.pending).toBeNull();

    const prop = await call("GET", `/v1/proposal/8453/${caseId}`);
    expect(prop.body.data.status).toBe("executed");
  }, 180_000);
});
