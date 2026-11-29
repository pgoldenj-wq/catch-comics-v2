/**
 * amazon-awin-coverage.ts — READ-ONLY. Measures how much of the Catch Comics
 * catalogue the Awin "Amazon Sellers Programme (UK)" feeds (advertiser 118045)
 * could actually price.
 *
 * Both feeds are small (12,247 and 10,037 products), so unlike
 * awin-feed-overlap.ts this streams them in full — the whole population, not a
 * sample, so the coverage number is a census rather than an estimate.
 *
 * WHY THIS PARSES THE RAW CSV INSTEAD OF USING parseCsvFeed
 * ─────────────────────────────────────────────────────────
 * The adapter's `mapCsvRow` is a normaliser for ingestion, not for
 * measurement, and it lies in both directions if you measure with it:
 *
 *   - it DEFAULTS `condition` to "new" and `currency` to "GBP" when the column
 *     is blank, so a feed that states neither reports 100% new GBP stock;
 *   - it DROPS every column it does not ingest — `merchant_category`, `mpn`,
 *     `product_GTIN`, `brand_name` — so a populated column reads as empty.
 *
 * A first pass of this script used it and produced "condition new: 12,247" and
 * "categories (none): 12,247" for a feed that in fact states no condition at
 * all and does carry categories. The headline was unaffected, but a composition
 * claim that is an artefact of our own normaliser is exactly the kind of thing
 * this measurement exists to avoid. So: raw columns for every reported fact,
 * and the adapter's own identifier rule for the one number that must match
 * ingestion behaviour.
 *
 * What it reports, in the order that decides whether this is a price source:
 *
 *   feed rows
 *     → rows with ANY book identifier (isbn / ean / upc / product_GTIN)
 *     → rows yielding a CHECKSUM-VALID ISBN-13 via the adapter's own extractor
 *     → exact matches against existing canonical_products
 *     → of those, comic-eligible, in stock, priced
 *
 * It also reports what the feed IS made of, because "Amazon UK pricing" and
 * "pricing from the Amazon sellers who happen to have joined an affiliate
 * network" are very different claims.
 *
 * Zero database writes. One HTTP request per feed. The datafeed key is never
 * printed; every error goes through redactFeedSecrets.
 *
 *   npm run amazon:awin:coverage
 */
import { PrismaClient }             from '@prisma/client'
import { Readable }                 from 'node:stream'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join }            from 'node:path'

import {
  downloadFeed, extractAwinIdentifiers, redactFeedSecrets,
  type AwinProduct,
} from '@/lib/adapters/awin-feed'

const prisma = new PrismaClient()
const KEY = process.env.AWIN_DATAFEED_KEY

const FEEDS = [
  { feedId: '110672', name: 'ProductDeepLinksPerASIN(Default)' },
  { feedId: '110739', name: 'StoreFrontLinksPerASIN' },
]

const MATCH_BATCH = 1_000

/** Titles that look like a comic, graphic novel or manga. */
const COMIC_RE = /\b(comic|graphic novel|manga|omnibus|tpb|trade paperback|compendium|deluxe edition)\b|\bvol(ume)?\.?\s*\d/i
/** Publisher / imprint names that would indicate real comic stock. */
const COMIC_BRAND_RE = /\b(marvel|dc comics|image comics|dark horse|idw|viz media|kodansha|boom! studios|titan books|rebellion|yen press|seven seas|dynamite|vertigo|oni press|fantagraphics|tokyopop|square enix)\b/i

const log = (m: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`)

interface Row {
  sku: string; asin: string; name: string; brand: string; category: string
  price: number; currency: string; inStock: boolean; condition: string; link: string
}

/** Stream the raw CSV rows, untouched by the ingestion normaliser. */
async function* rawRows(feedId: string): AsyncGenerator<Record<string, string>> {
  const url = `https://productdata.awin.com/datafeed/download/apikey/${KEY}/fid/${feedId}/format/csv/language/en/delimiter/%2C/compression/gzip/`
  const stream = await downloadFeed(url)
  // @ts-ignore -- csv-parse resolves at runtime, as in the adapter
  const { parse } = require('csv-parse') as { parse: (opts: object) => NodeJS.ReadWriteStream }
  const parser = Readable.fromWeb(stream as Parameters<typeof Readable.fromWeb>[0])
    .pipe(parse({ columns: true, skip_empty_lines: true, trim: true, bom: true }))
  for await (const row of parser as AsyncIterable<Record<string, string>>) yield row
}

