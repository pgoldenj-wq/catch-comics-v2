'use client'

/**
 * OffersTable — client component.
 *
 * Renders the price comparison table with "New / Used / All" tab switching.
 *
 * Each row is a real <a> element (not a div+onClick) so the full row is:
 *   - keyboard accessible (Tab + Enter)
 *   - screen-reader navigable (role=link with descriptive aria-label)
 *   - focusable with a visible ring
 *
 * Trusted-retailer rows link through /go/{listingId} for click tracking +
 * affiliate redirect. eBay Buy-It-Now rows are merged inline as marketplace
 * rows — fetched client-side from /api/ebay, shown with a marketplace badge,
 * direct external link, and a postage disclaimer.
 *
 * If eBay is unavailable the table degrades gracefully (retailer rows only).
 * While eBay is loading a subtle status line is shown below the table.
 */

import { useState, useEffect, useCallback } from 'react'
import {
  AMAZON_OFFER_DISPLAY_MAX_AGE_MS,
  AMAZON_PRICE_DISCLAIMER,
  AMAZON_CONTENT_NOTICE,
  isAmazonOfferFresh,
} from '@/lib/amazonOffer'
import type { AmazonCheckLink } from '@/lib/amazonCheckRow'

// ── Types ─────────────────────────────────────────────────────────────────────

export interface OfferRow {
  listingId:          string
  retailerName:       string
  retailerUrl:        string   // raw URL — trusted retailer rows never use this directly
  condition:          string
  conditionDetail:    string | null
  priceAmount:        number
  currency:           string
  shippingAmount:     number | null
  stockStatus:        string
  lastSeenAt:         string   // ISO string
  trustScore:         number
  // ── Marketplace extension (eBay BIN rows) ──────────────────────────────────
  isMarketplace?:     boolean
  marketplaceLabel?:  string   // e.g. "eBay"
  marketplaceSeller?: string
  externalUrl?:       string   // direct external link (bypasses /go/)
  // ── Timestamped price (Amazon Creators API rows) ───────────────────────────
  // Set only on rows whose price must carry an "as of" stamp. The label is
  // formatted on the server so the browser never re-formats a date (no
  // hydration mismatch); the ISO value drives the 24h display cut-off.
  priceAsOf?:         string   // ISO — when the retailer served this price
  priceAsOfLabel?:    string   // e.g. "3 Dec 16:02 GMT"
}

interface EbayListing {
  itemId:     string
  title:      string
  price:      { value: number; currency: string }
  condition:  string
  imageUrl:   string
  itemWebUrl: string
  seller:     { username: string; feedbackPercentage: number }
  buyItNow:   boolean
}

interface Props {
  offers:              OfferRow[]
  isbn13?:             string | null
  productTitle?:       string
  canonicalProductId?: string
  /** Unpriced Amazon UK link: one neutral row after the priced rows. */
  amazonCheck?:        AmazonCheckLink | null
}

// ── Constants ─────────────────────────────────────────────────────────────────

type Tab = 'ALL' | 'NEW' | 'USED'

const CONDITION_LABELS: Record<string, string> = {
  NEW:        'New',
  LIKE_NEW:   'Like New',
  VERY_GOOD:  'Very Good',
  GOOD:       'Good',
  ACCEPTABLE: 'Acceptable',
  POOR:       'Poor',
  GRADED:     'Graded',
  UNGRADED:   'Ungraded',
}

