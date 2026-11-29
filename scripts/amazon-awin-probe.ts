/**
 * amazon-awin-probe.ts — READ-ONLY. Establishes what the Awin "Amazon Sellers
 * Programme (UK)" feeds (advertiser 118045) actually carry, before any code
 * treats them as a price source.
 *
 * Why this exists as its own script rather than another entry in
 * awin-feed-probe.ts: the two Amazon feeds are named
 * `ProductDeepLinksPerASIN(Default)` and `StoreFrontLinksPerASIN`, which are
 * LINK feeds by name. A link feed and a price feed are downloaded identically
 * and parse identically — the difference only shows up in whether the rows
 * carry a `search_price`. So the first question is not "can we download it"
 * but "is there a price in it at all", and that question needs the RAW header
 * and RAW rows, not the adapter's normalised view, because the normaliser
 * silently yields empty strings for absent columns.
 *
 * Zero database writes. One HTTP request per feed, aborted after the first few
 * kilobytes — a 12k-product feed costs a handful of rows, not the whole file.
 *
 * The datafeed key is never printed: it appears only inside the download URL,
 * which is passed to the adapter and never logged, and every error is put
 * through redactFeedSecrets first.
 *
 *   npx dotenv -e <main>/.env.local -- npx tsx scripts/amazon-awin-probe.ts
 */
import { downloadFeed, redactFeedSecrets } from '@/lib/adapters/awin-feed'

const KEY = process.env.AWIN_DATAFEED_KEY

/** Advertiser 118045, both feeds, as listed by scripts/awin-entitlements.ts. */
const FEEDS = [
  { feedId: '110672', name: 'ProductDeepLinksPerASIN(Default)', products: 12247 },
  { feedId: '110739', name: 'StoreFrontLinksPerASIN',           products: 10037 },
]

/** Columns that decide whether a feed can be a price source at all. */
const PRICE_COLUMNS = [
  'search_price', 'store_price', 'rrp_price', 'display_price', 'product_price',
  'base_price', 'currency', 'in_stock', 'stock_quantity', 'condition',
  'delivery_cost', 'valid_from', 'valid_to', 'last_updated',
]

/** Columns that decide whether a row can be matched to one of our editions. */
const IDENTIFIER_COLUMNS = ['isbn', 'ean', 'upc', 'mpn', 'merchant_product_id', 'aw_product_id', 'asin', 'model_number']

function splitCsv(line: string): string[] {
  const out: string[] = []
  let cur = '', inQ = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (c === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++ } else inQ = !inQ
    } else if (c === ',' && !inQ) { out.push(cur); cur = '' }
    else cur += c
  }
  out.push(cur)
  return out.map(s => s.trim())
}

/** Read just enough of the decompressed stream to see the header and a few rows. */
async function headOfFeed(feedId: string, apiKey: string, wantLines: number): Promise<string[]> {
  const url = `https://productdata.awin.com/datafeed/download/apikey/${apiKey}/fid/${feedId}/format/csv/language/en/delimiter/%2C/compression/gzip/`
  const stream = await downloadFeed(url)
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  try {
    while (buf.split('\n').length <= wantLines) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      if (buf.length > 2_000_000) break   // hard ceiling; a header is never this big
    }
  } finally {
    // Abandon the rest of the download — we only needed the head.
    await reader.cancel().catch(() => {})
  }
  return buf.split(/\r?\n/).slice(0, wantLines).filter(l => l.length > 0)
}

async function main() {
  console.log('# Awin Amazon Sellers Programme (UK) — advertiser 118045\n')
  console.log(`AWIN_DATAFEED_KEY : ${KEY ? 'SET' : 'NOT SET'}`)
  if (!KEY) { console.log('\nNo datafeed key — nothing to probe.'); return }

  for (const f of FEEDS) {
    console.log(`\n═══ feed ${f.feedId} — "${f.name}" (${f.products.toLocaleString()} products listed) ═══`)
    let lines: string[]
    try {
      lines = await headOfFeed(f.feedId, KEY, 4)
    } catch (e) {
      console.log(`  FAILED: ${redactFeedSecrets(e instanceof Error ? e.message : String(e))}`)
      continue
    }
    if (lines.length === 0) { console.log('  empty feed'); continue }

    const header = splitCsv(lines[0])
    console.log(`  ${header.length} columns\n`)
    console.log(`  all columns: ${header.join(' | ')}\n`)

    const has = (want: string) => header.some(h => h.toLowerCase() === want.toLowerCase())
    console.log('  price/availability columns:')
    for (const c of PRICE_COLUMNS) console.log(`    ${has(c) ? 'PRESENT' : 'absent '}  ${c}`)
    console.log('  identifier columns:')
    for (const c of IDENTIFIER_COLUMNS) console.log(`    ${has(c) ? 'PRESENT' : 'absent '}  ${c}`)

    // Show the actual values of the first rows, so a column that exists but is
    // always empty cannot be mistaken for a usable price.
    for (const [n, line] of lines.slice(1).entries()) {
      const cells = splitCsv(line)
      console.log(`\n  ── row ${n + 1} ──`)
      for (const [i, h] of header.entries()) {
        const v = cells[i] ?? ''
        if (v === '') continue
        const shown = v.length > 110 ? `${v.slice(0, 110)}…` : v
        console.log(`    ${h.padEnd(26)} ${redactFeedSecrets(shown)}`)
      }
      const empties = header.filter((_, i) => (cells[i] ?? '') === '')
      console.log(`    (${empties.length} empty column(s): ${empties.join(', ') || '—'})`)
    }
  }
}

main().catch(e => {
  console.error(redactFeedSecrets(e instanceof Error ? (e.stack ?? e.message) : String(e)))
  process.exit(1)
})
