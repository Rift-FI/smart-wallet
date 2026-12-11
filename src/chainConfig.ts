/**
 * Per-chain configuration: viem chain objects, RPC URLs and the Pimlico
 * bundler / paymaster endpoints.
 *
 * Env (per chain, PREFIX in CHAIN_ENV_PREFIX):
 *   <PREFIX>_RPC_URL        – JSON-RPC node (falls back to a public RPC)
 *   <PREFIX>_BUNDLER_URL    – Pimlico bundler
 *   <PREFIX>_PAYMASTER_RPC  – Pimlico paymaster (sponsorship + ERC-20 quotes)
 */

import { createPublicClient, fallback, http, type Chain, type PublicClient, type Transport } from "viem";
import { arbitrum, avalanche, base, berachain, bsc, celo, mainnet, polygon } from "viem/chains";

export const CHAINS: Record<number, Chain> = {
  1: mainnet,
  8453: base,
  137: polygon,
  42220: celo,
  42161: arbitrum,
  43114: avalanche,
  56: bsc,
  80094: berachain,
};

export const CHAIN_ENV_PREFIX: Record<number, string> = {
  1: "ETHEREUM",
  8453: "BASE",
  137: "POLYGON",
  42220: "CELO",
  42161: "ARBITRUM",
  43114: "AVALANCHE",
  56: "BSC",
  80094: "BERACHAIN",
};

// Public fallbacks, used only when <PREFIX>_RPC_URL is unset. Keep these
// alive: a dead default here is silent, because the only symptom downstream
// is viem's "HTTP request failed". polygon-rpc.com (403 "tenant disabled")
// and eth.llamarpc.com (HTTP 525) both died in service and stranded funds on
// Polygon, so these match the publicnode hosts the backend already uses.
export const DEFAULT_RPC_URLS: Record<number, string> = {
  1: "https://ethereum-rpc.publicnode.com",
  8453: "https://mainnet.base.org",
  137: "https://polygon-bor-rpc.publicnode.com",
  42220: "https://forno.celo.org",
  42161: "https://arb1.arbitrum.io/rpc",
  43114: "https://api.avax.network/ext/bc/C/rpc",
  56: "https://bsc-dataseed.binance.org",
  80094: "https://rpc.berachain.com/",
};

export const SUPPORTED_CHAINS_LIST =
  "Ethereum (1), Base (8453), Polygon (137), Celo (42220), Arbitrum (42161), Avalanche (43114), BSC (56), Berachain (80094)";

export function isSupportedChain(chainId: unknown): chainId is number {
  return typeof chainId === "number" && CHAINS[chainId] !== undefined;
}

export function getChain(chainId: number): Chain {
  const chain = CHAINS[chainId];
  if (!chain) throw new Error(`Unsupported chain ID: ${chainId}`);
  return chain;
}

export function getRpcUrl(chainId: number, override?: string): string {
  if (override) return override;
  const prefix = CHAIN_ENV_PREFIX[chainId];
  const fromEnv = prefix ? process.env[`${prefix}_RPC_URL`] : undefined;
  return fromEnv || DEFAULT_RPC_URLS[chainId] || "";
}

export function getChainConfig(
  chainId: number
): { bundlerUrl: string; paymasterRPC: string; envPrefix: string } | null {
  const envPrefix = CHAIN_ENV_PREFIX[chainId];
  if (!envPrefix) return null;
  return {
    bundlerUrl: process.env[`${envPrefix}_BUNDLER_URL`] ?? "",
    paymasterRPC: process.env[`${envPrefix}_PAYMASTER_RPC`] ?? "",
    envPrefix,
  };
}

/**
 * Extra nodes tried, in order, when the primary does not answer.
 *
 * Every entry was checked against eth_chainId, eth_getCode, eth_call,
 * eth_feeHistory and eth_getBlockByNumber before being listed. Endpoints that
 * answer some of those and not others are WORSE than no backup, because the
 * fallback moves on only after a failure: rpc.flashbots.net (no eth_call),
 * celo.drpc.org (no eth_feeHistory), bsc.drpc.org, *.meowrpc.com and
 * blockpi's public endpoint were all rejected on that basis, not on taste.
 * Re-run the check before adding to this list.
 */
export const BACKUP_RPC_URLS: Record<number, string[]> = {
  1: ["https://eth.drpc.org"],
  8453: ["https://base-rpc.publicnode.com", "https://base.drpc.org"],
  137: ["https://polygon.drpc.org", "https://polygon.publicnode.com"],
  42220: ["https://celo-rpc.publicnode.com"],
  42161: ["https://arbitrum-one-rpc.publicnode.com", "https://arbitrum.drpc.org"],
  43114: ["https://avalanche-c-chain-rpc.publicnode.com", "https://avalanche.drpc.org"],
  56: ["https://bsc-rpc.publicnode.com"],
  80094: ["https://berachain-rpc.publicnode.com"],
};

/**
 * The transport for a chain: preferred URL first (explicit override, else
 * <PREFIX>_RPC_URL, else the public default), then the verified backups.
 *
 * This exists because one url per chain and no fallback is how a dead
 * provider stranded a user's funds. polygon-rpc.com started answering 403
 * and every estimate and send on Polygon failed with viem's bare "HTTP
 * request failed" -- nothing retried, nothing else was tried, and the money
 * could not move. Order is preserved (`rank: false` is viem's default), so
 * the configured node still gets every request first and the backups only
 * see traffic when it fails.
 */
export function transportFor(chainId: number, rpcUrl?: string): Transport {
  const primary = getRpcUrl(chainId, rpcUrl);
  const urls = [primary, ...(BACKUP_RPC_URLS[chainId] ?? [])].filter(
    (u, i, all) => !!u && all.indexOf(u) === i
  );
  if (urls.length === 0) return http();
  if (urls.length === 1) return http(urls[0]);
  return fallback(urls.map((u) => http(u)));
}

export function getPublicClient(chainId: number, rpcUrl?: string): PublicClient {
  return createPublicClient({
    chain: getChain(chainId),
    transport: transportFor(chainId, rpcUrl),
  }) as PublicClient;
}
