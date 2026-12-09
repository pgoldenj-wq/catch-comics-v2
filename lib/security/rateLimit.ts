/**
 * Minimal fixed-window rate limiter for unauthenticated public endpoints.
 *
 * Purpose: stop scripted abuse from hammering paid/external APIs (eBay, Comic
 * Vine) or expensive DB work and running up the Vercel / vendor bill. Limits are
 * deliberately generous so a normal human — even several behind one NAT'd IP —
 * never hits them; only automated floods do.
 *
 * Backing store: process memory, one counter per (route, ip) in each serverless
 * instance. No network round trip and no Upstash command per request.
 *
 * Why not KV: the previous version spent an INCR (plus an EXPIRE for every new
 * window) on every public request. On 7 Dec 2026 a ~26-hour distributed crawl
 * turned that into most of the 614k Upstash commands used that day, which
 * exhausted the free plan's 500k monthly quota. Once Upstash refused commands
 * the limiter failed open anyway, so it used up the quota and then protected
 * nothing — and took the ComicVine cache and Cost Guard's store down with it.
 *
 * Trade-off: each instance counts on its own, so one caller spread across N
 * warm instances can make up to N × limit requests per window. Fluid compute
 * reuses instances heavily, so the limit still bites on a single-source flood,
 * which is what it is for. A crawl spread over hundreds of IPs is not a rate
 * limiter's job: CDN caching at the route absorbs that (see
 * app/api/comic/search/route.ts).
 *
 * Fail-open by design: if the kill-switch is set the request is ALLOWED. A
 * limiter must never take the site down — under-blocking is safe,
 * over-blocking breaks real users.
 *
 *   Kill-switch: set RATE_LIMIT_DISABLED=1 to bypass entirely.
 *
 * Reference: OWASP API Security Top 10 API4:2023 (Unrestricted Resource
 * Consumption); OWASP ASVS 11.1.4 (anti-automation).
 */

import { NextResponse } from 'next/server'

function killSwitchOn(): boolean {
  return process.env.RATE_LIMIT_DISABLED === '1'
}

/** Best-effort client IP. On Vercel, x-forwarded-for is set by the platform. */
export function clientIp(req: Request): string {
  const xff = req.headers.get('x-forwarded-for')
  if (xff) return xff.split(',')[0]!.trim()
  const real = req.headers.get('x-real-ip')
  if (real) return real.trim()
  return 'unknown'
}

export interface RateLimitResult {
  ok: boolean
  limit: number
  remaining: number
  /** Seconds until the current window resets (only meaningful when !ok). */
  retryAfter: number
}

// ── Per-instance counters ────────────────────────────────────────────────────

interface Bucket {
  /** Index of the fixed window this count belongs to (epoch seconds / window). */
  window: number
  count: number
}

/** Caps memory under a wide crawl; the oldest counters are dropped first. */
const MAX_TRACKED = 20_000
const buckets = new Map<string, Bucket>()

function makeRoom(currentWindowOf: (windowSec: number) => number): void {
  if (buckets.size < MAX_TRACKED) return
  // Drop counters from finished windows first. Keys end in ":<windowSec>".
  for (const [key, b] of buckets) {
    const windowSec = Number(key.slice(key.lastIndexOf(':') + 1))
    if (b.window !== currentWindowOf(windowSec)) buckets.delete(key)
  }
  // Still full (a flood inside one window): forget the oldest. They restart
  // from zero — under-blocking, never over-blocking.
  const excess = buckets.size - MAX_TRACKED + 1
  if (excess > 0) {
    let n = 0
    for (const key of buckets.keys()) {
      buckets.delete(key)
      if (++n >= excess) break
    }
  }
}

/**
 * Consume one token for `identifier` in a fixed `windowSec` window.
 * Always resolves; never throws.
 */
export async function rateLimit(opts: {
  identifier: string
  limit: number
  windowSec: number
  /** For tests only. */
  nowMs?: number
}): Promise<RateLimitResult> {
  const { identifier, limit, windowSec } = opts

  if (killSwitchOn()) {
    return { ok: true, limit, remaining: limit, retryAfter: 0 }
  }

  const nowSec = Math.floor((opts.nowMs ?? Date.now()) / 1000)
  const windowOf = (w: number) => Math.floor(nowSec / w)
  const window = windowOf(windowSec)
  const key = `${identifier}:${windowSec}`

  let bucket = buckets.get(key)
  if (!bucket || bucket.window !== window) {
    if (!bucket) makeRoom(windowOf)
    bucket = { window, count: 0 }
    buckets.set(key, bucket)
  }
  bucket.count += 1

  if (bucket.count > limit) {
    const retryAfter = windowSec - (nowSec % windowSec)
    return { ok: false, limit, remaining: 0, retryAfter }
  }
  return { ok: true, limit, remaining: Math.max(0, limit - bucket.count), retryAfter: 0 }
}

/** For tests only: forget every counter. */
export function resetRateLimitsForTest(): void {
  buckets.clear()
}

/**
 * Convenience guard for route handlers. Returns a 429 NextResponse when the
 * caller is over the limit, or `null` to proceed. Usage:
 *
 *   const limited = await enforceRateLimit(req, 'ebay', 40)
 *   if (limited) return limited
 */
export async function enforceRateLimit(
  req: Request,
  route: string,
  limit: number,
  windowSec = 60,
): Promise<NextResponse | null> {
  const result = await rateLimit({
    identifier: `${route}:${clientIp(req)}`,
    limit,
    windowSec,
  })
  if (result.ok) return null

  return NextResponse.json(
    { error: 'Too many requests. Please slow down and try again shortly.' },
    {
      status: 429,
      headers: {
        'Retry-After': String(result.retryAfter),
        'X-RateLimit-Limit': String(result.limit),
        'X-RateLimit-Remaining': '0',
        // Never let a CDN keep a refusal meant for one caller.
        'Cache-Control': 'private, no-store',
      },
    },
  )
}