async function streamFeed(feedId: string) {
  let rows = 0
  let withRawId = 0, withValidIsbn = 0, priced = 0, inStockRows = 0
  const byIsbn = new Map<string, Row>()
  const categories = new Map<string, number>()
  const sellers = new Set<string>()
  const currencies = new Map<string, number>()
  const conditions = new Map<string, number>()
  const idColumns = new Map<string, number>()
  const comicish: Row[] = []

  for await (const raw of rawRows(feedId)) {
    rows++
    if (rows % 5_000 === 0) log(`  …${rows.toLocaleString()} rows`)
    const str = (k: string) => String(raw[k] ?? '').trim()

    // Per-column identifier presence, so "0 identifiers" names which columns
    // were actually inspected rather than asserting a blanket absence.
    let any = false
    for (const c of ['isbn', 'ean', 'upc', 'product_GTIN', 'mpn']) {
      if (str(c)) {
        idColumns.set(c, (idColumns.get(c) ?? 0) + 1)
        if (c !== 'mpn') any = true   // mpn here is the ASIN, not a book id
      }
    }
    if (any) withRawId++

    const price = Number(str('search_price'))
    if (Number.isFinite(price) && price > 0) priced++
    const inStock = str('in_stock') === '1'
    if (inStock) inStockRows++

    const cat = str('merchant_category') || '(blank)'
    categories.set(cat, (categories.get(cat) ?? 0) + 1)
    // merchant_product_id is "<sellerId>_<ASIN>"; the prefix is the only
    // marketplace-seller signal the feed carries.
    const sku = str('merchant_product_id')
    sellers.add(sku.includes('_') ? sku.split('_')[0] : '(unknown)')
    const cur = str('currency') || '(blank)'
    currencies.set(cur, (currencies.get(cur) ?? 0) + 1)
    const cond = str('condition') || '(blank)'
    conditions.set(cond, (conditions.get(cond) ?? 0) + 1)

    const row: Row = {
      sku, asin: str('mpn'), name: str('product_name').slice(0, 200),
      brand: str('brand_name'), category: cat,
      price: Number.isFinite(price) ? price : 0, currency: cur,
      inStock, condition: cond,
      link: str('aw_deep_link') || str('merchant_deep_link'),
    }
    if (COMIC_RE.test(row.name) || COMIC_BRAND_RE.test(`${row.name} ${row.brand}`)) comicish.push(row)

    // The adapter's OWN rule, so this number predicts what an ingest would
    // match: shape + Bookland prefix + checksum. An ASIN or a
    // "<sellerId>_<ASIN>" SKU cannot pass it, which is the point.
    const asProduct = {
      isbn: str('isbn'), ean: str('ean') || str('product_GTIN'), upc: str('upc'),
      merchant_product_id: sku,
    } as AwinProduct
    const { isbn13 } = extractAwinIdentifiers(asProduct)
    if (isbn13) {
      withValidIsbn++
      if (!byIsbn.has(isbn13)) byIsbn.set(isbn13, row)
    }
  }

  return { rows, withRawId, withValidIsbn, priced, inStockRows, byIsbn, categories, sellers, currencies, conditions, idColumns, comicish }
}

