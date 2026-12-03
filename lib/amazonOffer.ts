/**
 * amazonOffer.ts — the stored shape of a genuine Amazon UK price, and the rules
 * for when it may be shown. Client-safe: no server or Prisma imports, because
 * OffersTable (a client component) uses the display constants.
 *
 * ── Where the price lives ────────────────────────────────────────────────────
 * On the hand-verified Amazon link row (retailer_listings, price_amount = 0,
 * rawData.linkOnlyVerified = true) as `rawData.amazonOffer`, written only by
 * lib/amazonCreatorsRefresh.ts from a Creators API response.
 *
 * price_amount deliberately stays 0. Every generic priced surface — search,
 * homepage deals, series pages, JSON-LD, the price-history sparkline, offer
 * monitoring — keys on price_amount > 0, and none of them can carry the
 * timestamp and disclaimers Amazon requires next to its prices. Keeping the
 * Amazon price out of that column keeps it off those surfaces by construction.
 * Only the product page reads this snapshot, and it renders the requirements.
 *
 * ── Amazon UK licence rules this encodes ─────────────────────────────────────
 * Source: affiliate-program.amazon.co.uk/help/operating/policies (IP Licence):
 *   2(h) Non-image content may be cached for at most 24 hours, then refreshed.
 *        → never render a snapshot older than that; images are never stored.
 *   2(i) Refreshing less often than hourly requires a date/time stamp next to
 *        the price, plus the "accurate as of" disclaimer adjacent or linked.
 *   2(k) Text content from Amazon needs the "CERTAIN CONTENT…" notice.
 *   2(y) No price tracking → the snapshot is overwritten, never appended to
 *        price_history.
 *   2(b) In a comparison with other retailers, show Amazon's lowest NEW price.
 */

export const AMAZON_UK_DOMAIN = 'amazon.co.uk'

/**
 * Server render gate. The product page is ISR with revalidate = 3600, so a
 * snapshot that is 23h old at render can be on screen for at most one more
 * hour — still inside Amazon's 24h limit.
 */
export const AMAZON_OFFER_RENDER_MAX_AGE_MS = 23 * 60 * 60 * 1000

/** Viewer-side gate: Amazon's own 24h limit, checked again in the browser. */
export const AMAZON_OFFER_DISPLAY_MAX_AGE_MS = 24 * 60 * 60 * 1000

/** Tolerated clock skew for a snapshot stamped slightly in the future. */
const FUTURE_SKEW_MS = 5 * 60 * 1000

/** Mirrors the Prisma StockStatus enum values without importing Prisma. */
export type AmazonStockStatus = 'IN_STOCK' | 'LOW_STOCK' | 'PREORDER' | 'OUT_OF_STOCK' | 'UNKNOWN'

export interface AmazonOfferSnapshot {
  source: 'creators-api'
  asin: string
  /** Fixed two-decimal string, e.g. "12.99". Always > 0. */
  amount: string
  currency: 'GBP'
  /** Amazon's own availability.type, e.g. IN_STOCK, PREORDER, LEADTIME. */
  availabilityType: string
  stockStatus: AmazonStockStatus
  merchantName: string | null
  isBuyBoxWinner: boolean | null
  /** When Amazon served this price (ISO 8601). Drives every freshness gate. */
  fetchedAt: string
}

/**
 * Amazon OffersV2 availability.type values a shopper can order today. Anything
 * else (OUT_OF_STOCK, UNAVAILABLE, UNKNOWN, missing) stores NO price: the row
 * stays a plain "This edition ↗" link and makes no claim either way.
 */
export const ORDERABLE_AVAILABILITY: ReadonlySet<string> = new Set([
  'IN_STOCK',
  'IN_STOCK_SCARCE',
  'PREORDER',
  'AVAILABLE_DATE',
  'LEADTIME',
])

/**
 * OffersV2 availability.type → the site's stock vocabulary.
 *
 * LEADTIME ("usually dispatched within …") is orderable but not in stock, so
 * it maps to UNKNOWN: the price is shown, but it never earns "Best price" or
 * the hero slot, which are reserved for positively purchasable rows.
 */
