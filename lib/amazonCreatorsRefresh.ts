/**
 * amazonCreatorsRefresh.ts — refresh genuine Amazon UK prices from the
 * Creators API onto the hand-verified Amazon link rows. Server-only.
 *
 * ── What it touches ──────────────────────────────────────────────────────────
 *   ONLY live retailer_listings rows on amazon.co.uk whose rawData carries
 *   linkOnlyVerified = true — the ISBN→ASIN pairs a human confirmed on
 *   Amazon's own product page (scripts/amazon-link-verified.ts). It never
 *   creates a row, never creates a canonical product, never deletes anything,
 *   and never changes price_amount, which stays 0 (see lib/amazonOffer.ts).
 *   It writes exactly one thing: rawData.amazonOffer, set or cleared.
 *
 * ── Why product matching is accurate by construction ─────────────────────────
 *   The ASIN comes from the verified pair, not from a search. On top of that,
 *   a 10-digit ASIN IS the ISBN-10, so its ISBN-13 must equal the product's —
 *   a mismatch stores nothing. Amazon's answer must name the ASIN we asked for.
 *
 * ── Bounds (no surprise costs) ───────────────────────────────────────────────
 *   ≤ MAX_REFRESH_ROWS rows per run → ≤ 5 getItems calls, ~1.1s apart (Amazon's
 *   1 TPS), plus one token request. No paging, no search, no catalogue sweep.
 *   A 403 (account not eligible) stops the run after ONE call and clears any
 *   stored prices — when access lapses, Amazon prices leave the site.
 */

import { Prisma } from '@prisma/client'
import { prisma } from '@/lib/prisma'
import {
  getItems,
  OFFER_RESOURCES,
  MAX_ITEM_IDS_PER_REQUEST,
  AmazonCreatorsAccessError,
  type AmazonCreatorsItem,
} from '@/lib/amazonCreators'
import { isAmazonCreatorsConfigured } from '@/lib/amazonCreatorsEnv'
import { isbn13FromAsin } from '@/lib/adapters/amazon-creators'
import {
  AMAZON_UK_DOMAIN,
  ORDERABLE_AVAILABILITY,
  amazonStockStatus,
  readAmazonOffer,
  type AmazonOfferSnapshot,
} from '@/lib/amazonOffer'

/** Hard cap on rows per run: 50 rows = at most 5 getItems calls. */
export const MAX_REFRESH_ROWS = 50

/** A price above this for a single comic edition is treated as a bad read. */
const IMPLAUSIBLE_PRICE_GBP = 1000

/** Amazon allows 1 request per second on a new allocation. */
const CALL_SPACING_MS = 1100

export interface RefreshTarget {
  listingId: string
  asin: string
  canonicalIsbn13: string | null
  canonicalSlug: string | null
  rawData: Record<string, unknown>
}

export type OfferDecision =
  | { kind: 'offer'; offer: AmazonOfferSnapshot }
  | { kind: 'no-offer'; reason: string }

/**
 * Decide what, if anything, may be stored for one verified row. Pure: no I/O.
 * Every rejection is a reason string, so a dry run explains itself.
 */