async function main() {
  if (!KEY) { console.log('AWIN_DATAFEED_KEY not set.'); return }

  const summary: Record<string, unknown>[] = []

  for (const f of FEEDS) {
    console.log(`\n═══ feed ${f.feedId} — "${f.name}" ═══`)
    const t0 = Date.now()

    let s: Awaited<ReturnType<typeof streamFeed>>
    try {
      s = await streamFeed(f.feedId)
    } catch (e) {
      console.log(`  FAILED: ${redactFeedSecrets(e instanceof Error ? e.message : String(e))}`)
      summary.push({ feed: f.feedId, error: 'download or parse failed' })
      continue
    }
    const secs = ((Date.now() - t0) / 1000).toFixed(1)
    log(`  streamed ${s.rows.toLocaleString()} rows in ${secs}s`)

    // ── Match the checksum-valid ISBNs against the EXISTING catalogue ───────
    const isbns = [...s.byIsbn.keys()]
    const matched: { id: string; isbn_13: string; title: string; canonical_slug: string; eligible: boolean }[] = []
    for (let i = 0; i < isbns.length; i += MATCH_BATCH) {
      const batch = isbns.slice(i, i + MATCH_BATCH)
      const hit = await prisma.$queryRaw<typeof matched>`
        SELECT cp.id::text, cp.isbn_13, cp.title, cp.canonical_slug,
               (cp.comicvine_id IS NOT NULL OR cp.cv_metadata IS NOT NULL
                OR cp.publisher ILIKE ANY(ARRAY['%marvel%','%dc comic%','%image comic%','%dark horse%','%idw%','%viz%','%kodansha%','%boom%','%titan%','%rebellion%','%yen press%','%seven seas%','%dynamite%','%vertigo%','%oni press%','%fantagraphics%','%tokyopop%','%square enix%'])) AS eligible
        FROM canonical_products cp
        WHERE cp.isbn_13 = ANY(${batch}::text[]) AND cp.deleted_at IS NULL`
      matched.push(...hit)
    }
    const eligible = matched.filter(m => m.eligible)
    const rowFor = (m: { isbn_13: string }) => s.byIsbn.get(m.isbn_13)!
    const inStock = eligible.filter(m => rowFor(m).inStock)
    const pricedEligible = inStock.filter(m => rowFor(m).price > 0)

    console.log(`\n  FUNNEL`)
    console.log(`    feed rows                              ${s.rows.toLocaleString()}`)
    console.log(`    rows with a price > 0                  ${s.priced.toLocaleString()}`)
    console.log(`    rows in stock                          ${s.inStockRows.toLocaleString()}`)
    console.log(`    rows with ANY book identifier          ${s.withRawId.toLocaleString()}   (isbn / ean / upc / product_GTIN non-empty)`)
    console.log(`    rows with a checksum-valid ISBN-13     ${s.withValidIsbn.toLocaleString()}`)
    console.log(`    distinct such ISBNs                    ${s.byIsbn.size.toLocaleString()}`)
    console.log(`    exact catalogue matches                ${matched.length.toLocaleString()}`)
    console.log(`    of those, comic-eligible               ${eligible.length.toLocaleString()}`)
    console.log(`    …and in stock                          ${inStock.length.toLocaleString()}`)
    console.log(`    …and priced                            ${pricedEligible.length.toLocaleString()}`)

    console.log(`\n  WHAT THE FEED IS MADE OF  (raw columns, no normaliser defaults)`)
    console.log(`    identifier columns populated           ${[...s.idColumns].map(([k, v]) => `${k}:${v}`).join(', ') || 'NONE'}`)
    console.log(`    distinct marketplace sellers           ${s.sellers.size.toLocaleString()}`)
    console.log(`    currencies                             ${[...s.currencies].map(([k, v]) => `${k}:${v}`).join(', ')}`)
    console.log(`    condition values                       ${[...s.conditions].map(([k, v]) => `${k}:${v}`).join(', ')}`)
    console.log(`    rows whose title looks like a comic    ${s.comicish.length.toLocaleString()}`)
    console.log(`    top 15 merchant categories:`)
    for (const [c, n] of [...s.categories].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
      console.log(`      ${String(n).padStart(6)}  ${c}`)
    }
    if (s.comicish.length) {
      console.log(`    comic-looking examples (inspect these — most are false positives):`)
      for (const c of s.comicish.slice(0, 10)) {
        console.log(`      ${c.currency} ${String(c.price).padStart(8)} · ASIN ${c.asin.padEnd(12)} · ${c.category.slice(0, 26).padEnd(26)} · "${c.name.slice(0, 56)}"`)
      }
    }
    if (eligible.length) {
      console.log(`\n  MATCHED COMIC EDITIONS`)
      for (const m of eligible.slice(0, 25)) {
        const r = rowFor(m)
        console.log(`    ${r.currency} ${String(r.price).padStart(8)} · ${m.isbn_13} · stock ${r.inStock ? 'yes' : 'no '} · ${m.canonical_slug}`)
      }
    }

    const artefact = {
      feedId: f.feedId, feedName: f.name, advertiserId: '118045',
      measuredAt: new Date().toISOString(), streamSeconds: Number(secs),
      measuredFrom: 'raw CSV columns — the ingestion normaliser is not used, see the file header',
      funnel: {
        feedRows: s.rows, rowsPriced: s.priced, rowsInStock: s.inStockRows,
        rowsWithAnyBookIdentifier: s.withRawId,
        rowsWithValidIsbn13: s.withValidIsbn, distinctValidIsbns: s.byIsbn.size,
        catalogueMatches: matched.length, comicEligible: eligible.length,
        comicEligibleInStock: inStock.length, comicEligibleInStockPriced: pricedEligible.length,
      },
      composition: {
        identifierColumnsPopulated: Object.fromEntries(s.idColumns),
        distinctSellers: s.sellers.size,
        currencies: Object.fromEntries(s.currencies),
        conditions: Object.fromEntries(s.conditions),
        comicLookingTitles: s.comicish.length,
        topCategories: Object.fromEntries([...s.categories].sort((a, b) => b[1] - a[1]).slice(0, 25)),
      },
      comicLookingSample: s.comicish.slice(0, 50).map(c => ({
        asin: c.asin, name: c.name, brand: c.brand, category: c.category,
        price: c.price, currency: c.currency, inStock: c.inStock, condition: c.condition,
      })),
      matchedEditions: eligible.map(m => ({
        productId: m.id, slug: m.canonical_slug, title: m.title, isbn13: m.isbn_13, ...rowFor(m),
      })),
    }
    const out = join(process.cwd(), 'launch', 'operations', `amazon-awin-coverage-${f.feedId}.json`)
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, JSON.stringify(artefact, null, 2) + '\n')
    console.log(`\n    -> ${out}`)

    summary.push({ feed: f.feedId, ...artefact.funnel, sellers: s.sellers.size, comicTitles: s.comicish.length })
  }

  console.log('\n═══ SUMMARY ═══')
  console.table(summary)
  await prisma.$disconnect()
}

main().catch(async e => {
  await prisma.$disconnect()
  console.error(redactFeedSecrets(e instanceof Error ? (e.stack ?? e.message) : String(e)))
  process.exit(1)
})
