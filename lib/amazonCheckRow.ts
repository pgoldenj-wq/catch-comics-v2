/**
 * Amazon UK "Check price" row — chosen once per product, rendered inside the
 * OffersTable box (never under "More retailers"). It carries no price, so it
 * never enters ranking, counts, history or structured data.
 *
 * DEFAULT OFF. The in-box placement is not yet cleared with Amazon Associates
 * (Participation Requirements 2(b) comparison format, 2(y) price tracking and
 * 2(z) promoting non-Amazon products are the open clauses). Until it is, the
 * product page keeps today's "More retailers" chip. Enable with the
 * server-side env var AMAZON_ROW_IN_BOX=1 (local first; production only after
 * Associates confirms the placement).
 *
 * Destination, in order (one row at most):
 *   1. a hand-verified exact edition link row → /go/{id} (tag applied there)
 *   2. a checksum-valid ISBN-13 (978 or 979) → a tagged Amazon.co.uk search
 *   3. any other stored Amazon link row → /go/{id}, labelled as a search
 * No valid UK tag means no generated search: never an untagged link.
 */
import { AMAZON_UK_DOMAIN } from '@/lib/amazonOffer'
import { buildAmazonUrlFromQuery } from '@/lib/amazon'
import { normalizeIsbn13 } from '@/lib/identity/isbn'

export interface AmazonCheckLink {
  /** /go/{id} for a stored row, or a tagged https://www.amazon.co.uk/s URL. */
  href:         string
  retailerName: string
  /** Honest label for where the click lands. */
  destination:  'This edition' | 'Search by ISBN' | 'Search results'
}

interface LinkLike {
  id: string
  rawData: unknown
  retailer: { name: string; domain: string }
}

/** Server-side switch. Anything but exactly '1' is off. */
export function amazonRowInBoxEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.AMAZON_ROW_IN_BOX === '1'
}

/** A UK Associates tag ends in -21. Anything else (US -20, blank) is refused. */
const UK_TAG = /^[a-z0-9][a-z0-9-]*-21$/

function isVerifiedExact(rawData: unknown): boolean {
  return typeof rawData === 'object' && rawData !== null &&
    (rawData as { linkOnlyVerified?: unknown }).linkOnlyVerified === true
}

/**
 * Pulls Amazon UK out of the link-only list and picks at most one row.
 * Rows already shown with a fresh price (pricedIds) are neither repeated nor
 * offered as a check row.
 */
export function splitAmazonCheckLink<L extends LinkLike>(
  links: L[],
  pricedIds: Set<string>,
  opts: { isbn13?: string | null; tag?: string | null } = {},
): { amazon: AmazonCheckLink | null; others: L[] } {
  const others = links.filter(l => l.retailer.domain !== AMAZON_UK_DOMAIN)
  const amazonLinks = links.filter(l => l.retailer.domain === AMAZON_UK_DOMAIN)
  if (amazonLinks.some(l => pricedIds.has(l.id))) return { amazon: null, others }

  const verified = amazonLinks.find(l => isVerifiedExact(l.rawData))
  if (verified) {
    return { amazon: { href: `/go/${verified.id}`, retailerName: verified.retailer.name, destination: 'This edition' }, others }
  }

  const isbn = normalizeIsbn13(opts.isbn13)
  const tag  = (opts.tag ?? '').trim()
  if (isbn && UK_TAG.test(tag)) {
    return {
      amazon: { href: buildAmazonUrlFromQuery({ query: isbn, region: 'uk', tag }), retailerName: 'Amazon UK', destination: 'Search by ISBN' },
      others,
    }
  }

  const stored = amazonLinks[0]
  if (stored) {
    return { amazon: { href: `/go/${stored.id}`, retailerName: stored.retailer.name, destination: 'Search results' }, others }
  }
  return { amazon: null, others }
}
