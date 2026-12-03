/**
 * amazon-creators.ts — maps Amazon Creators API items into the shared
 * RetailerListing shape used by every other adapter.
 *
 * This module only normalises. `toBaseListing` performs no writes, and
 * `matchAmazonListing` (which can mint stub canonicals) is not called by any
 * job. Live prices reach the site through lib/amazonCreatorsRefresh.ts instead,
 * which only ever updates hand-verified link rows and never creates one.
 *
 * Existing Amazon listings are never deleted or modified by this module.
 *
 * Retailer row this targets: domain "amazon.co.uk", platform EXTERNAL_API,
 * affiliateNetwork "amazon", affiliateId "catchcomics-21".
 */

import { ListingCondition, MatchMethod, StockStatus } from '@prisma/client'
import { wrapAffiliateUrl } from '@/lib/affiliate'
import { matchCanonical, type BaseListing } from '@/lib/adapters/shared/matching'
import type { AmazonCreatorsItem } from '@/lib/amazonCreators'
import { amazonStockStatus } from '@/lib/amazonOffer'

/** Bare Amazon product URL for an ASIN on a given marketplace host. */
export function amazonDetailUrl(asin: string, marketplace: string): string {
  const host = marketplace.replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  return `https://${host}/dp/${encodeURIComponent(asin)}`
}

/**
 * Amazon offer condition → ListingCondition.
 * OffersV2 condition.value is New | Used | Refurbished | Unknown, with a
 * subCondition (LikeNew, VeryGood, Good, Acceptable, …) on used offers. A grade
 * Amazon does not state maps to UNGRADED rather than a guess.
 */
function mapCondition(raw: string | null, sub: string | null = null): ListingCondition {
  if (!raw) return ListingCondition.NEW
  if (raw.trim().toLowerCase() === 'new') return ListingCondition.NEW
  switch ((sub ?? '').trim().toLowerCase()) {
    case 'likenew':    return ListingCondition.LIKE_NEW
    case 'verygood':   return ListingCondition.VERY_GOOD
    case 'good':       return ListingCondition.GOOD
    case 'acceptable': return ListingCondition.ACCEPTABLE
    default:           return ListingCondition.UNGRADED
  }
}

/**
 * Amazon availability → StockStatus, via the shared mapping in
 * lib/amazonOffer.ts. OffersV2 availability.type is an enum (IN_STOCK,
 * IN_STOCK_SCARCE, PREORDER, AVAILABLE_DATE, LEADTIME, OUT_OF_STOCK,
 * UNAVAILABLE, UNKNOWN) — the PA-API 5.0 "Now" value no longer exists, which
 * is why the earlier string matching read every in-stock offer as UNKNOWN.
 */
function mapStockStatus(raw: string | null): StockStatus {
  return StockStatus[amazonStockStatus(raw)]
}

/**
 * ASIN → ISBN-13 fallback. For books an ASIN is the ISBN-10, so when Amazon
 * returns no externalIds we can still recover the ISBN-13 by re-checksumming.
 * Returns null for non-book ASINs (which start with "B").
 */
export function isbn13FromAsin(asin: string): string | null {
  const a = asin.trim().toUpperCase()
  if (!/^\d{9}[\dX]$/.test(a)) return null
  const core = `978${a.slice(0, 9)}`
  let sum = 0
  for (let i = 0; i < 12; i++) sum += Number(core[i]) * (i % 2 === 0 ? 1 : 3)
  const check = (10 - (sum % 10)) % 10
  return `${core}${check}`
}

/**
 * ISBN-13 → ISBN-10, which for books IS the Amazon ASIN.
 *
 * Required because canonical_products.isbn_10 is null for every comic-format
 * row (12,898/12,898 as of 2026-08-02) while isbn_13 is fully populated — so a
 * catalogue-driven Amazon lookup must derive the ASIN rather than read it.
 *
 * Only 978-prefixed ISBN-13s have an ISBN-10 form; 979 titles return null and
 * must be looked up by keyword instead.
 */
export function isbn10FromIsbn13(isbn13: string | null | undefined): string | null {
  if (!isbn13) return null
  const d = isbn13.replace(/\D/g, '')
  if (d.length !== 13 || !d.startsWith('978')) return null

  const core = d.slice(3, 12)
  let sum = 0
  for (let i = 0; i < 9; i++) sum += Number(core[i]) * (10 - i)
  const remainder = (11 - (sum % 11)) % 11
  return `${core}${remainder === 10 ? 'X' : remainder}`
}

export type NormalisedAmazonListing = Omit<
  BaseListing,
  'canonicalProductId' | 'matchMethod' | 'matchConfidence'
>

/**
 * Pure normaliser — no network, no database. Produces the exact shape every
 * other adapter feeds into the shared upsert path.
 *
 * The stored retailerUrl carries the affiliate tag via the existing
 * wrapAffiliateUrl('amazon', …) path, so attribution is identical to the
 * click-time wrapping already used across the site.
 */
export function toBaseListing(
  item: AmazonCreatorsItem,
  opts: { marketplace: string; associateTag: string },
): NormalisedAmazonListing {
  const bareUrl = item.detailPageUrl ?? amazonDetailUrl(item.asin, opts.marketplace)
  const isbn13 = item.isbn13 ?? isbn13FromAsin(item.asin)

  return {
    retailerSku: item.asin,
    retailerUrl: wrapAffiliateUrl(bareUrl, 'amazon', opts.associateTag),
    title: item.title ?? item.asin,
    priceAmount: item.priceAmount ?? '0.00',
    priceCurrency: item.priceCurrency ?? 'GBP',
    stockStatus: mapStockStatus(item.availabilityType ?? item.availability),
    condition: mapCondition(item.condition, item.subCondition),
    conditionDetail: null,
    // Never persist an Amazon image URL: the UK licence forbids storing or
    // caching Amazon image content beyond 24h. Catch Comics has its own covers.
    imageUrl: null,
    isbn13,
    ean: item.ean,
    rawData: item,
  }
}

/**
 * Attach a canonical-product match to a normalised listing.
 *
 * ⚠ WRITES: delegates to matchCanonical, which may create a stub
 * CanonicalProduct row. Only a controlled, founder-approved import should call
 * this. Not used by the bounded live proof.
 */
export async function matchAmazonListing(
  listing: NormalisedAmazonListing,
): Promise<BaseListing> {
  const match = await matchCanonical(listing.isbn13, listing.ean, listing.title, '[amazon-creators]')
  return { ...listing, ...match }
}

/** Re-exported so callers can assert on match outcomes without a Prisma import. */
export { MatchMethod }