// NOTE: Stock/availability display was removed for launch (2026-06-15). Feed
// availability proved unreliable — a large share of listings (e.g. ~89% of
// Travelling Man, stale Amazon) were flagged OUT_OF_STOCK while live on the
// retailer. Showing a wrong "OOS" is a trust failure worse than showing none;
// prices link out and the retailer page is the source of truth for stock.
//
// 2026-11-29: narrowed, not reversed. That blanket silence also let the "Best
// price" badge land on a row the retailer reports as unavailable, so the
// headline cheapest price on the page was one a shopper cannot buy. Verified
// on cult-of-the-lamb-vol-2-last-sacrament-881119: Travelling Man £13.99
// badged "Best price" with no marker, while its row read OUT_OF_STOCK.
//
// What changed since June is the provenance of the status, not the policy. All
// 9 active priced OUT_OF_STOCK rows in the catalogue are fresh observations
// (none older than 7 days), and the Travelling Man ones are written by
// offer_refresh.verified_offers reading the retailer's own `variant.available`
// for the exact stored variant — where a failed request is never recorded as
// out-of-stock. lib/retailers/shopify-verify.ts already names the distinction
// this file was missing: PURCHASABLE_KLASSES.
//
// So availability is now asserted in exactly two narrow ways: "Best price"
// goes only to a row positively known purchasable, and an explicit, FRESH
// OUT_OF_STOCK is marked "Sold out". Anything else — UNKNOWN, or a stale
// observation — stays silent. Absence of a claim, never a guess, either way.
const STALE_DAYS = 30

// Statuses that mean "a shopper can buy this now". A positive allow-list on
// purpose: a status we do not recognise is never treated as purchasable.
// Mirrors IN_STOCK_STATUSES in app/product/[slug]/page.tsx, which already
// gates the hero price and the JSON-LD offers this way. The two must stay in
// step, or the hero and the table will disagree on the same page.
const BUYABLE_STATUSES = new Set(['IN_STOCK', 'LOW_STOCK', 'PREORDER'])

// ── Helpers ───────────────────────────────────────────────────────────────────

function isStale(lastSeenAt: string): boolean {
  const age = Date.now() - new Date(lastSeenAt).getTime()
  return age > STALE_DAYS * 24 * 60 * 60 * 1000
}

function fmtPrice(amount: number, currency: string) {
  return new Intl.NumberFormat('en-GB', {
    style: 'currency', currency, maximumFractionDigits: 2,
  }).format(amount)
}

// Returns a freshness label like "Checked 4d ago" for data that is 2–29 days
// old. Returns null for same-day / yesterday (silence = confidence) and for
// stale rows (those have their own visual treatment).
function fmtAge(iso: string): string | null {
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / (1000 * 60 * 60 * 24))
  if (days <= 1)  return null   // fresh enough — don't add noise
  if (days >= 30) return null   // stale row handles this separately
  return `Checked ${days}d ago`
}

// eBay Browse API returns natural-language conditions: "New", "Brand New",
// "New other (see details)", "New with tags", "Like New", "Used", "Very Good",
// "Good", "Acceptable". Treat any genuine new condition as New; "Like New" is a
// used sub-grade, not new.
function ebayConditionIsNew(condition: string): boolean {
  const c = condition.toLowerCase()
  return c.includes('new') && !c.includes('like new')
}

// Determine whether an OfferRow falls into the NEW or USED tab bucket.
function isNewRow(o: OfferRow): boolean {
  if (o.isMarketplace) return ebayConditionIsNew(o.condition)
  return o.condition === 'NEW'
}

// Can a shopper actually buy this row right now? eBay BIN rows come from a
// live lookup, so they are purchasable by construction; a stored retailer row
// has to say so itself — recently, and in the affirmative.
//
// Freshness gates this positive claim exactly as it gates the negative one
// ("Sold out" requires !stale), which is what the note above already promises:
// a stale observation stays silent in BOTH directions. Without the isStale
// test the claims were asymmetric, and the louder one was the ungated one —
// a stale IN_STOCK row could take "Best price" while the hero price on the
// same page hid itself for being stale, since showHeroPrice in
// app/product/[slug]/page.tsx requires in-stock AND fresh. That is precisely
// the hero/table disagreement this file sets out to prevent.
//
// Measured read-only on 2026-12-13: 0 stale rows, so this changes nothing
// today. It bites in the gap between a row going stale and cleanup-stale
// soft-deleting it — both thresholds are 30 days, but the sweep runs at 03:00,
// so a row can be stale and still rendered for some hours. 4,035 of 4,107
// products take their cheapest buyable row from waterstones.com, whose oldest
// observation is 2026-11-26 19:12; if the production AWIN_DATAFEED_KEY is
// still broken by then, that gap opens on 2026-12-26 across nearly the whole
// catalogue.
function isBuyable(o: OfferRow): boolean {
  if (o.isMarketplace) return true
  return BUYABLE_STATUSES.has(o.stockStatus) && !isStale(o.lastSeenAt)
}

