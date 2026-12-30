/**
 * Rift recovery signer. Private service: every route except /health needs
 * `Authorization: Bearer $RECOVERY_SIGNER_TOKEN` (the backend's). No request
 * body or key is ever logged.
 *
 *   POST /v1/propose   { chainId, caseId, wallet, passkey: { x, y } }
 *   POST /v1/execute   { chainId, caseId, newOwners }
 *   POST /v1/finalize  { chainId, wallet }
 *   POST /v1/veto      { chainId, caseId }   (sentinel)
 *   POST /v1/pause     { chainId }           (sentinel)
 *   GET  /v1/proposal/:chainId/:caseId
 *   GET  /v1/state/:chainId/:wallet
 *   GET  /health       role addresses, per-chain guardian/paused/gas state (no auth, nothing secret)
 */

import express, { type NextFunction, type Request, type Response } from "express";
import { timingSafeEqual } from "node:crypto";
import { getAddress, isAddress, isHex, type Address, type Hex } from "viem";
import { RecoverySigner, SignerError, loadConfig } from "./signer";

export function createApp(signer: RecoverySigner, token: string) {
  if (!token || token.length < 32) throw new Error("RECOVERY_SIGNER_TOKEN must be at least 32 characters");
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "16kb" }));

  app.get("/health", async (_req, res) => {
    res.json({ ok: true, ...(await signer.health()) });
  });

  const expected = Buffer.from(`Bearer ${token}`);
  app.use((req: Request, res: Response, next: NextFunction) => {
    const got = Buffer.from(req.headers.authorization || "");
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
      res.status(401).json({ error: "UNAUTHORIZED" });
      return;
    }
    next();
  });

  const addr = (v: unknown, field: string): Address => {
    if (typeof v !== "string" || !isAddress(v, { strict: false })) throw new SignerError("VALIDATION_ERROR", `${field} must be an address`);
    return getAddress(v);
  };
  const bytes32 = (v: unknown, field: string): Hex => {
    if (typeof v !== "string" || !isHex(v) || v.length !== 66) throw new SignerError("VALIDATION_ERROR", `${field} must be bytes32 hex`);
    return v as Hex;
  };
  const coord = (v: unknown, field: string): bigint => {
    try {
      if (typeof v === "string" && /^(0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(v)) {
        const n = BigInt(v);
        if (n > 0n && n < 1n << 256n) return n;
      }
    } catch {
      /* fallthrough */
    }
    throw new SignerError("VALIDATION_ERROR", `${field} must be a uint256 (hex or decimal string)`);
  };

  const route =
    (fn: (req: Request) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      try {
        res.json({ ok: true, data: await fn(req) });
      } catch (e: any) {
        const status = e instanceof SignerError ? e.status : 500;
        const code = e instanceof SignerError ? e.code : "INTERNAL";
        if (status >= 500) console.error(`[recovery-signer] ${req.method} ${req.path} ${code}: ${e?.message}`);
        res.status(status).json({ ok: false, error: code, message: e?.message || "error" });
      }
    };

  app.post(
    "/v1/propose",
    route(async (req) => {
      const b = req.body ?? {};
      const out = await signer.propose({
        chainId: signer.chain(b.chainId),
        caseId: bytes32(b.caseId, "caseId"),
        wallet: addr(b.wallet, "wallet"),
        passkey: { x: coord(b.passkey?.x, "passkey.x"), y: coord(b.passkey?.y, "passkey.y") },
      });
      console.log(`[recovery-signer] propose chain=${b.chainId} case=${String(b.caseId).slice(0, 10)}… status=${out.status}`);
      return out;
    })
  );

  app.post(
    "/v1/execute",
    route(async (req) => {
      const b = req.body ?? {};
      if (!Array.isArray(b.newOwners) || b.newOwners.length === 0) throw new SignerError("VALIDATION_ERROR", "newOwners must be a non-empty array");
      const out = await signer.execute({
        chainId: signer.chain(b.chainId),
        caseId: bytes32(b.caseId, "caseId"),
        newOwners: b.newOwners.map((o: unknown, i: number) => addr(o, `newOwners[${i}]`)),
      });
      console.log(`[recovery-signer] execute chain=${b.chainId} case=${String(b.caseId).slice(0, 10)}… status=${out.status}`);
      return out;
    })
  );

  app.post(
    "/v1/finalize",
    route(async (req) => {
      const b = req.body ?? {};
      return signer.finalize({ chainId: signer.chain(b.chainId), wallet: addr(b.wallet, "wallet") });
    })
  );

  app.post(
    "/v1/veto",
    route(async (req) => {
      const b = req.body ?? {};
      const out = await signer.veto({ chainId: signer.chain(b.chainId), caseId: bytes32(b.caseId, "caseId") });
      console.log(`[recovery-signer] veto chain=${b.chainId} case=${String(b.caseId).slice(0, 10)}… status=${out.status}`);
      return out;
    })
  );

  app.post(
    "/v1/pause",
    route(async (req) => {
      const b = req.body ?? {};
      const out = await signer.pause({ chainId: signer.chain(b.chainId) });
      console.log(`[recovery-signer] pause chain=${b.chainId} paused=${out.paused}`);
      return out;
    })
  );

  app.get(
    "/v1/proposal/:chainId/:caseId",
    route(async (req) => signer.proposal(signer.chain(req.params.chainId), bytes32(req.params.caseId, "caseId")))
  );

  app.get(
    "/v1/state/:chainId/:wallet",
    route(async (req) => signer.recoveryState(signer.chain(req.params.chainId), addr(req.params.wallet, "wallet")))
  );

  return app;
}

if (require.main === module) {
  const cfg = loadConfig();
  const signer = new RecoverySigner(cfg);
  const app = createApp(signer, process.env.RECOVERY_SIGNER_TOKEN || "");
  const port = Number(process.env.PORT || 8080);
  app.listen(port, () => {
    console.log(
      `[recovery-signer] listening on ${port}; proposerKey=${signer.address} sentinel=${signer.hasRole("sentinel") ? "yes" : "NO"} gas=${signer.gasMode} guardian=${cfg.guardian} chains=${[...cfg.allowedChains].join(",")}`
    );
  });
}
