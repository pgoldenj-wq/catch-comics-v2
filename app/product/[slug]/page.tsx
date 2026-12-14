/**
 * /product/[slug] — Product detail page (v1 redesign 2026-05-30).
 *
 * Layout (v1.1 — 2026-05-30):
 *   Section 1 — Dark hero band (#111827, matches homepage hero):
 *                 cover (160x240/180x270), title, series, "Collects N
 *                 issues", labeled rows for Format / Publisher / Release
 *                 Date / Creators / Status / Character Tags
 *   Section 2 — Single 3-column row (md+):
 *                 LEFT   IssueListGrid — vertical 2-col grid of issue
 *                        covers, 3x bouncy center-origin hover scale,
 *                        Next.js <Link> per card
 *                 CENTRE Price Comparison heading + Best Price pill,
 *                        OffersTable (unchanged data layer), Also
 *                        Available At chips, Price History sparkline
 *                 RIGHT  Description (full) + You Might Also Like cards
 *               Below 768px: collapses to single column in order
 *                 pricing → issues → description → related (via Tailwind
 *                 order- classes).
 *
 * Pricing layer, /go redirect, scoring, schema — all untouched.
 */

import type { Metadata }        from 'next'
import { notFound }             from 'next/navigation'
import Image                    from 'next/image'
import Link                     from 'next/link'
import { cache, Suspense }      from 'react'
import { prisma }               from '@/lib/prisma'
import OffersTable, { type OfferRow }    from '@/components/OffersTable'
import PriceSparkline, { type SparkPoint } from '@/components/PriceSparkline'
import Navbar                            from '@/components/Navbar'
import CVCharacterTags                   from '@/components/CVCharacterTags'
import CVCoverImage                      from '@/components/CVCoverImage'
import IssueListGrid                     from '@/components/IssueListGrid'
import IssueCountLine                    from '@/components/IssueCountLine'
import { isBadCoverUrl, canUseNextImage } from '@/lib/images/url-filters'
import { seriesNameToSlug, getSeriesEntry } from '@/lib/series/registry'
import { jsonLdScriptString }               from '@/lib/security/jsonLd'
import { displayPublisher }                 from '@/lib/identity/publisher'
import { isCvMatchSuspect }                 from '@/lib/comicvine/suspect'
import { publisherFamilies }                from '@/lib/comicvine/publisher-match'
import { normalizeIsbn13 }                  from '@/lib/identity/isbn'
import { formatLabel }                      from '@/lib/identity/format'
import { suppressDuplicateRetailerListings } from '@/lib/listings/dedupeListings'
import { splitAmazonCheckLink, amazonRowInBoxEnabled } from '@/lib/amazonCheckRow'
import {
  AMAZON_UK_DOMAIN,
  AMAZON_OFFER_RENDER_MAX_AGE_MS,
  readAmazonOffer,
  isAmazonOfferFresh,
  formatAmazonAsOf,
} from '@/lib/amazonOffer'
import { BASE_URL } from '@/lib/site-url'
import { stripHtml as stripHtmlText } from '@/lib/utils/text'

// ISR: cache each product page for 1 hour, then regenerate in the background.
// Switched from force-dynamic (which hit the DB on every request) — there is no
// per-request external lookup on this page (Rainforest retired 2026-07-13).
// Price data updates via AWIN feed syncs and the Wordery enrichment script,
// which run externally — 1h staleness is acceptable and reduces DB load.
export const revalidate = 3600

// ── Helpers ───────────────────────────────────────────────────────────────────

function fmtPrice(amount: number, currency: string) {
  return new Intl.NumberFormat('en-GB', {
    style: 'currency', currency, maximumFractionDigits: 2,
  }).format(amount)
}

function fmtDate(d: Date | string | null) {
  if (!d) return null
  return new Date(d).toLocaleDateString('en-GB', {
    day: 'numeric', month: 'long', year: 'numeric',
  })
}

// ── Data layer ────────────────────────────────────────────────────────────────

// cache(): generateMetadata and the page body both call getProduct — React's
// request cache collapses that into ONE query per render instead of two.
// Explicit select (not include): a bare include shipped every column of the
// product and each listing — including listings.raw_data, a ~1 KB/row JSONB
// blob never rendered here. With ~86k crawlable ISR product pages, that row
// weight dominated Neon public-network egress. cvMetadata IS rendered
// (synopsis / creators / cv_volume_id), so it stays selected.
const getProduct = cache(async (slug: string) => {
  return prisma.canonicalProduct.findUnique({
    where: { canonicalSlug: slug },
    select: {
      id:            true,
      title:         true,
      description:   true,
      publisher:     true,
      format:        true,
      seriesName:    true,
      volumeNumber:  true,
      issueNumber:   true,
      releaseDate:   true,
      coverImageUrl: true,
      isbn13:        true,
      comicvineId:   true,
      cvMetadata:    true,
      listings: {
        where: {
          retailer   : { isActive: true },
          deletedAt  : null,
          // Exclude dynamic-link stubs that have no real price yet.
          // Bookshop.org listings created before an API key is configured
          // are stored with priceAmount=0.00 / stockStatus=UNKNOWN so that
          // the /go/[id] affiliate redirect still works, but they should not
          // appear in the price-comparison table.
          priceAmount: { gt: 0 },
          // LB-8 (closed 2026-07-13): Amazon has NO live refresh source — the
          // Rainforest integration was retired and the account closed. Past the
          // 30-day freshness threshold Amazon rows are hidden rather than shown
          // greyed-out — a wall of "(stale)" Amazon rows misleads more than it
          // informs. Other retailers keep the existing stale-label treatment:
          // their feeds refresh daily, so stale rows there are rare and honest.
          NOT: {
            AND: [
              { retailer:   { name: { contains: 'amazon', mode: 'insensitive' } } },
              { lastSeenAt: { lt: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000) } },
            ],
          },
        },
        select: {
          id:              true,
          retailerUrl:     true,
          // retailerSku feeds suppressDuplicateRetailerListings (ISBN-13 check)
          retailerSku:     true,
          condition:       true,
          conditionDetail: true,
          priceAmount:     true,
          priceCurrency:   true,
          shippingAmount:  true,
          stockStatus:     true,
          lastSeenAt:      true,
          retailer: {
            select: {
              name:             true,
              domain:           true,
              trustScore:       true,
              affiliateNetwork: true,
              affiliateId:      true,
            },
          },
          priceHistory: {
            orderBy: { recordedAt: 'asc' },
            take:    90,
            select:  { priceAmount: true, priceCurrency: true, recordedAt: true },
          },
        },
        orderBy: { priceAmount: 'asc' },
      },
    },
  })
})

/** Returns price=0 active listings (DYNAMIC_LINK retailers like Forbidden Planet). */
async function getDynamicLinks(canonicalProductId: string) {
  return prisma.retailerListing.findMany({
    where: {
      canonicalProductId,
      deletedAt  : null,
      priceAmount: { lte: 0 },
      retailer   : { isActive: true },
    },
    select: {
      id         : true,
      retailerUrl: true,
      rawData    : true,
      retailer   : { select: { name: true, domain: true, trustScore: true } },
    },
    orderBy: { retailer: { name: 'asc' } },
  })
}

/**
 * Most rows in this strip are dynamic-link stubs that land on a retailer's
 * search page. A row written by scripts/amazon-link-verified.ts is different:
 * it points at ONE confirmed edition, checked against Amazon's own product
 * details. Labelling that "Search" understates what the shopper gets, so the
 * chip copy distinguishes the two. Neither kind carries a price.
 */