// ── Component ─────────────────────────────────────────────────────────────────

export default function OffersTable({ offers, isbn13, productTitle, canonicalProductId, amazonCheck }: Props) {
  const [tab,          setTab]          = useState<Tab>('ALL')
  const [ebayListings, setEbayListings] = useState<EbayListing[] | null>(null)
  const [ebayError,    setEbayError]    = useState(false)
  // The viewer's clock, read after mount. A cached page can outlive a
  // timestamped price; past Amazon's 24h limit the row leaves the table here
  // even if the HTML still carries it. null until mounted = trust the server.
  const [nowMs,        setNowMs]        = useState<number | null>(null)

  useEffect(() => {
    const tick  = () => setNowMs(Date.now())
    const first = setTimeout(tick, 0)
    const every = setInterval(tick, 60_000)
    return () => { clearTimeout(first); clearInterval(every) }
  }, [])

  // ── Fetch eBay BIN listings ────────────────────────────────────────────────
  useEffect(() => {
    if (!isbn13 && !productTitle) return
    const params = new URLSearchParams()
    if (isbn13)       params.set('isbn',  isbn13)
    if (productTitle) params.set('title', productTitle)

    fetch(`/api/ebay?${params.toString()}`)
      .then(r => r.json())
      .then((data: { listings: EbayListing[] }) => setEbayListings(data.listings ?? []))
      .catch(() => { setEbayError(true); setEbayListings([]) })
  }, [isbn13, productTitle])

  // ── eBay click tracker ────────────────────────────────────────────────────
  const handleEbayClick = useCallback((listing: EbayListing) => {
    fetch('/api/ebay-click', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        itemId:             listing.itemId,
        canonicalProductId,
        title:              listing.title,
        price:              listing.price.value,
        currency:           listing.price.currency,
        condition:          listing.condition,
      }),
    }).catch(() => {})
  }, [canonicalProductId])

  // ── Convert eBay BIN listings → OfferRow ─────────────────────────────────
  const ebayRows: OfferRow[] = (ebayListings ?? [])
    .filter(l => l.buyItNow)
    .map(l => ({
      listingId:          l.itemId,
      retailerName:       'eBay',
      retailerUrl:        l.itemWebUrl,
      condition:          l.condition,
      conditionDetail:    l.seller.feedbackPercentage > 0
                            ? `${l.seller.username} · ${l.seller.feedbackPercentage.toFixed(0)}% feedback`
                            : l.seller.username,
      priceAmount:        l.price.value,
      currency:           l.price.currency,
      shippingAmount:     null,       // unknown — shown as "excl. postage"
      stockStatus:        'IN_STOCK', // BIN = available immediately
      lastSeenAt:         new Date().toISOString(),
      trustScore:         0,
      isMarketplace:      true,
      marketplaceLabel:   'eBay',
      marketplaceSeller:  l.seller.username,
      externalUrl:        l.itemWebUrl,
    }))

  // ── Merge + sort by price ─────────────────────────────────────────────────
  // Note: eBay prices exclude postage so this is not a perfect apples-to-apples
  // sort — but it's the same signal every comparison site uses and the postage
  // caveat is shown on every marketplace row.
  const timelyOffers = offers.filter(o =>
    !o.priceAsOf || nowMs === null || isAmazonOfferFresh(o.priceAsOf, nowMs, AMAZON_OFFER_DISPLAY_MAX_AGE_MS))

  const merged: OfferRow[] = [...timelyOffers, ...ebayRows]
    .sort((a, b) => a.priceAmount - b.priceAmount)

  const hasTimestampedPrice = merged.some(o => o.priceAsOf)

  // ── Tab filtering ─────────────────────────────────────────────────────────
  const visible = merged.filter(o => {
    if (tab === 'NEW')  return  isNewRow(o)
    if (tab === 'USED') return !isNewRow(o)
    return true
  })

  // The one row allowed to carry "Best price": the cheapest trusted-retailer
  // row a shopper can actually buy. `visible` is price-sorted, so the first
  // match is the cheapest one. -1 when nothing on the page is known
  // purchasable — then no row is badged, and every price still renders with
  // its own marker rather than the page looking priceless.
  const bestIndex = visible.findIndex(o => !o.isMarketplace && isBuyable(o))

  const newCount   = merged.filter(o =>  isNewRow(o)).length
  const usedCount  = merged.filter(o => !isNewRow(o)).length
  const totalCount = merged.length

  const tabs: { id: Tab; label: string; count: number }[] = [
    { id: 'ALL',  label: 'All',  count: totalCount },
    { id: 'NEW',  label: 'New',  count: newCount   },
    { id: 'USED', label: 'Used', count: usedCount  },
  ]

  // Hide the Condition column when every visible trusted-retailer row shares
  // the same condition (e.g. all NEW on a TPB/omnibus page). Never hide when
  // marketplace rows are present — those use the Condition cell for seller
  // feedback display.
  const allSameCondition = visible.length > 0
    && !visible.some(o => o.isMarketplace)
    && visible.every(o => o.condition === visible[0].condition)

  const ebayLoading = (isbn13 || productTitle) && ebayListings === null && !ebayError

  return (
    <div>
      {/* Tabs */}
      <div className="flex gap-1 mb-4">
        {tabs.map(t => (
          <button
            key={t.id}
            onClick={() => setTab(t.id)}
            className={`px-4 py-1.5 rounded-full text-sm font-medium transition-colors ${
              tab === t.id
                ? 'bg-[#E8272A] text-white'
                : 'bg-gray-100 text-gray-600 hover:bg-gray-200 hover:text-gray-900'
            }`}
          >
            {t.label}
            <span className="ml-1.5 text-xs opacity-70">({t.count})</span>
          </button>
        ))}
      </div>

      {visible.length === 0 ? (
        <p className="text-gray-500 text-sm py-4">No {tab.toLowerCase()} listings available.</p>
      ) : (
        <div>
          {/* Column header — overflow-hidden + truncate prevent any label overlap
              when the centre column is narrow (768–1023 px in the 3-col layout).
              Condition/Stock: hidden below lg (1024px) where the centre col is
              too narrow. Shipping: hidden below xl (1280px). */}
          <div className="flex items-center overflow-hidden text-xs uppercase tracking-wide text-gray-500 border-b border-gray-200 pb-2 select-none">
            <span className="flex-1 min-w-0 font-medium truncate pr-3">Retailer</span>
            {!allSameCondition && <span className="hidden lg:block w-20 shrink-0 font-medium truncate">Condition</span>}
            <span className="w-20 shrink-0 font-medium truncate">Price</span>
            <span className="hidden xl:block w-16 shrink-0 font-medium truncate">Shipping</span>
          </div>

          {/* Rows — each is a real <a> for keyboard + screen-reader accessibility.
              The full row navigates to /go/{listingId} (trusted retailers) or the
              eBay listing directly (marketplace). No CTA button column needed. */}
          <div className="divide-y divide-gray-100">
            {visible.map((o, i) => {
              const stale = !o.isMarketplace && isStale(o.lastSeenAt)

              // Only an explicit, fresh OUT_OF_STOCK is asserted. A stale
              // observation is not evidence of anything, by this file's own
              // 2026-06-15 reasoning above.
              const soldOut = !o.isMarketplace && !stale && o.stockStatus === 'OUT_OF_STOCK'

              // Best price badge: the cheapest trusted-retailer row that is
              // actually purchasable — never merely the cheapest row.
              const isBest = i === bestIndex && visible.length > 1

              // Link destination: marketplace rows go to eBay directly;
              // trusted retailer rows go through /go/ for click tracking + affiliate redirect.
              const href = o.isMarketplace ? (o.externalUrl ?? '#') : `/go/${o.listingId}`

              // Descriptive label for screen readers — announces retailer, price, stock.
              const ariaLabel = [
                o.retailerName,
                fmtPrice(o.priceAmount, o.currency),
                soldOut ? 'sold out at this retailer' : null,
                isBest  ? 'best available price'      : null,
                stale   ? 'stale data'                : null,
                o.priceAsOfLabel ? `price as of ${o.priceAsOfLabel}` : null,
              ].filter(Boolean).join(' — ')

              return (
                <a
                  key={`${o.isMarketplace ? 'mp' : 'rl'}-${o.listingId}`}
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer sponsored"
                  aria-label={ariaLabel}
                  onClick={o.isMarketplace ? () => {
                    handleEbayClick({
                      itemId:     o.listingId,
                      title:      o.conditionDetail ?? '',
                      price:      { value: o.priceAmount, currency: o.currency },
                      condition:  o.condition,
                      imageUrl:   '',
                      itemWebUrl: o.externalUrl ?? '',
                      seller:     { username: o.marketplaceSeller ?? '', feedbackPercentage: 0 },
                      buyItNow:   true,
                    })
                  } : undefined}
                  className={[
                    'group flex items-center py-3 text-sm rounded',
                    'transition-colors duration-150',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E8272A] focus-visible:ring-offset-1',
                    stale            ? 'opacity-50'         : '',
                    o.isMarketplace  ? 'bg-amber-50/30 hover:bg-amber-50' : 'hover:bg-gray-50',
                  ].join(' ')}
                >
                  {/* Retailer name + badges — pr-3 matches header spacing */}
                  <span className="flex-1 min-w-0 font-medium text-gray-900 pr-3">
                    <span className="flex items-center gap-2 flex-wrap">
                      {o.retailerName}
                      {o.isMarketplace && o.marketplaceLabel && o.marketplaceLabel !== o.retailerName && (
                        <span className="inline-block px-1.5 py-0.5 rounded text-[10px] font-bold bg-[#E8272A] text-white leading-none">
                          {o.marketplaceLabel}
                        </span>
                      )}
                      {isBest && (
                        <span className="inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold bg-[#E8272A] text-white leading-none">
                          Best price
                        </span>
                      )}
                      {/* Factual state, not a promotion — deliberately not the
                          brand red, which this table reserves for CTAs. */}
                      {soldOut && (
                        <span className="inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold bg-gray-600 text-white leading-none">
                          Sold out
                        </span>
                      )}
                    </span>
                    {stale && (
                      <span className="text-xs text-gray-400 font-normal">(stale)</span>
                    )}
                  </span>

                  {/* Condition — matches header: hidden below lg */}
                  {!allSameCondition && (
                    <span className="hidden lg:block w-20 shrink-0 text-gray-700">
                      {o.isMarketplace
                        ? o.condition
                        : (CONDITION_LABELS[o.condition] ?? o.condition)}
                      {/* Never show seller usernames/ratings in the condition
                          column — they belong to the marketplace label, not here */}
                      {o.conditionDetail && !o.isMarketplace && (
                        <span className="block text-xs text-gray-400">{o.conditionDetail}</span>
                      )}
                    </span>
                  )}

                  {/* Price + freshness sub-labels — w-20 matches header */}
                  <span className="w-20 shrink-0">
                    <span className="font-semibold text-gray-900">
                      {fmtPrice(o.priceAmount, o.currency)}
                    </span>
                    {!o.isMarketplace && o.shippingAmount !== null && o.shippingAmount > 0 && (
                      <span className="block text-xs text-gray-400">
                        +{fmtPrice(o.shippingAmount, o.currency)} ship
                      </span>
                    )}
                    {!o.isMarketplace && o.shippingAmount === 0 && (
                      <span className="block text-xs text-emerald-600">Free ship</span>
                    )}
                    {o.isMarketplace && (
                      <span className="block text-xs text-gray-400">excl. postage</span>
                    )}
                    {/* Amazon licence 2(i): date/time beside the price; the
                        asterisk points at the disclaimer under the table. */}
                    {o.priceAsOfLabel && (
                      <span className="block text-[10px] text-gray-400 mt-0.5">
                        as of {o.priceAsOfLabel}*
                      </span>
                    )}
                    {/* T1-C: freshness signal — shown when data is 2–29 days old */}
                    {!o.isMarketplace && !stale && !o.priceAsOf && (() => {
                      const age = fmtAge(o.lastSeenAt)
                      return age
                        ? <span className="block text-[10px] text-gray-400 mt-0.5">{age}</span>
                        : null
                    })()}
                  </span>

                  {/* Shipping — matches header: hidden below xl */}
                  <span className="hidden xl:block w-16 shrink-0 text-gray-500">
                    {o.isMarketplace
                      ? <span className="text-gray-400 text-xs">excl.</span>
                      : o.shippingAmount === null
                        ? '—'
                        : o.shippingAmount === 0
                          ? 'Free'
                          : fmtPrice(o.shippingAmount, o.currency)}
                  </span>

                </a>
              )
            })}
          </div>
        </div>
      )}

      {/* Amazon UK check row — an action, not an offer: no price, never
          ranked, never counted in tabs. Same row shape as a retailer row.
          href is /go/{id} for a stored link (tag applied server-side) or an
          already-tagged amazon.co.uk ISBN search (lib/amazonCheckRow.ts).
          All tab only: the New / Used tabs list offers in that condition, and
          an unpriced check carries no condition or stock state to claim. */}
      {amazonCheck && tab === 'ALL' && (
        <div className={visible.length > 0 ? 'border-t border-gray-100' : ''}>
          <a
            href={amazonCheck.href}
            target="_blank"
            rel="noopener noreferrer sponsored"
            aria-label={`${amazonCheck.retailerName} — no tracked price, check price on Amazon — ${amazonCheck.destination}`}
            className="group flex items-center py-3 text-sm rounded transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#E8272A] focus-visible:ring-offset-1 hover:bg-gray-50"
          >
            <span className="flex-1 min-w-0 font-medium text-gray-900 pr-3">
              {amazonCheck.retailerName}
              <span className="block text-xs text-gray-400 font-normal">{amazonCheck.destination}</span>
            </span>
            {/* Same columns as a priced row: an empty condition cell (no
                condition is implied), then the action under Price, spanning
                the Shipping column where it exists. */}
            {!allSameCondition && <span className="hidden lg:block w-20 shrink-0" aria-hidden="true" />}
            <span className="w-20 xl:w-36 shrink-0 text-gray-700 font-medium">Check price{'\u00a0'}↗</span>
          </a>
          <p className="mt-1 text-xs text-gray-500">
            Ad: As an Amazon Associate I earn from qualifying purchases.
          </p>
        </div>
      )}

      {/* Amazon licence 2(i) disclaimer and 2(k) notice — shown whenever an
          Amazon price is on screen, directly under the prices they qualify. */}
      {hasTimestampedPrice && (
        <div className="mt-3 text-xs text-gray-500 space-y-1">
          <p>
            * Amazon.co.uk price as of the date/time shown. {AMAZON_PRICE_DISCLAIMER}{' '}
            Delivery costs are not included. As an Amazon Associate I earn from qualifying
            purchases.
          </p>
          <p className="text-[10px] tracking-wide text-gray-400">{AMAZON_CONTENT_NOTICE}</p>
        </div>
      )}

      {/* Marketplace loading / footnote */}
      {ebayLoading && (
        <p className="mt-3 text-xs text-gray-400 animate-pulse">
          Loading marketplace prices…
        </p>
      )}
      {!ebayLoading && ebayRows.length > 0 && (
        <p className="mt-3 text-xs text-gray-500">
          <span className="font-semibold text-[#E8272A]">eBay</span> marketplace listings shown with eBay branding.
          Prices exclude postage — check listing for full cost.
          Catch Comics earns a commission on qualifying eBay purchases.
        </p>
      )}
    </div>
  )
}
