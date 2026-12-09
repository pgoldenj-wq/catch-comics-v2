/**
 * GET /api/ebay?isbn=ISBN13&title=TITLE
 *
 * Product-page eBay marketplace lookup.
 *
 * Strategy:
 *   1. ISBN search first (if isbn param provided) — highly precise, avoids
 *      false positives from ambiguous comic titles.
 *   2. Title search fallback — for items without ISBNs (single issues, etc.)
 *      Uses title + format keyword to narrow results.
 *
 * Filtering:
 *   - Title-derived rows must pass listingMatchesProduct() — they are keyword
 *     hits, not edition matches, and used to put a different book at the top
 *     of the price table (Vol. 2 shown as the cheapest offer for Vol. 1).
 *     ISBN rows are edition-anchored and are never gated.
 *   - eBay category 259104 (Comics & Graphic Novels) — enforced in searchListings()
 *   - FCBD and non-comic terms — filtered in lib/ebay.ts
 *   - "Lot of" / bundle listings — filtered here (too noisy for single-item comparison)
 *   - Broken/parts/incomplete listings — filtered here
 *
 * Caching: 1 hour per (isbn|title) key — eBay prices are volatile but cache
 *   prevents hammering the API during heavy traffic on popular product pages.
 *   That cache is per instance, so the response is also CDN-cached for 10 min
 *   (lib/http/cachePolicy): on 7 Dec 2026 a crawl drove 133k invocations here
 *   and exhausted the eBay quota, so real visitors got no eBay rows (429s).
 *   Errors are absorbed for one minute only.
 *
 * Marketplace: EBAY_GB only (UK prices, GBP).
 *
 * Security: server-only (EBAY_CLIENT_ID / EBAY_CLIENT_SECRET never exposed to client).
 */

import { NextRequest, NextResponse } from 'next/server'
import { searchListings, EbayListing } from '@/lib/ebay'
import { TTLCache } from '@/lib/cache'
import { CDN_LIVE_LISTINGS, CDN_TRANSIENT } from '@/lib/http/cachePolicy'
import { enforceRateLimit } from '@/lib/security/rateLimit'
import { normalizeIsbn13 } from '@/lib/identity/isbn'
import { listingMatchesProduct, titleSupplementAllowed } from '@/lib/listings/productRelevance'

// Module-level 1-hour cache — shared across warm serverless instances
const ebayProductCache = new TTLCache<EbayListing[]>(60 * 60 * 1000)

// Phrases that indicate a listing is not a clean single-item sale
const LOT_BUNDLE_PATTERNS = [
  /\blot of\b/i,
  /\bjob lot\b/i,
  /\bbundle of\b/i,
  /\bset of\b/i,
  /\bcollection of\b/i,
  /\s[xX]\d+\b/,          // quantity suffix: "Comics x5", "lot x10" — requires leading space so "X2: X-Men United" and "X-23" are not rejected
  /\b\d+ comics\b/i,
  /\b\d+ books\b/i,
  /\bparts only\b/i,
  /\bfor parts\b/i,
  /\bincomplete\b/i,
  /\bno cover\b/i,
  /\bmissing pages\b/i,
]

function isLotOrBundle(title: string): boolean {
  return LOT_BUNDLE_PATTERNS.some(rx => rx.test(title))
}

function filterListings(listings: EbayListing[]): EbayListing[] {
  return listings.filter(l => !isLotOrBundle(l.title))
}

export const runtime = 'nodejs' // Buffer required for OAuth Basic auth in lib/ebay.ts

export async function GET(req: NextRequest) {
  // eBay Browse is a live external API — throttle to stop scripted cost abuse.
  const limited = await enforceRateLimit(req, 'ebay', 40)
  if (limited) return limited

  const { searchParams } = new URL(req.url)
  const isbnRaw = (searchParams.get('isbn')  || '').trim()
  const title   = (searchParams.get('title') || '').trim()

  // An ISBN-keyed price claim is only as trustworthy as the ISBN. This route
  // used to pass the raw param straight to eBay as a keyword, so a mistyped or
  // fabricated identifier produced a price attributed to a specific edition.
  // Untrusted input is treated as no ISBN at all: it never keys the cache and
  // never keys a search. Behaviour is strictly narrower than before — an
  // invalid ISBN previously still reached the title path via the <3 merge
  // below, so nothing that used to work stops working.
  const isbn = normalizeIsbn13(isbnRaw)

  if (!isbn && !title) {
    return NextResponse.json({ error: 'isbn or title required' }, { status: 400 })
  }

  // Cache key: prefer the NORMALISED ISBN (deterministic — hyphenated and bare
  // forms of one identifier share an entry), fall back to normalised title.
  const cacheKey = isbn
    ? `ebay:isbn:${isbn}`
    : `ebay:title:${title.toLowerCase().replace(/\s+/g, ' ')}`

  const cached = ebayProductCache.get(cacheKey)
  if (cached) {
    return NextResponse.json({ listings: cached, source: 'cache' }, { headers: { 'Cache-Control': CDN_LIVE_LISTINGS } })
  }

  try {
    let listings: EbayListing[] = []

    if (isbn) {
      // ISBN search — most precise. eBay sellers frequently include ISBNs in titles
      // or use the ISBN field. Category 259104 + ISBN query gives very clean results.
      listings = await searchListings(isbn, 'EBAY_GB', 20)

      // Only when the ISBN search found NOTHING, supplement with a title
      // search (some listings don't include the ISBN). Once an edition-
      // anchored row exists, a keyword row can only add a different printing
      // or edition — see titleSupplementAllowed().
      //
      // A keyword hit is not an edition match. These rows are merged into a
      // price-sorted table, so an unchecked one becomes "the cheapest offer"
      // for a book it is not — see lib/listings/productRelevance. Gate them
      // against our own title; the ISBN rows above are never gated.
      if (titleSupplementAllowed(listings.length) && title) {
        const titleResults = await searchListings(title, 'EBAY_GB', 20)
        // Merge, dedup by itemId
        const seen = new Set(listings.map(l => l.itemId))
        for (const l of titleResults) {
          if (!seen.has(l.itemId) && listingMatchesProduct(l.title, title)) {
            listings.push(l)
            seen.add(l.itemId)
          }
        }
      }
    } else {
      // No ISBN — title-only search
      // Every row here is a keyword hit with nothing anchoring it to an
      // edition, so the same gate applies.
      listings = (await searchListings(title, 'EBAY_GB', 20))
        .filter(l => listingMatchesProduct(l.title, title))
    }

    // Apply additional product-page filters
    listings = filterListings(listings)

    // Sort: Buy-It-Now first (actionable), then by price ascending within each group.
    // Auctions are surfaced but deprioritised — buyer can't reliably plan on winning them.
    listings = listings
      .sort((a, b) => {
        if (a.buyItNow !== b.buyItNow) return a.buyItNow ? -1 : 1
        return a.price.value - b.price.value
      })
      .slice(0, 8)

    ebayProductCache.set(cacheKey, listings)

    return NextResponse.json({ listings, source: 'live' }, { headers: { 'Cache-Control': CDN_LIVE_LISTINGS } })
  } catch (err) {
    // Graceful degradation — product page must never fail because eBay is down.
    // Log the detail server-side; return a generic marker to the client so no
    // internal error text leaks into the public response.
    console.error('[/api/ebay] eBay API error:', err)
    return NextResponse.json({ listings: [], source: 'error' }, { headers: { 'Cache-Control': CDN_TRANSIENT } })
  }
}