export function decideOffer(
  target: Pick<RefreshTarget, 'asin' | 'canonicalIsbn13'>,
  item: AmazonCreatorsItem | undefined,
  fetchedAt: Date,
): OfferDecision {
  const asin = target.asin.trim().toUpperCase()
  if (!item) return { kind: 'no-offer', reason: 'not returned by Amazon' }
  if (item.asin.trim().toUpperCase() !== asin) {
    return { kind: 'no-offer', reason: `Amazon answered for ${item.asin}, not ${asin}` }
  }

  // Edition guard. For a 10-digit ASIN the ASIN is the ISBN-10.
  const canonical = target.canonicalIsbn13
  const implied = isbn13FromAsin(asin)
  if (implied && canonical && implied !== canonical) {
    return { kind: 'no-offer', reason: `edition mismatch: ASIN is ISBN ${implied}, product is ${canonical}` }
  }
  if (item.isbn13 && canonical && item.isbn13 !== canonical) {
    return { kind: 'no-offer', reason: `edition mismatch: Amazon reports ISBN ${item.isbn13}, product is ${canonical}` }
  }

  if (!item.priceAmount) return { kind: 'no-offer', reason: 'no new-condition offer' }
  if (item.priceCurrency !== 'GBP') {
    return { kind: 'no-offer', reason: `price in ${item.priceCurrency ?? 'no currency'}, not GBP` }
  }
  const amount = Number(item.priceAmount)
  if (!(amount > 0)) return { kind: 'no-offer', reason: `non-positive price ${item.priceAmount}` }
  if (amount > IMPLAUSIBLE_PRICE_GBP) {
    return { kind: 'no-offer', reason: `implausible price £${item.priceAmount}` }
  }
  if (item.condition && item.condition.trim().toLowerCase() !== 'new') {
    return { kind: 'no-offer', reason: `offer condition ${item.condition}, not New` }
  }

  const availabilityType = (item.availabilityType ?? '').trim().toUpperCase()
  if (!ORDERABLE_AVAILABILITY.has(availabilityType)) {
    return { kind: 'no-offer', reason: `not orderable (${availabilityType || 'no availability'})` }
  }

  return {
    kind: 'offer',
    offer: {
      source: 'creators-api',
      asin,
      amount: amount.toFixed(2),
      currency: 'GBP',
      availabilityType,
      stockStatus: amazonStockStatus(availabilityType),
      merchantName: item.merchantName,
      isBuyBoxWinner: item.isBuyBoxWinner,
      fetchedAt: fetchedAt.toISOString(),
    },
  }
}

/** The verified Amazon link rows, oldest first, capped. */
export async function loadRefreshTargets(limit = MAX_REFRESH_ROWS): Promise<RefreshTarget[]> {
  const rows = await prisma.retailerListing.findMany({
    where: {
      deletedAt: null,
      canonicalProductId: { not: null },
      retailer: { domain: AMAZON_UK_DOMAIN, isActive: true },
      rawData: { path: ['linkOnlyVerified'], equals: true },
    },
    select: {
      id: true,
      retailerSku: true,
      rawData: true,
      canonicalProduct: { select: { isbn13: true, canonicalSlug: true, deletedAt: true } },
    },
    orderBy: { firstSeenAt: 'asc' },
    take: Math.min(Math.max(1, limit), MAX_REFRESH_ROWS),
  })

  return rows
    .filter(r => r.canonicalProduct && r.canonicalProduct.deletedAt === null && /^[A-Z0-9]{10}$/i.test(r.retailerSku))
    .map(r => ({
      listingId: r.id,
      asin: r.retailerSku.trim().toUpperCase(),
      canonicalIsbn13: r.canonicalProduct?.isbn13 ?? null,
      canonicalSlug: r.canonicalProduct?.canonicalSlug ?? null,
      rawData: r.rawData && typeof r.rawData === 'object' && !Array.isArray(r.rawData)
        ? (r.rawData as Record<string, unknown>)
        : {},
    }))
}

export interface RefreshRowReport {
  asin: string
  slug: string | null
  outcome: 'offer' | 'no-offer'
  detail: string
  /** What the write did (or, in a dry run, would do). */
  change: 'set' | 'cleared' | 'none'
}

export interface RefreshSummary {
  status: 'ok' | 'blocked' | 'error' | 'not-configured' | 'no-targets'
  write: boolean
  startedAt: string
  targets: number
  apiCalls: number
  /** Rows carrying a fresh Amazon price after this run. */
  priced: number
  /** Rows whose previous Amazon price was removed. */
  cleared: number
  reason: string | null
  /** Amazon's request id for a refusal — quotable to Associates support. */
  requestId: string | null
  rows: RefreshRowReport[]
  /** Product slugs whose page content changed and should be revalidated. */
  changedSlugs: string[]
}