function isVerifiedExactLink(rawData: unknown): boolean {
  return (
    typeof rawData === 'object' &&
    rawData !== null &&
    (rawData as { linkOnlyVerified?: unknown }).linkOnlyVerified === true
  )
}

/**
 * Verified Amazon link rows that carry a genuine Creators API price young
 * enough to render (see AMAZON_OFFER_RENDER_MAX_AGE_MS). Module-level so the
 * clock read stays out of the component body.
 */
function freshAmazonOffers<L extends { id: string; rawData: unknown; retailer: { domain: string } }>(links: L[]) {
  const now = Date.now()
  return links.flatMap(link => {
    if (link.retailer.domain !== AMAZON_UK_DOMAIN || !isVerifiedExactLink(link.rawData)) return []
    const offer = readAmazonOffer(link.rawData)
    if (!offer || !isAmazonOfferFresh(offer.fetchedAt, now, AMAZON_OFFER_RENDER_MAX_AGE_MS)) return []
    return [{ link, offer, asOfLabel: formatAmazonAsOf(offer.fetchedAt) }]
  })
}

/** True while a stored listing is younger than `maxAgeMs`. */
function seenWithin(lastSeenAt: Date | string, maxAgeMs: number): boolean {
  return Date.now() - new Date(lastSeenAt).getTime() < maxAgeMs
}

async function getRelated(
  productId: string,
  seriesName: string | null,
  publisher:  string | null,
  format:     string,
) {
  const orClauses: object[] = []

  if (format === 'SINGLE_ISSUE') {
    // For single issues, skip seriesName (same-series issues are in the left
    // column; same-series volumes are in "Collected In"). Instead surface
    // collected editions from the same publisher — different series — for
    // genuine discovery (e.g., Absolute Superman for an AB reader).
    if (publisher) orClauses.push({ publisher, format: { notIn: ['SINGLE_ISSUE'] } })
  } else {
    if (seriesName) orClauses.push({ seriesName })
    if (publisher)  orClauses.push({ publisher, format })
  }

  if (orClauses.length === 0) return []

  return prisma.canonicalProduct.findMany({
    where: {
      id:        { not: productId },
      deletedAt: null,
      OR:        orClauses,
      // For single issues: exclude same-series volumes already in "Collected In"
      ...(format === 'SINGLE_ISSUE' && seriesName
        ? { NOT: { seriesName } }
        : {}),
    },
    select: {
      id:            true,
      title:         true,
      coverImageUrl: true,
      canonicalSlug: true,
      format:        true,
      publisher:     true,
    },
    orderBy: { releaseDate: 'desc' },
    take:    4,
  })
}

/** Single issues in the same series — for collected edition pages only. */
async function getSingleIssues(productId: string, seriesName: string | null) {
  if (!seriesName) return []
  return prisma.canonicalProduct.findMany({
    where: {
      id:         { not: productId },
      seriesName,
      format:     'SINGLE_ISSUE',
      deletedAt:  null,
    },
    select: {
      id:            true,
      title:         true,
      coverImageUrl: true,
      canonicalSlug: true,
      issueNumber:   true,
      releaseDate:   true,
    },
    orderBy: [
      // Chronological reading order: by issue number first, then release date
      { releaseDate: 'asc' },
    ],
    take: 20,
  })
}

/** Collected editions (volumes, omnibuses, etc.) that share the same seriesName.
 *  Used only on SINGLE_ISSUE pages to show "Collected In" section.
 *  No schema change needed — seriesName is the shared key. */
async function getCollectedEditions(productId: string, seriesName: string | null) {
  if (!seriesName) return []
  return prisma.canonicalProduct.findMany({
    where: {
      id:        { not: productId },
      seriesName,
      deletedAt: null,
      format: { in: ['TPB', 'HARDCOVER', 'OMNIBUS', 'ABSOLUTE', 'DELUXE', 'COMPENDIUM', 'MANGA_VOLUME'] },
    },
    select: {
      id:            true,
      title:         true,
      canonicalSlug: true,
      format:        true,
      coverImageUrl: true,
      listings: {
        where: {
          deletedAt  : null,
          priceAmount: { gt: 0 },
          retailer   : { isActive: true },
        },
        select:  { priceAmount: true, priceCurrency: true, stockStatus: true },
        orderBy: { priceAmount: 'asc' },
        take:    1,
      },
    },
    orderBy: { releaseDate: 'asc' },
  })
}

/** Previous and next single issues in the same series, derived from releaseDate.
 *  releaseDate is used (not issueNumber) to avoid the string-sort problem with
 *  issueNumber stored as text ("10" sorts before "2" alphabetically).
 *  For Absolute Batman, each issue has a unique monthly releaseDate — reliable. */
async function getSiblingIssues(
  productId:   string,
  seriesName:  string | null,
  releaseDate: Date | null,
) {
  if (!seriesName || !releaseDate) return { prev: null, next: null }
  const base = { seriesName, format: 'SINGLE_ISSUE', deletedAt: null, id: { not: productId } } as const
  const sel  = { canonicalSlug: true, issueNumber: true, title: true, coverImageUrl: true } as const
  const [prev, next] = await Promise.all([
    prisma.canonicalProduct.findFirst({
      where:   { ...base, releaseDate: { lt: releaseDate } },
      select:  sel,
      orderBy: { releaseDate: 'desc' },
    }),
    prisma.canonicalProduct.findFirst({
      where:   { ...base, releaseDate: { gt: releaseDate } },
      select:  sel,
      orderBy: { releaseDate: 'asc' },
    }),
  ])
  return { prev, next }
}

// ── generateMetadata ──────────────────────────────────────────────────────────

export async function generateMetadata(
  { params }: { params: Promise<{ slug: string }> }
): Promise<Metadata> {
  const { slug } = await params
  const product  = await getProduct(slug)
  if (!product) return { title: 'Not Found' }

  const title       = product.title
  // Search snippets and chat link previews show this verbatim, so it gets the
  // same cleaning as the visible Description: the raw column carries HTML
  // (shares read "<p>Saga is an ongoing…") and some rows are whole wiki pages.
  const cleaned     = product.description ? stripHtmlText(product.description) : ''
  const description = cleaned
    ? (cleaned.length > 200 ? `${cleaned.slice(0, 200).replace(/\s+\S*$/, '')}…` : cleaned)
    : `Compare prices for ${title}${displayPublisher(product.publisher) ? ` from ${displayPublisher(product.publisher)}` : ''}.`
  const url         = `${BASE_URL}/product/${slug}`
  const image       = product.coverImageUrl

  return {
    title:       `${title}`,
    description,
    alternates:  { canonical: url },
    openGraph: {
      title,
      description,
      url,
      type: 'website',
      ...(image ? { images: [{ url: image, width: 400, height: 600, alt: title }] } : {}),
    },
    twitter: {
      card:        image ? 'summary_large_image' : 'summary',
      title,
      description,
      ...(image ? { images: [image] } : {}),
    },
  }
}

// ── Page ──────────────────────────────────────────────────────────────────────

