import { CircuitBreaker, RateLimiter } from './utils';
import { PasskeyError } from './passkey/errors';

// Shared rate limiter and circuit breakers for all routers.
// Every caller is the Rift backend (requireInternalToken), so all users share
// one IP here. 1000/min per IP throttled every user at once (WalletConnect
// pair/sessions and fee estimates 429ed). This is only a runaway guard.
const RATE_LIMIT_PER_MIN = Number(process.env.RATE_LIMIT_PER_MIN) || 20000;
const rateLimiter = new RateLimiter(RATE_LIMIT_PER_MIN, 60000);
/**
 * One circuit breaker per (service, chain).
 *
 * These were two process-wide singletons, so three failed reads against a
 * single chain's RPC stopped transfers on every OTHER chain too, for every
 * caller, for a minute. We run on free public RPC endpoints that drop
 * requests under load, so that fired routinely and read as a total outage.
 *
 * A typed PasskeyError never counts toward opening: those are deliberate
 * answers (bad input, not migrated, nothing to spend), and letting them trip
 * a breaker meant ordinary refusals could take the service down for everyone.
 * Only an untyped throw — an RPC that timed out or returned nothing — does.
 */
const isOutage = (e: unknown) => !(e instanceof PasskeyError);
const breakers = new Map<string, CircuitBreaker>();
const breakerFor = (kind: 'paymaster' | 'rpc', chainId: number, max: number, resetMs: number) => {
  const key = `${kind}:${chainId}`;
  let b = breakers.get(key);
  if (!b) {
    b = new CircuitBreaker(max, resetMs, isOutage, `chain ${chainId}`);
    breakers.set(key, b);
  }
  return b;
};

export const paymasterCircuitBreaker = (chainId: number) => breakerFor('paymaster', chainId, 8, 30000);
export const rpcCircuitBreaker = (chainId: number) => breakerFor('rpc', chainId, 8, 20000);
export const circuitBreakerStates = () =>
  Object.fromEntries([...breakers].map(([k, b]) => [k, b.getState()]));

// Loosely typed on purpose: route handlers keep their inferred return types.
export const checkRateLimit = (req: any, res: any, next: any) => {
  const clientIP = req.ip || req.socket.remoteAddress || 'unknown';

  if (!rateLimiter.isAllowed(clientIP)) {
    return res.status(429).json({
      success: false,
      error: 'Rate Limit Exceeded',
      message: 'Too many requests. Please try again later.',
      timestamp: new Date().toISOString(),
    });
  }

  return next();
};
