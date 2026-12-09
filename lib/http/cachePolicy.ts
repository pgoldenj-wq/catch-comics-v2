/**
 * CDN cache policies for public GET routes whose response is the same for
 * every visitor (no cookies, no personal data).
 *
 * Why these exist: every product page view fans out to several of these
 * routes from the browser. On 7 Dec 2026 a crawl re-requested the same dozen
 * product pages ~2,760 times each, and every view re-ran /api/comic/search,
 * /api/ebay and the ComicVine detail routes at the origin — 244k + 133k + 39k
 * function invocations, each one also an Observability event, a ComicVine or
 * eBay call, and (then) Redis commands. Vercel's CDN caches responses that
 * carry `s-maxage` for free, so a repeat view costs one CDN request instead.
 *
 * Product page HTML is deliberately NOT cached this way — see
 * launch/operations/COST-GUARD.md → "Why product pages stay dynamic".
 */

/** ComicVine catalogue data (volumes, issues, covers): changes rarely. */
export const CDN_CATALOGUE = 'public, s-maxage=86400, stale-while-revalidate=604800'

/** A definite "nothing found" from ComicVine: re-check hourly. */
export const CDN_CATALOGUE_MISS = 'public, s-maxage=3600, stale-while-revalidate=86400'

/**
 * Upstream unavailable (circuit open, rate limited, error): absorb a burst for
 * a minute, then try again, so an outage is never cached for long.
 */
export const CDN_TRANSIENT = 'public, s-maxage=60'

/**
 * Live marketplace listings (eBay). The route already keeps a per-instance
 * 1-hour cache; the CDN adds at most 11 minutes and makes that cache shared
 * across instances and regions, which is what protects the eBay daily quota.
 */
export const CDN_LIVE_LISTINGS = 'public, s-maxage=600, stale-while-revalidate=60'