export default async function ProductPage(
  { params }: { params: Promise<{ slug: string }> }
) {
  const { slug } = await params
  const product  = await getProduct(slug)
  if (!product) notFound()

  // Collected editions show single issues from the same series in a separate
  // browseable section. Single issues themselves skip this query (returns []).
  const isCollectedEdition = !['SINGLE_ISSUE'].includes(product.format)

  // Series back-link: derive slug from seriesName and check registry
  const seriesSlug  = product.seriesName ? seriesNameToSlug(product.seriesName) : null
  const seriesEntry = seriesSlug ? getSeriesEntry(seriesSlug) : null

  // CV metadata extraction. Three things we pull out for the editorial hero:
  //   - cv_volume_id: the parent volume for SINGLE_ISSUE products
  //   - synopsis:     CV's full description (often richer than retailer-fed)
  //   - creators:     [{ id, name, role }] — writer / artist / cover etc.
  //
  // For collected editions, comicvine_id IS the volume id — pass it directly to
  // CVIssuesGrid. For SINGLE_ISSUE products (created by scripts/ingest-cv-series.ts),
  // comicvine_id holds the ISSUE id and the volume id lives in cv_metadata.cv_volume_id.
  interface CvMetaShape {
    cv_volume_id?: number | string
    synopsis?:     string | null
    creators?:     Array<{ id?: number; name: string; role?: string }>
  }
  const cvMetaStored = (product as { cvMetadata?: CvMetaShape | null }).cvMetadata ?? null

  // B9: a row flagged cv_match_suspect carries ANOTHER comic's Comic Vine
  // data, so the page shows none of it — no character tags, issue grid or
  // issue count, live CV cover fallback, synopsis (nor a description copied
  // from it, below) or creators. Its title, stored cover, publisher, ISBN and
  // prices still render, and so does a series name the enrichment filled in.
  const cvSuspect = isCvMatchSuspect(cvMetaStored)
  const cvMeta    = cvSuspect ? null : cvMetaStored
  const cvId      = cvSuspect ? null : product.comicvineId

  const cvVolumeIdRaw = product.format === 'SINGLE_ISSUE'
    ? (cvMeta?.cv_volume_id ?? null)
    : cvId
  const cvVolumeId    = cvVolumeIdRaw !== null && cvVolumeIdRaw !== undefined ? String(cvVolumeIdRaw) : null

  // The issue grid shows only a STORED volume. For a row with no id yet it
  // may ask the server to self-heal one (nothing it finds is shown on this
  // view). Only rows from a recognised comics publisher ask: the server
  // refuses every other row anyway (lib/comicvine/publisher-match.ts), and
  // 99% of the rows without an id are non-comic books.
  const selfHealTitle = !cvSuspect && !product.comicvineId && publisherFamilies(product.publisher).size > 0
    ? (product.seriesName ?? product.title)
    : null

  // Description: prefer CV's synopsis when it's substantively longer than the
  // retailer-fed description. CV synopses often include HTML — strip tags for
  // safe server rendering.
  const stripHtml = (s: string) => s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
  const cvSynopsis = cvMeta?.synopsis ? stripHtml(cvMeta.synopsis) : ''
  // B9: the enrichment copies the CV synopsis into a blank description
  // (scripts/enrich-catalogue-cv.ts), so a flagged row's description can be
  // the wrong volume's text as well. Hide that copy here; a description from
  // any other source still shows. The copy still reaches the meta description
  // and JSON-LD, which only a data fix clears.
  const storedSynopsis = cvMetaStored?.synopsis ? stripHtml(cvMetaStored.synopsis) : ''
  const descIsCvCopy   = cvSuspect && storedSynopsis !== '' && !!product.description
    && stripHtml(product.description) === storedSynopsis
  const dbDesc     = product.description && !descIsCvCopy ? stripHtml(product.description) : ''
  const displayDescription = cvSynopsis.length > dbDesc.length + 40 ? cvSynopsis : dbDesc

  // Creators grouped by role for the hero block. CV roles use slash separators
  // like "writer, penciler" for multi-role credits — split them out.
  const creatorsByRole = new Map<string, string[]>()
  for (const c of (cvMeta?.creators ?? [])) {
    if (!c?.name) continue
    const roles = (c.role ?? 'creator').split(/\s*[,/]\s*/).filter(Boolean)
    for (const r of roles) {
      const key = r.toLowerCase().trim()
      const list = creatorsByRole.get(key) ?? []
      if (!list.includes(c.name)) list.push(c.name)
      creatorsByRole.set(key, list)
    }
  }
  // Order roles editorially — writer first, then visual roles
  const ROLE_ORDER = ['writer','penciler','penciller','artist','inker','colorist','cover','letterer','editor']
  let orderedCreators = ROLE_ORDER
    .filter(r => creatorsByRole.has(r))
    .map(r => ({ role: r, names: creatorsByRole.get(r)! }))
  // CC-016 fallback: CV volume-level `people` carry no roles (roles only exist
  // on issue credits), so role-grouping yields nothing and the block vanished
  // even with creators stored. Until the roled backfill covers a product, show
  // the first few names under a generic label — CV orders people by credit
  // count, so the core team leads. Capped: some volumes list 100+ names.
  if (orderedCreators.length === 0 && creatorsByRole.has('creator')) {
    orderedCreators = [{ role: 'creators', names: creatorsByRole.get('creator')!.slice(0, 6) }]
  }

  const [related, dynamicLinks, singleIssues, collectedEditions, siblingIssues, siblingIssueCount] = await Promise.all([
    getRelated(product.id, product.seriesName, product.publisher, product.format),
    getDynamicLinks(product.id),
    isCollectedEdition  ? getSingleIssues(product.id, product.seriesName) : Promise.resolve([]),
    // Single-issue only: volumes/omnibuses that collect this issue (same seriesName)
    !isCollectedEdition ? getCollectedEditions(product.id, product.seriesName) : Promise.resolve([]),
    // Single-issue only: immediately adjacent issues for prev/next nav
    !isCollectedEdition ? getSiblingIssues(product.id, product.seriesName, product.releaseDate ?? null) : Promise.resolve({ prev: null, next: null }),
    // Single-issue only: total issue count for "Issue #X of Y" display
    !isCollectedEdition && product.seriesName
      ? prisma.canonicalProduct.count({ where: { seriesName: product.seriesName, format: 'SINGLE_ISSUE', deletedAt: null } })
      : Promise.resolve(null),
  ])

  // ── Amazon UK: a genuine Creators API price, or just the verified link ────
  // Amazon's price never sits in price_amount (lib/amazonOffer.ts says why).
  // It is a timestamped snapshot on the hand-verified link row, written by the
  // amazon-price-refresh job. It joins the comparison only while it is younger
  // than 23h — with this page's 1h ISR window, never older than Amazon's 24h
  // limit on screen — and always carries its "as of" stamp. Without a fresh
  // snapshot the row stays a "This edition ↗" chip with no price, as before.
  // No live Amazon call happens here; Rainforest stays retired.
  const amazonPriced    = freshAmazonOffers(dynamicLinks)
  const amazonPricedIds = new Set(amazonPriced.map(a => a.link.id))
  // A priced Amazon row moves into the table; it is not repeated as a chip.
  // Unpriced Amazon UK as one neutral "Check price" row inside the OffersTable
  // box. DEFAULT OFF until Amazon Associates clears that placement (see
  // lib/amazonCheckRow.ts). While off, the page keeps today's "More
  // retailers" chip, with the Associates disclosure now shown beside it.
  const amazonInBox = amazonRowInBoxEnabled()
  const amazonSplit = splitAmazonCheckLink(dynamicLinks, amazonPricedIds, {
    isbn13: product.isbn13,
    tag:    process.env.NEXT_PUBLIC_AMAZON_UK_ASSOCIATE_TAG,
  })
  const amazonCheck   = amazonInBox ? amazonSplit.amazon : null
  // A priced Amazon row moves into the table; it is not repeated as a chip.
  const linkOnlyChips = amazonInBox
    ? amazonSplit.others
    : dynamicLinks.filter(l => !amazonPricedIds.has(l.id))
  const chipsIncludeAmazon = linkOnlyChips.some(l => l.retailer.domain === AMAZON_UK_DOMAIN)

  // ── Offer processing ─────────────────────────────────────────────────────
  const IN_STOCK_STATUSES = new Set(['IN_STOCK', 'LOW_STOCK', 'PREORDER'])
  // One trusted offer per retailer where a retailer double-ingested the same
  // product under two SKU schemes (Lets Buy Books ISBN vs merchant id rows).
  const allListings       = suppressDuplicateRetailerListings(product.listings)

  // Best offer = cheapest in-stock listing across all conditions
  const bestListing = allListings.find(l => IN_STOCK_STATUSES.has(l.stockStatus))

  // All offers for the table (in-stock first, then OOS)
  const offers: OfferRow[] = [
    ...allListings.map(l => ({
      listingId:       l.id,
      retailerName:    l.retailer.name,
      retailerUrl:     l.retailerUrl,
      condition:       l.condition,
      conditionDetail: l.conditionDetail,
      priceAmount:     Number(l.priceAmount),
      currency:        l.priceCurrency,
      shippingAmount:  l.shippingAmount !== null ? Number(l.shippingAmount) : null,
      stockStatus:     l.stockStatus,
      lastSeenAt:      l.lastSeenAt.toISOString(),
      trustScore:      l.retailer.trustScore,
    })),
    // Amazon's lowest new price, linked through /go like every trusted row.
    // Shipping stays unknown (OffersV2 carries no delivery data) rather than
    // guessed.
    ...amazonPriced.map(({ link, offer, asOfLabel }) => ({
      listingId:       link.id,
      retailerName:    link.retailer.name,
      retailerUrl:     link.retailerUrl,
      condition:       'NEW',
      conditionDetail: null,
      priceAmount:     Number(offer.amount),
      currency:        offer.currency,
      shippingAmount:  null,
      stockStatus:     offer.stockStatus,
      lastSeenAt:      offer.fetchedAt,
      trustScore:      link.retailer.trustScore,
      priceAsOf:       offer.fetchedAt,
      priceAsOfLabel:  asOfLabel,
    })),
  ]

  // ── Price history sparkline data ─────────────────────────────────────────
  // Merge all price history across listings; bucket by date; take daily minimum.
  const dailyMin = new Map<string, number>()
  for (const l of allListings) {
    for (const ph of l.priceHistory) {
      const day   = ph.recordedAt.toISOString().slice(0, 10)
      const price = Number(ph.priceAmount)
      const cur   = dailyMin.get(day)
      if (cur === undefined || price < cur) dailyMin.set(day, price)
    }
  }
  const sparkPoints: SparkPoint[] = [...dailyMin.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, price]) => ({ date, price }))

  const primaryCurrency = bestListing?.priceCurrency ?? (allListings[0]?.priceCurrency ?? 'GBP')

  // T1-A: Show best price in hero only when the listing is fresh, in-stock,
  // and not stale. Guards against surfacing an outdated price prominently.
  // A fresh, purchasable Amazon price competes for the slot on equal terms and
  // brings its "as of" stamp with it; the table below carries the disclaimer.
  const STALE_MS = 30 * 24 * 60 * 60 * 1000
  type HeroOffer = {
    priceAmount:  number
    currency:     string
    retailerName: string
    stockStatus:  string
    asOfLabel:    string | null
  }
  const heroCandidates: HeroOffer[] = []
  if (
    bestListing != null
    && IN_STOCK_STATUSES.has(bestListing.stockStatus)
    && seenWithin(bestListing.lastSeenAt, STALE_MS)
  ) {
    heroCandidates.push({
      priceAmount:  Number(bestListing.priceAmount),
      currency:     bestListing.priceCurrency,
      retailerName: bestListing.retailer.name,
      stockStatus:  bestListing.stockStatus,
      asOfLabel:    null,
    })
  }
  for (const a of amazonPriced) {
    if (!IN_STOCK_STATUSES.has(a.offer.stockStatus)) continue
    heroCandidates.push({
      priceAmount:  Number(a.offer.amount),
      currency:     a.offer.currency,
      retailerName: a.link.retailer.name,
      stockStatus:  a.offer.stockStatus,
      asOfLabel:    a.asOfLabel,
    })
  }
  // Cheapest wins; on a tie the stored listing keeps the slot (stable sort).
  const heroOffer = heroCandidates
    .filter(c => c.currency === (heroCandidates[0]?.currency ?? 'GBP'))
    .sort((a, b) => a.priceAmount - b.priceAmount)[0] ?? null
  const showHeroPrice = heroOffer !== null

  // The ISBN we are willing to stand behind: shape + 978/979 + checksum.
  // Everything downstream (spec row, description footnote, JSON-LD, the
  // ISBN-keyed eBay lookup in OffersTable) keys off THIS, never the raw column,
  // so an untrusted identifier degrades to honest absence on every surface at
  // once instead of leaking into one of them.
  const trustedIsbn13 = normalizeIsbn13(product.isbn13)

  // ── JSON-LD ──────────────────────────────────────────────────────────────
  // Using @type: Book (not Product) because:
  //   1. Comics/graphic novels/manga are ISBNed books — semantically correct
  //   2. Google's Book rich results support price comparison per retailer
  //   3. Individual Offer items per retailer allow each to surface in Shopping
  // Schema: https://schema.org/Book
  const inStockOffers = allListings.filter(l => IN_STOCK_STATUSES.has(l.stockStatus))

  const jsonLd = {
    '@context': 'https://schema.org',
    '@type':    'Book',
    name:       product.title,
    ...(product.description  ? { description: product.description }  : {}),
    ...(product.coverImageUrl ? { image: product.coverImageUrl }     : {}),
    // Only a validated ISBN is published as book identity. Emitting a
    // checksum-invalid one tells Google this page is a book that does not
    // exist, which damages the record more than emitting nothing.
    ...(trustedIsbn13         ? { isbn: trustedIsbn13 }              : {}),
    ...(displayPublisher(product.publisher)
      ? { publisher: { '@type': 'Organization', name: displayPublisher(product.publisher) } }
      : {}),
    // Individual Offer per retailer — lets Google surface each source's price.
    // Falls back to AggregateOffer summary when no in-stock offers exist.
    ...(inStockOffers.length > 0
      ? {
          offers: [
            // AggregateOffer for the price range summary (rich snippet)
            {
              '@type':       'AggregateOffer',
              offerCount:    inStockOffers.length,
              lowPrice:      Math.min(...inStockOffers.map(l => Number(l.priceAmount))).toFixed(2),
              highPrice:     Math.max(...inStockOffers.map(l => Number(l.priceAmount))).toFixed(2),
              priceCurrency: primaryCurrency,
              availability:  'https://schema.org/InStock',
            },
            // Per-retailer Offer items
            ...inStockOffers.map(l => ({
              '@type':        'Offer',
              price:          Number(l.priceAmount).toFixed(2),
              priceCurrency:  l.priceCurrency,
              availability:   'https://schema.org/InStock',
              url:            `${BASE_URL}/go/${l.id}`,
              seller: {
                '@type': 'Organization',
                name:    l.retailer.name,
              },
            })),
          ],
        }
      : {}),
  }

  // ── No-cover SVG placeholder ────────────────────────────────────────────────
  const NoCoverPlaceholder = ({ className }: { className?: string }) => (
    <div className={`flex flex-col items-center justify-center gap-2 bg-[#1f2937] text-white/30 ${className ?? ''}`}>
      <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
        <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
      </svg>
      <span className="text-xs font-medium">No cover</span>
    </div>
  )

  return (
    <>
      {/* JSON-LD */}
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdScriptString(jsonLd) }}
      />

      <main className="min-h-screen bg-white text-[#0A0A0A]" style={{ scrollBehavior: 'smooth' }}>

        {/* ── Site header — shared Navbar component ─────────────────────── */}
        <Navbar />

        {/* ── Breadcrumb ─────────────────────────────────────────────────── */}
        {/* T1-L: Removed broken "/search" crumb — /search with no query is an
            empty result. "Home / [Title]" is honest and sufficient. */}
        <nav className="max-w-6xl mx-auto px-4 pt-4 pb-2 text-sm text-gray-500" aria-label="Breadcrumb">
          <Link href="/" className="hover:text-[#E8272A] transition-colors">Home</Link>
          <span className="mx-2 text-gray-300">/</span>
          <span className="text-gray-700">{product.title}</span>
        </nav>

        {/* ── SECTION 1: Dark hero band ───────────────────────────────────
            Full-width band. Background colour #111827 matches the homepage
            hero card so the brand reads consistently across pages. Subtle
            red radial glow in the top-right echoes the homepage accent. */}
        <section className="relative bg-[#111827] text-white overflow-hidden">
          {/* Soft red glow — same recipe as the homepage hero accent */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -top-20 -right-20 w-[420px] h-[420px]"
            style={{ background: 'radial-gradient(circle, rgba(232,39,42,0.14) 0%, transparent 65%)' }}
          />
          <div className="relative max-w-6xl mx-auto px-4 py-8 sm:py-12">
            {/* T1-B: Always flex-row. Mobile cover is 90×135 (thumbnail beside title)
                which brings the OffersTable near the fold. sm+ restores the larger
                180×270 editorial cover. */}
            <div className="flex flex-row gap-4 sm:gap-10 items-start">

              {/* Cover — compact on mobile, editorial on sm+ */}
              <div className="flex-shrink-0">
                <CVCoverImage
                  dbCoverUrl={product.coverImageUrl}
                  comicvineId={cvId}
                  title={product.title}
                  sizes="(min-width: 640px) 180px, 90px"
                  priority
                  className="w-[90px] h-[135px] sm:w-[180px] sm:h-[270px] rounded-md sm:rounded-lg shadow-lg sm:shadow-2xl"
                />
              </div>

              {/* Metadata column — uniform "Label: value" rows matching the
                  v1 mockup. Title + series + collects-count sit above the
                  labeled block as the editorial top of the hero. */}
              <div className="flex-1 min-w-0">
                {/* Title */}
                <h1 className="text-xl sm:text-3xl lg:text-4xl font-bold text-white leading-tight mb-2">
                  {product.title}
                </h1>

                {/* Series subtitle (cleaned of trailing punctuation so a
                    series_name like "Absolute Batman," renders as
                    "Absolute Batman · Vol. 2" not "Absolute Batman, · Vol. 2") */}
                {product.seriesName && product.seriesName !== product.title && (() => {
                  const cleanSeries = product.seriesName.replace(/[,;:.\s]+$/, '').trim()
                  return (
                    <p className="text-sm text-white/60 mb-2">
                      {cleanSeries}
                      {product.volumeNumber ? ` · Vol. ${product.volumeNumber}` : ''}
                      {product.issueNumber  ? ` · #${product.issueNumber}`      : ''}
                    </p>
                  )
                })()}

                {/* Collected editions: "Collects N issues" summary.
                    Single issues: "Issue #X of Y" position indicator.
                    The same slot serves both, neither is ever blank. */}
                {isCollectedEdition ? (
                  <IssueCountLine
                    comicvineId={cvVolumeId}
                    enabled={true}
                    className="text-[13px] text-white/60 mt-1 mb-3"
                  />
                ) : product.issueNumber ? (
                  <p className="text-[13px] text-white/60 mt-1 mb-3">
                    Issue #{product.issueNumber}
                    {siblingIssueCount && siblingIssueCount > 1
                      ? ` · ${siblingIssueCount} issues in series`
                      : ''}
                  </p>
                ) : null}

                {/* T1-A: Hero price anchor — answers "how much?" above the fold.
                    Only shown when bestListing is fresh, in-stock, and not stale.
                    Links to #price-comparison for smooth jump to the full table. */}
                {showHeroPrice && heroOffer && (
                  <a
                    href="#price-comparison"
                    className="inline-flex flex-wrap items-baseline gap-x-2 mb-4 group w-fit"
                  >
                    <span className="text-xl sm:text-2xl font-bold text-white tabular-nums">
                      {fmtPrice(heroOffer.priceAmount, heroOffer.currency)}
                    </span>
                    <span className="text-xs text-white/60 group-hover:text-[#E8272A] transition-colors">
                      at {heroOffer.retailerName} ↗
                    </span>
                    {/* Amazon licence 2(i): a price refreshed less than hourly
                        carries its date/time. The link leads to the table,
                        whose footnote holds the full disclaimer. */}
                    {heroOffer.asOfLabel && (
                      <span className="text-[11px] text-white/50">
                        (as of {heroOffer.asOfLabel} · details)
                      </span>
                    )}
                  </a>
                )}

                {/* Labeled metadata rows — uniform "Label: value" format.
                    T1-B: Publisher, Creators and Character Tags hidden on mobile
                    (< sm) to reduce hero height and bring pricing near fold.
                    T1-J: Series row shows plain text fallback when not in registry. */}
                <dl className="space-y-1.5 text-sm">
                  {/* T1-J: Show series for all products that have seriesName.
                      Linked when a registry entry exists; plain text otherwise. */}
                  {product.seriesName && (
                    <LabeledRow label="Series">
                      {seriesEntry && seriesSlug ? (
                        <Link
                          href={`/series/${seriesSlug}`}
                          className="text-white/85 hover:text-[#E8272A] transition-colors underline underline-offset-2 decoration-white/30 hover:decoration-[#E8272A]"
                        >
                          {seriesEntry.displayName}
                        </Link>
                      ) : (
                        <span className="text-white/70">
                          {product.seriesName.replace(/[,;:.\s]+$/, '').trim()}
                        </span>
                      )}
                    </LabeledRow>
                  )}
                  {/* Omitted when the format is unknown (OTHER) — the row used
                      to fall back to the generic "Comic", which reads as a
                      stated format for a record that has none. */}
                  {formatLabel(product.format) && (
                    <LabeledRow label="Format" value={formatLabel(product.format)} />
                  )}
                  {/* T1-B: Publisher hidden on mobile — Format + Status are the
                      decision-critical signals; Publisher is supplementary.
                      W4 Phase 6: displayPublisher omits distributor/retailer
                      names (e.g. "Penguin Random House NZ") — honest-missing
                      beats presenting a distributor as the creative publisher. */}
                  {displayPublisher(product.publisher) && (
                    <div className="hidden sm:block">
                      <LabeledRow label="Publisher" value={displayPublisher(product.publisher)} />
                    </div>
                  )}
                  {product.releaseDate && (
                    <LabeledRow label="Release Date" value={fmtDate(product.releaseDate)} />
                  )}
                  {/* T1-B: Creators hidden on mobile — complex multi-role display
                      takes significant vertical space; visible on sm+ only. */}
                  {orderedCreators.length > 0 && (
                    <div className="hidden sm:block">
                      <LabeledRow label="Creators">
                        <InlineCreators creators={orderedCreators} />
                      </LabeledRow>
                    </div>
                  )}
                  <LabeledRow label="Status" value={statusLabel(heroOffer ?? bestListing)} />
                  {/* ISBN belongs in the spec block, not orphaned at the foot of
                      the description aside where it used to be the only home for
                      it — ~2,000px down the page, below the issue grid, at 11px
                      in gray-400. The catalogue is 99.93% ISBN-populated, so
                      "ISBNs aren't showing up" was always a placement problem
                      rather than a data one (audit 2026-08-26).
                      Rendered only when the value is a TRUSTED ISBN: showing a
                      checksum-invalid identifier is worse than showing none. */}
                  {trustedIsbn13 && (
                    <div className="hidden sm:block">
                      <LabeledRow label="ISBN">
                        <span className="font-mono text-white/70">{trustedIsbn13}</span>
                      </LabeledRow>
                    </div>
                  )}
                  {/* T1-B + T1-I: Character Tags hidden on mobile (async chips
                      add scroll debt). withRow — the component owns the labeled
                      row so no orphaned "Character Tags:" label renders on issues
                      whose CV record has no characters (e.g. most single issues). */}
                  {cvId && (
                    <div className="hidden sm:block">
                      <CVCharacterTags comicvineId={cvId} darkBg withRow />
                    </div>
                  )}
                </dl>
              </div>

              {/* ── Desktop nav cards — 3rd flex item in hero row (lg+) ──────
                  Stacked vertically on the right side of the hero band.
                  Single issues only; hidden below 1024 px. */}
              {!isCollectedEdition && (siblingIssues.prev || siblingIssues.next) && (
                <nav
                  aria-label="Issue navigation"
                  className="hidden lg:flex flex-col gap-2.5 w-44 shrink-0 self-start"
                >
                  {siblingIssues.prev && (
                    <HeroNavCard issue={siblingIssues.prev} direction="prev" />
                  )}
                  {siblingIssues.next && (
                    <HeroNavCard issue={siblingIssues.next} direction="next" />
                  )}
                </nav>
              )}
            </div>

            {/* ── Mobile nav — below the cover+metadata row, still inside the
                dark hero band (< lg).  Border-top gives a clean divider. */}
            {!isCollectedEdition && (siblingIssues.prev || siblingIssues.next) && (
              <nav
                aria-label="Issue navigation"
                className="flex gap-2 lg:hidden mt-5 pt-4 border-t border-white/10"
              >
                {siblingIssues.prev && (
                  <HeroNavCard issue={siblingIssues.prev} direction="prev" className="flex-1" />
                )}
                {siblingIssues.next && (
                  <HeroNavCard issue={siblingIssues.next} direction="next" className="flex-1" />
                )}
              </nav>
            )}
          </div>
        </section>


        {/* ── SECTION 2: Single 3-column content row ────────────────────────
            Three columns on md+ (768px and above):
              [240px LEFT  ] IssueListGrid — 2-col vertical issue covers
              [1fr   CENTRE] Price Comparison + OffersTable + history
              [320px RIGHT ] Description + You Might Also Like

            Below md: collapses to a single column.  Source order is issues
            → pricing → description+YMAL, but Tailwind `order-` classes flip
            mobile to pricing → issues → description → related per spec.
            `order` only applies inside a flex or grid container, so below md
            this must be `flex flex-col`, not a plain block — as a block the
            classes were inert and a phone scrolled past every issue cover in
            the series (72 for Saga, ~11,500px) before reaching a price.

            md–lg (768–1023px) is TWO columns: the issue rail on the left
            spanning both rows, pricing then description on the right. Three
            fixed columns (240 + 320 + gaps) left pricing 112px wide at 768 —
            headers collided and the tabs spilled into Description. Row 2 is
            1fr so the tall rail's height lands there, not under the pricing. */}
        <section className="bg-white">
          <div className="max-w-6xl mx-auto px-4 py-10 sm:py-14">
            <div className="flex flex-col md:grid md:grid-cols-[240px_1fr] md:grid-rows-[auto_1fr] lg:grid-cols-[240px_1fr_320px] lg:grid-rows-none md:gap-8 md:items-start">

              {/* LEFT — Issue grid.  order-2 on mobile so pricing appears
                  first, order-1 on md+ for left column. The grid lists the
                  SERIES' issues from CV on both page types — a collected
                  edition's grid is not its contents, so the old
                  "Collects Issues" label overstated the data (CC-028). */}
              <div className="order-2 md:order-1 md:col-start-1 md:row-start-1 md:row-span-2 lg:row-span-1 min-w-0 mt-10 md:mt-0">
                {(cvVolumeId || selfHealTitle) && (
                  <IssueListGrid
                    comicvineId={cvVolumeId}
                    searchTitle={selfHealTitle}
                    productSlug={slug}
                    comicTitle={product.seriesName ?? product.title}
                    label={'Issues in this series'}
                    columns={2}
                    currentIssueId={product.format === 'SINGLE_ISSUE' ? cvId : null}
                  />
                )}
              </div>

              {/* CENTRE — Price Comparison block.  order-1 on mobile (shows
                  first), order-2 on md+ for centre column.
                  T1-A: id="price-comparison" is the anchor target from the hero
                  price link. scroll-mt-20 keeps the heading clear of the
                  sticky navbar (h-20 = 80px). */}
              <div id="price-comparison" className="order-1 md:order-2 md:col-start-2 md:row-start-1 min-w-0 scroll-mt-20">

                <div className="mb-5">
                  <h2 className="text-2xl font-bold text-[#0A0A0A]">
                    Price Comparison
                    {/* Only show count when SSR-tracked retailer listings exist.
                        When offers.length === 0, eBay marketplace rows may still
                        load client-side — hiding (0) avoids a confusing mismatch.
                        W2-6: "tracked retailer" wording — the bare "(1 listing)"
                        contradicted tab counts once eBay rows loaded ("All (9)"). */}
                    {offers.length > 0 && (
                      <span className="ml-2 text-sm font-normal text-gray-400">
                        ({offers.length} tracked retailer{offers.length !== 1 ? 's' : ''})
                      </span>
                    )}
                  </h2>
                </div>

                <div className="bg-white rounded-xl border border-gray-200 p-4 sm:p-6">
                  <OffersTable
                    offers={offers}
                    isbn13={trustedIsbn13}
                    productTitle={product.title}
                    canonicalProductId={product.id}
                    amazonCheck={amazonCheck}
                  />
                </div>

                {/* T1-H: Renamed from "Also Available At" + "Check price ↗" which
                    implied comparable pricing. These are dynamic-link stubs with
                    no tracked price — the copy now sets honest expectations. */}
                {linkOnlyChips.length > 0 && (
                  <div className="mt-8">
                    <h3 className="text-[11px] font-bold uppercase tracking-[0.14em] text-gray-400 mb-1">
                      More retailers
                    </h3>
                    <p className="text-[11px] text-gray-400 mb-3">
                      No live price — visit to check current price
                    </p>
                    <div className="flex flex-wrap gap-3">
                      {linkOnlyChips.map(l => (
                        <a
                          key={l.id}
                          href={`/go/${l.id}`}
                          target="_blank"
                          rel="noopener noreferrer sponsored"
                          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-white border border-gray-200 hover:border-[#E8272A] hover:text-[#E8272A] text-gray-700 text-sm font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-[#E8272A] focus:ring-offset-1"
                        >
                          {l.retailer.name}
                          <span className="text-gray-400 text-xs">
                            {isVerifiedExactLink(l.rawData) ? 'This edition ↗' : 'Search ↗'}
                          </span>
                        </a>
                      ))}
                    </div>
                    {/* Associates Operating Agreement s.5 statement, beside
                        the Amazon link it discloses. */}
                    {chipsIncludeAmazon && (
                      <p className="mt-3 text-xs text-gray-500">
                        Ad: As an Amazon Associate I earn from qualifying purchases.
                      </p>
                    )}
                  </div>
                )}

                {/* W2-1 / W4: only render once PriceSparkline will actually draw
                    a chart. Its internal threshold is MIN_POINTS = 7, so the gate
                    must match — a >=2 gate let products with 2-6 points render the
                    module and re-show "Not enough price history (N/7)", the exact
                    always-empty panel W2-1 removed (regression surfaced in Wave 4
                    once syncs pushed products into the 2-6 range). */}
                {sparkPoints.length >= 7 && (
                  <div className="mt-10">
                    <h3 className="text-[11px] font-bold uppercase tracking-[0.14em] text-gray-400 mb-3">
                      Price History
                    </h3>
                    <div className="bg-white rounded-xl p-4 border border-gray-200">
                      <Suspense fallback={<div className="h-40 animate-pulse bg-gray-100 rounded" />}>
                        <PriceSparkline points={sparkPoints} currency={primaryCurrency} />
                      </Suspense>
                    </div>
                  </div>
                )}

              </div>

              {/* RIGHT — Description + You Might Also Like.  order-3 always
                  (last on both mobile and desktop). */}
              <aside className="order-3 md:col-start-2 md:row-start-2 lg:col-start-3 lg:row-start-1 min-w-0 mt-10 md:mt-0 space-y-8">
                <div>
                  <h2 className="text-xl font-semibold text-[#0A0A0A] mb-3">
                    Description
                  </h2>
                  {displayDescription ? (
                    <p className="text-[14px] text-gray-700 leading-relaxed">
                      {displayDescription}
                    </p>
                  ) : (
                    <p className="text-[13px] text-gray-400 italic">
                      No description available.
                    </p>
                  )}
                  {/* Mobile-only now: on sm+ the ISBN lives in the spec block
                      beside Format/Publisher, where readers actually look. */}
                  {trustedIsbn13 && (
                    <p className="mt-3 text-[11px] text-gray-400 sm:hidden">
                      ISBN <span className="font-mono text-gray-600">{trustedIsbn13}</span>
                    </p>
                  )}
                </div>

                {/* Single-issue only: "Collected In" — volumes/omnibuses that
                    collect this issue. Links directly to each collected edition. */}
                {!isCollectedEdition && collectedEditions.length > 0 && (
                  <CollectedInModule editions={collectedEditions} />
                )}

                {related.length > 0 && (
                  <div>
                    <h2 className="text-xl font-semibold text-[#0A0A0A] mb-3">
                      {isCollectedEdition
                        ? 'You might also like'
                        : (displayPublisher(product.publisher) ? `More from ${displayPublisher(product.publisher)}` : 'You might also like')}
                    </h2>
                    <div className="grid grid-cols-2 lg:grid-cols-1 gap-3">
                      {related.slice(0, 4).map(r => (
                        <RelatedCard key={r.id} r={r} />
                      ))}
                    </div>
                  </div>
                )}
              </aside>

            </div>
          </div>
        </section>


      </main>
    </>
  )
}