async function writeSnapshot(target: RefreshTarget, offer: AmazonOfferSnapshot | null): Promise<void> {
  const next: Record<string, unknown> = { ...target.rawData }
  if (offer) next.amazonOffer = offer
  else delete next.amazonOffer
  await prisma.retailerListing.update({
    where: { id: target.listingId },
    data: { rawData: next as Prisma.InputJsonObject },
  })
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/**
 * One refresh pass. `write: false` calls Amazon but never writes (dry run).
 * Never throws for an Amazon-side problem: the outcome is in `status`.
 */
export async function refreshAmazonOffers(opts: { write: boolean; limit?: number }): Promise<RefreshSummary> {
  const summary: RefreshSummary = {
    status: 'ok',
    write: opts.write,
    startedAt: new Date().toISOString(),
    targets: 0,
    apiCalls: 0,
    priced: 0,
    cleared: 0,
    reason: null,
    requestId: null,
    rows: [],
    changedSlugs: [],
  }

  if (!isAmazonCreatorsConfigured()) {
    summary.status = 'not-configured'
    summary.reason = 'AMAZON_CREATORS_* credentials are not set in this environment'
    return summary
  }

  const targets = await loadRefreshTargets(opts.limit)
  summary.targets = targets.length
  if (targets.length === 0) {
    summary.status = 'no-targets'
    summary.reason = 'no live, verified Amazon link rows'
    return summary
  }

  const changed = new Set<string>()
  const markChanged = (t: RefreshTarget) => { if (t.canonicalSlug) changed.add(t.canonicalSlug) }

  for (let i = 0; i < targets.length; i += MAX_ITEM_IDS_PER_REQUEST) {
    const chunk = targets.slice(i, i + MAX_ITEM_IDS_PER_REQUEST)
    if (i > 0) await sleep(CALL_SPACING_MS)

    let items: AmazonCreatorsItem[]
    const fetchedAt = new Date()
    try {
      summary.apiCalls++
      const result = await getItems(chunk.map(t => t.asin), { resources: OFFER_RESOURCES, condition: 'New' })
      items = result.items
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (err instanceof AmazonCreatorsAccessError) {
        // Access refused for the whole account. Withdraw every stored Amazon
        // price: the licence that lets us show one rests on API access.
        summary.status = 'blocked'
        summary.reason = err.reason
        summary.requestId = err.requestId
        for (const t of targets) {
          if (!readAmazonOffer(t.rawData)) continue
          if (opts.write) await writeSnapshot(t, null)
          summary.cleared++
          markChanged(t)
          summary.rows.push({ asin: t.asin, slug: t.canonicalSlug, outcome: 'no-offer', detail: `access refused (${err.reason})`, change: 'cleared' })
        }
      } else {
        // Throttle, outage or network: keep what is stored. Freshness gates
        // retire it on their own if this keeps failing.
        summary.status = 'error'
        summary.reason = message.slice(0, 500)
      }
      summary.changedSlugs = [...changed]
      return summary
    }

    const byAsin = new Map(items.map(it => [it.asin.trim().toUpperCase(), it]))
    for (const t of chunk) {
      const decision = decideOffer(t, byAsin.get(t.asin), fetchedAt)
      const had = readAmazonOffer(t.rawData) !== null

      if (decision.kind === 'offer') {
        // Always rewrite: a new fetchedAt is what keeps the price showable.
        if (opts.write) await writeSnapshot(t, decision.offer)
        summary.priced++
        markChanged(t)
        summary.rows.push({
          asin: t.asin,
          slug: t.canonicalSlug,
          outcome: 'offer',
          detail: `£${decision.offer.amount} ${decision.offer.availabilityType}${decision.offer.merchantName ? ` · ${decision.offer.merchantName}` : ''}`,
          change: 'set',
        })
      } else {
        if (had) {
          if (opts.write) await writeSnapshot(t, null)
          summary.cleared++
          markChanged(t)
        }
        summary.rows.push({ asin: t.asin, slug: t.canonicalSlug, outcome: 'no-offer', detail: decision.reason, change: had ? 'cleared' : 'none' })
      }
    }
  }

  summary.changedSlugs = [...changed]
  return summary
}