export function amazonStockStatus(type: string | null | undefined): AmazonStockStatus {
  switch ((type ?? '').trim().toUpperCase()) {
    case 'IN_STOCK':
      return 'IN_STOCK'
    case 'IN_STOCK_SCARCE':
      return 'LOW_STOCK'
    case 'PREORDER':
    case 'AVAILABLE_DATE':
      return 'PREORDER'
    case 'OUT_OF_STOCK':
    case 'UNAVAILABLE':
      return 'OUT_OF_STOCK'
    default:
      return 'UNKNOWN'
  }
}

const STOCK_STATUSES: ReadonlySet<string> = new Set(['IN_STOCK', 'LOW_STOCK', 'PREORDER', 'OUT_OF_STOCK', 'UNKNOWN'])

/**
 * Strictly validate rawData.amazonOffer. Anything malformed reads as "no
 * Amazon price" — a broken snapshot can only ever hide a price, never invent one.
 */
export function readAmazonOffer(rawData: unknown): AmazonOfferSnapshot | null {
  if (!rawData || typeof rawData !== 'object') return null
  const o = (rawData as { amazonOffer?: unknown }).amazonOffer
  if (!o || typeof o !== 'object') return null
  const s = o as Record<string, unknown>

  if (s.source !== 'creators-api') return null
  if (typeof s.asin !== 'string' || !/^[A-Z0-9]{10}$/.test(s.asin)) return null
  if (typeof s.amount !== 'string' || !/^\d{1,4}\.\d{2}$/.test(s.amount) || !(Number(s.amount) > 0)) return null
  if (s.currency !== 'GBP') return null
  if (typeof s.availabilityType !== 'string') return null
  if (typeof s.stockStatus !== 'string' || !STOCK_STATUSES.has(s.stockStatus)) return null
  if (typeof s.fetchedAt !== 'string' || !Number.isFinite(Date.parse(s.fetchedAt))) return null

  return {
    source: 'creators-api',
    asin: s.asin,
    amount: s.amount,
    currency: 'GBP',
    availabilityType: s.availabilityType,
    stockStatus: s.stockStatus as AmazonStockStatus,
    merchantName: typeof s.merchantName === 'string' ? s.merchantName : null,
    isBuyBoxWinner: typeof s.isBuyBoxWinner === 'boolean' ? s.isBuyBoxWinner : null,
    fetchedAt: s.fetchedAt,
  }
}

/** True while a snapshot is young enough to show under the given limit. */
export function isAmazonOfferFresh(fetchedAt: string, nowMs: number, maxAgeMs: number): boolean {
  const t = Date.parse(fetchedAt)
  if (!Number.isFinite(t)) return false
  if (t - nowMs > FUTURE_SKEW_MS) return false
  return nowMs - t <= maxAgeMs
}

/**
 * The "as of" stamp Amazon requires, in UK time: "3 Dec 16:02 GMT" /
 * "15 Jul 13:00 BST". Always carries the date, so a page cached across
 * midnight never shows a time that reads as today when it was yesterday.
 *
 * Called on the server only; the client renders the finished string, so the
 * browser's ICU data can never produce a hydration mismatch.
 */
export function formatAmazonAsOf(iso: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  }).formatToParts(new Date(iso))
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p => p.type === type)?.value ?? ''
  return `${part('day')} ${part('month')} ${part('hour')}:${part('minute')} ${part('timeZoneName')}`.trim()
}

/** Licence 2(i) disclaimer, shown adjacent to any Amazon price. */
export const AMAZON_PRICE_DISCLAIMER =
  'Product prices and availability are accurate as of the date/time indicated and are subject to change. ' +
  'Any price and availability information displayed on Amazon.co.uk at the time of purchase will apply to ' +
  'the purchase of this product.'

/** Licence 2(k) notice, in plain view wherever Amazon content is displayed. */
export const AMAZON_CONTENT_NOTICE =
  "CERTAIN CONTENT THAT APPEARS ON THIS SITE COMES FROM AMAZON. THIS CONTENT IS PROVIDED 'AS IS' AND IS " +
  'SUBJECT TO CHANGE OR REMOVAL AT ANY TIME.'