// ── Helper components for the v1 redesign hero + sections ───────────────────

/** "Field: value" labeled row used throughout the dark hero metadata block.
 *  Pass `value` as a string OR drop arbitrary JSX as children. The label
 *  column is fixed-width on sm+ so values align in a clean column. Label
 *  weight is full-bold white to match the mockup's contrast level. */
function LabeledRow({ label, value, children }: {
  label: string
  value?: string | null
  children?: React.ReactNode
}) {
  return (
    <div className="flex flex-col sm:flex-row sm:items-baseline gap-1 sm:gap-3">
      <dt className="text-white font-bold text-sm sm:w-[120px] sm:flex-shrink-0">
        {label}:
      </dt>
      <dd className="text-white/85 text-sm min-w-0 flex-1">
        {children ?? value ?? ''}
      </dd>
    </div>
  )
}

/** Inline creators line — "Writer: [A] Scott Snyder | Artist: [B] Greg Capullo"
 *  Sits inside a LabeledRow as the value. Avatars are colored initials
 *  (no real photos in cv_metadata). */
function InlineCreators({ creators }: { creators: Array<{ role: string; names: string[] }> }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1.5">
      {creators.slice(0, 3).map(({ role, names }, i) => {
        const primary = names[0] ?? ''
        const initial = (primary[0] || '?').toUpperCase()
        const extra   = names.length > 1 ? ` +${names.length - 1}` : ''
        const hue     = [...primary].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 0) % 360
        const roleLabel = role.charAt(0).toUpperCase() + role.slice(1)
        return (
          <span key={role} className="inline-flex items-center gap-1.5">
            {i > 0 && <span className="text-white/30 mx-1">|</span>}
            <span className="text-white/60">{roleLabel}:</span>
            <span
              className="inline-flex items-center justify-center w-5 h-5 rounded-full text-[10px] font-bold text-white"
              style={{ background: `hsl(${hue}, 45%, 38%)` }}
              aria-hidden="true"
            >
              {initial}
            </span>
            <span className="text-white">{primary}{extra && <span className="text-white/50">{extra}</span>}</span>
          </span>
        )
      })}
    </span>
  )
}

