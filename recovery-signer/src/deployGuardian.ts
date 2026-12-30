/**
 * Deploy RiftRecoveryGuardian on every recovery chain through the standard
 * CREATE2 factory, paid by the proposer's sponsored Safe (no native gas).
 * Identical constructor arguments everywhere, so one address on every chain.
 *
 *   railway run --service recovery-signer -- node dist/deployGuardian.js <artifact.json> plan
 *   railway run --service recovery-signer -- node dist/deployGuardian.js <artifact.json> deploy
 *
 * Roles: proposer = [proposer Safe, proposer key], sentinel = [sentinel Safe,
 * sentinel key]. Admin = GUARDIAN_ADMIN (required). Prints addresses only.
 */

import { readFileSync } from "node:fs";
import { concat, encodeAbiParameters, getAddress, getContractAddress, isAddress, keccak256, toBytes, type Address, type Hex } from "viem";
import { RecoverySigner, loadConfig } from "./signer";

const FACTORY: Address = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const SRM_3_DAYS: Address = "0x00480F5ecC008995469fA7e12c70Ef3DC9FEe7fD";

async function main() {
  const [artifactPath, mode = "plan"] = process.argv.slice(2);
  if (!artifactPath) throw new Error("usage: deployGuardian <RiftRecoveryGuardian.json> [plan|deploy]");
  const admin = process.env.GUARDIAN_ADMIN;
  if (!admin || !isAddress(admin, { strict: false })) throw new Error("GUARDIAN_ADMIN must be an address");

  // Placeholder guardian: we only need the signer's clients and accounts here.
  const cfg = loadConfig({ ...process.env, GUARDIAN_ADDRESS: FACTORY });
  const signer = new RecoverySigner(cfg);
  if (!signer.hasRole("sentinel")) throw new Error("SENTINEL_PRIVATE_KEY is required");
  const chains = [...cfg.allowedChains];

  // Role addresses must be identical on every chain, or CREATE2 would give different guardians.
  let roles: { proposers: Address[]; sentinels: Address[] } | null = null;
  for (const id of chains) {
    const p = await signer.roleAddresses("proposer", id);
    const s = await signer.roleAddresses("sentinel", id);
    const here = { proposers: [p.safe, p.key], sentinels: [s.safe, s.key] };
    if (roles && JSON.stringify(roles) !== JSON.stringify(here)) throw new Error(`role addresses differ on chain ${id}`);
    roles = here;
  }
  if (!roles) throw new Error("no chains");

  const art = JSON.parse(readFileSync(artifactPath, "utf8"));
  const args = encodeAbiParameters(
    [{ type: "address" }, { type: "uint48" }, { type: "address" }, { type: "uint256" }, { type: "uint256" }, { type: "address[]" }, { type: "address[]" }],
    [getAddress(admin), Number(process.env.GUARDIAN_ADMIN_DELAY || 259200), SRM_3_DAYS, BigInt(process.env.GUARDIAN_VETO_DELAY || 43200), BigInt(process.env.GUARDIAN_MAX_PER_DAY || 20), roles.proposers, roles.sentinels]
  );
  const init = concat([art.bytecode.object as Hex, args]);
  const salt = keccak256(toBytes(process.env.GUARDIAN_SALT || "rift-recovery-guardian-v1"));
  const guardian = getContractAddress({ opcode: "CREATE2", from: FACTORY, salt, bytecode: init });

  console.log(`admin      ${getAddress(admin)}`);
  console.log(`proposers  ${roles.proposers.join(", ")}  (safe, key)`);
  console.log(`sentinels  ${roles.sentinels.join(", ")}  (safe, key)`);
  console.log(`guardian   ${guardian}`);

  let failed = 0;
  for (const id of chains) {
    const pc = signer.publicClient(id);
    try {
      const [srm, factory, existing] = await Promise.all([pc.getCode({ address: SRM_3_DAYS }), pc.getCode({ address: FACTORY }), pc.getCode({ address: guardian })]);
      if (!srm || srm === "0x" || !factory || factory === "0x") throw new Error("module or CREATE2 factory missing");
      if (existing && existing !== "0x") {
        console.log(`chain ${id}: already deployed`);
        continue;
      }
      if (mode !== "deploy") {
        console.log(`chain ${id}: ready to deploy`);
        continue;
      }
      const tx = await signer.send("proposer", id, FACTORY, concat([salt, init]));
      // Public RPCs can lag the node that served the receipt: re-check a few times.
      let code: Hex | undefined;
      for (let i = 0; i < 6 && (!code || code === "0x"); i++) {
        if (i) await new Promise((r) => setTimeout(r, 5000));
        code = await pc.getCode({ address: guardian });
      }
      if (!code || code === "0x") throw new Error(`tx ${tx} landed but no code at ${guardian}`);
      console.log(`chain ${id}: deployed in ${tx}`);
    } catch (e: any) {
      failed++;
      console.log(`chain ${id}: FAILED ${e?.code ?? ""} ${(e?.message || String(e)).slice(0, 300)}`);
    }
  }
  if (failed) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e?.message || e);
  process.exit(1);
});
