/**
 * Amazon UK "Check price" row — chosen once per product, rendered inside the
 * OffersTable box (never under "More retailers"). It carries no price, so it
 * never enters ranking, counts, history or structured data. The link goes
 * through /go/{id}, where wrapAffiliateUrl applies the UK Associates tag.
 */
import { AMAZON_UK_DOMAIN } from '@/lib/amazonOffer'

export interface AmazonCheckLink {
  listingId:    string
  retailerName: string
  /** Honest label for where the click lands. */
  destination:  'This edition' | 'Search results'
}

interface LinkLike {
  id: string
  rawData: unknown
  retailer: { name: string; domain: string }
}

function isVerifiedExact(rawData: unknown): boolean {
  return typeof rawData === 'object' && rawData !== null &&
    (rawData as { linkOnlyVerified?: unknown }).linkOnlyVerified === true
}

/**
 * Pulls Amazon UK out of the link-only list. Picks one row: a verified exact
 * edition first, otherwise a search link. Rows already shown with a fresh
 * price (pricedIds) are neither repeated nor offered as a check row.
 */
export function splitAmazonCheckLink<L extends LinkLike>(
  links: L[],
  pricedIds: Set<string>,
): { amazon: AmazonCheckLink | null; others: L[] } {
  const others = links.filter(l => l.retailer.domain !== AMAZON_UK_DOMAIN)
  const amazonLinks = links.filter(l => l.retailer.domain === AMAZON_UK_DOMAIN)
  if (amazonLinks.some(l => pricedIds.has(l.id))) return { amazon: null, others }
  const pick = amazonLinks.find(l => isVerifiedExact(l.rawData)) ?? amazonLinks[0]
  if (!pick) return { amazon: null, others }
  return {
    amazon: {
      listingId:    pick.id,
      retailerName: pick.retailer.name,
      destination:  isVerifiedExact(pick.rawData) ? 'This edition' : 'Search results',
    },
    others,
  }
}