/** Status string derived from the best current listing's stock — fed into
 *  the LabeledRow as plain text (no chip, no dot, matches mockup spec). */
function statusLabel(bestListing: { stockStatus: string } | null | undefined): string {
  switch (bestListing?.stockStatus) {
    case 'IN_STOCK':     return 'In Stock'
    case 'LOW_STOCK':    return 'Low Stock'
    case 'PREORDER':     return 'Pre-order'
    case 'OUT_OF_STOCK': return 'Out of Stock'
    default:             return 'Check Availability'
  }
}

/** Small card used in the "You Might Also Like" sidebar — cover thumb +
 *  title + format/publisher line. Inline no-cover SVG to avoid pulling
 *  the page's local NoCoverPlaceholder. */
function RelatedCard({ r }: {
  r: { id: string; title: string; coverImageUrl: string | null; canonicalSlug: string; format: string; publisher: string | null }
}) {
  // null when the format is unknown — the line then carries publisher alone
  // rather than naming a format this record does not have.
  const fmt = formatLabel(r.format)
  return (
    <Link
      href={`/product/${r.canonicalSlug}`}
      className="group flex gap-3 rounded-lg p-2 -mx-2 hover:bg-gray-50 transition-colors focus:outline-none focus:ring-2 focus:ring-[#E8272A] focus:ring-offset-1"
    >
      <div className="cover-card-sm flex-shrink-0 w-[56px] h-[80px] rounded overflow-hidden bg-gray-100 shadow-sm">
        {/* next/image only for allowlisted hosts — a DB cover URL on any other
            host crashes the page in dev and 400s in production (war-room find:
            AWIN productserve URLs reached cover_image_url). */}
        {r.coverImageUrl && !isBadCoverUrl(r.coverImageUrl) ? (
          canUseNextImage(r.coverImageUrl) ? (
            <Image
              src={r.coverImageUrl}
              alt={r.title}
              width={56}
              height={80}
              className="w-full h-full object-cover"
            />
          ) : (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={r.coverImageUrl}
              alt={r.title}
              width={56}
              height={80}
              className="w-full h-full object-cover"
            />
          )
        ) : (
          <div className="w-full h-full flex items-center justify-center text-gray-300">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
              <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
            </svg>
          </div>
        )}
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-[13px] font-semibold text-gray-900 line-clamp-2 group-hover:text-[#E8272A] transition-colors leading-snug">
          {r.title}
        </p>
        <p className="text-[10px] text-gray-400 mt-1 uppercase tracking-[0.1em] font-medium">
          {fmt}
          {displayPublisher(r.publisher) && <span>{fmt ? ' · ' : ''}{displayPublisher(r.publisher)}</span>}
        </p>
      </div>
    </Link>
  )
}

// ── Single-issue-specific components ────────────────────────────────────────

/** Dark translucent nav card rendered inside the hero band.
 *  Desktop: stacked vertically in the right column of the hero flex row.
 *  Mobile:  displayed side-by-side below the metadata, separated by a
 *           white/10 border-top.
 *
 *  Design:  cover thumbnail flush-left (no rounded corners — clipped by the
 *           parent's overflow-hidden), label + issue number centred, arrow
 *           flush-right.  Hover lifts the bg/border opacity for tactile
 *           feedback without leaving the dark-hero palette. */
function HeroNavCard({ issue, direction, className = '' }: {
  issue: { canonicalSlug: string; issueNumber: string | null; title: string; coverImageUrl: string | null }
  direction: 'prev' | 'next'
  className?: string
}) {
  const label    = direction === 'prev' ? 'Previous Issue' : 'Next Issue'
  const issueNum = issue.issueNumber ? `Issue #${issue.issueNumber}` : issue.title
  const hasCover = issue.coverImageUrl && !isBadCoverUrl(issue.coverImageUrl)

  return (
    <Link
      href={`/product/${issue.canonicalSlug}`}
      aria-label={`${label}: ${issueNum}`}
      className={[
        'group flex items-center gap-0 rounded-lg overflow-hidden',
        'bg-white/[0.07] border border-white/[0.12]',
        'hover:bg-white/[0.14] hover:border-white/25',
        'transition-all duration-200',
        'focus:outline-none focus-visible:ring-2 focus-visible:ring-[#E8272A]',
        'focus-visible:ring-offset-2 focus-visible:ring-offset-[#111827]',
        className,
      ].join(' ')}
    >
      {/* Cover thumbnail — flush with all card edges via overflow-hidden */}
      <div className="shrink-0 w-10 self-stretch">
        {hasCover ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={issue.coverImageUrl!}
            alt=""
            className="w-full h-full object-cover"
          />
        ) : (
          <div className="w-full h-full min-h-[52px] bg-white/10 flex items-center justify-center">
            <span className="text-white/30 text-[10px] font-medium">
              {issue.issueNumber ? `#${issue.issueNumber}` : '?'}
            </span>
          </div>
        )}
      </div>

      {/* Label + issue number */}
      <div className="flex-1 min-w-0 px-3 py-2.5">
        <p className="text-[10px] font-semibold text-white/50 uppercase tracking-wider leading-none mb-1">
          {label}
        </p>
        <p className="text-[13px] font-bold text-white leading-tight truncate">
          {issueNum}
        </p>
      </div>

      {/* Arrow — brightens on hover */}
      <div
        className="shrink-0 pr-3 pl-1 text-lg text-white/40 group-hover:text-white/80 transition-colors"
        aria-hidden="true"
      >
        {direction === 'prev' ? '←' : '→'}
      </div>
    </Link>
  )
}

