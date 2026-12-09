/**
 * GET /api/comic/search?q=<title>
 *
 * Searches Comic Vine volumes by title and returns the best-matching volume ID.
 * Used by the issue grid as a fallback when comicvineId is not yet set.
 *
 * The matching itself lives in lib/comicvine/title-match.ts, shared with the
 * self-heal write at PATCH /api/product/[slug]/comicvine-id. One
 * implementation means the id a caller can read here is produced by exactly
 * the code that decides what may be stored there — so reading this endpoint
 * first gains a caller nothing.
 *
 * Results cached 24 h via cvGet/cvSet (KV → TTLCache), and at the CDN (below).
 */

import { NextRequest, NextResponse } from 'next/server'
import { enforceRateLimit } from '@/lib/security/rateLimit'
import { isCircuitOpen } from '@/lib/comicvine'
import { searchVolumeByTitle } from '@/lib/comicvine/title-match'

// CDN cache policy. The answer depends on `q` alone — no cookies, no user, no
// prices — so Vercel's CDN can answer repeats without invoking this function,
// touching KV or spending a ComicVine call. On 7–8 Dec 2026 a crawl that
// re-requested the same product pages thousands of times drove 244k
// invocations here (a normal day: about 13), and every one cost KV commands.
const CACHE_MATCH = 'public, s-maxage=86400, stale-while-revalidate=604800'
const CACHE_NO_MATCH = 'public, s-maxage=3600, stale-while-revalidate=86400'
// ComicVine refused us (circuit open), so "no match" may be temporary: absorb
// the burst, but ask again in a minute.
const CACHE_TRANSIENT = 'public, s-maxage=60'

export async function GET(request: NextRequest) {
  // Comic Vine allows 200 requests/hour for the whole site, and a cache miss
  // here spends one of them.
  const limited = await enforceRateLimit(request, 'comic-search', 20)
  if (limited) return limited

  const q = request.nextUrl.searchParams.get('q')?.trim()
  if (!q) {
    return NextResponse.json({ error: 'Missing q param' }, { status: 400 })
  }

  const match = await searchVolumeByTitle(q)
  const cacheControl = match.volumeId
    ? CACHE_MATCH
    : isCircuitOpen() ? CACHE_TRANSIENT : CACHE_NO_MATCH

  return NextResponse.json(match, { headers: { 'Cache-Control': cacheControl } })
}