/** "Collected In" module — shows volumes/omnibuses that collect this issue.
 *  Cover thumbnail + title + lowest tracked price. "Out of stock" is not
 *  surfaced — price is always a useful reference even when OOS. */
function CollectedInModule({ editions }: {
  editions: Array<{
    id:            string
    title:         string
    canonicalSlug: string
    format:        string
    coverImageUrl: string | null
    listings:      Array<{ priceAmount: unknown; priceCurrency: string; stockStatus: string }>
  }>
}) {
  return (
    <div>
      <h2 className="text-xl font-semibold text-[#0A0A0A] mb-3">Collected in</h2>
      <div className="space-y-2">
        {editions.map(e => {
          const listing   = e.listings[0] ?? null
          const price     = listing ? Number(listing.priceAmount) : null
          const fmtLabel  = formatLabel(e.format)
          const priceText = price !== null
            ? new Intl.NumberFormat('en-GB', { style: 'currency', currency: listing!.priceCurrency, maximumFractionDigits: 2 }).format(price)
            : null
          const hasCover  = e.coverImageUrl && !isBadCoverUrl(e.coverImageUrl)

          return (
            <Link
              key={e.id}
              href={`/product/${e.canonicalSlug}`}
              className="group flex items-center gap-3 p-3 rounded-lg border border-gray-200 hover:border-[#E8272A] hover:bg-gray-50 transition-all focus:outline-none focus:ring-2 focus:ring-[#E8272A] focus:ring-offset-1"
            >
              {/* Cover thumbnail */}
              <div className="cover-card-sm w-10 h-14 rounded overflow-hidden bg-gray-100 shrink-0">
                {hasCover ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={e.coverImageUrl!} alt="" className="w-full h-full object-cover" /* eslint-disable-line @next/next/no-img-element */ />
                ) : (
                  <div className="w-full h-full flex items-center justify-center text-gray-300">
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                      <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
                    </svg>
                  </div>
                )}
              </div>

              {/* Metadata */}
              <div className="flex-1 min-w-0">
                <p className="text-[13px] font-semibold text-gray-900 group-hover:text-[#E8272A] transition-colors leading-snug line-clamp-2">
                  {e.title}
                </p>
                {fmtLabel && (
                  <p className="text-[10px] text-gray-400 uppercase tracking-[0.08em] font-medium mt-0.5">
                    {fmtLabel}
                  </p>
                )}
              </div>

              {/* Price — shown always; omit stock status to avoid negative signals */}
              <div className="text-right shrink-0">
                {priceText ? (
                  <p className="text-[13px] font-semibold text-gray-700 group-hover:text-[#E8272A] transition-colors">
                    {priceText}
                  </p>
                ) : (
                  /* W2-4: honest missing-price state */
                  <p className="text-[12px] text-gray-400">No price yet</p>
                )}
                <span className="text-gray-300 group-hover:text-[#E8272A] text-xs transition-colors" aria-hidden="true">→</span>
              </div>
            </Link>
          )
        })}
      </div>
    </div>
  )
}

// T1-G: BestPriceBadge removed. Price is now anchored in the hero (T1-A)
// and the table-row badge marks it inline with the correct brand colour.
// One signal, one location, no duplicate. See OffersTable.tsx isBest badge.
