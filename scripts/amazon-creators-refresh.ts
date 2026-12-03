/**
 * amazon-creators-refresh.ts — run the Amazon UK price refresh by hand.
 *
 * The same bounded pass the `amazon-price-refresh` Inngest job runs every six
 * hours (lib/amazonCreatorsRefresh.ts): only hand-verified Amazon link rows,
 * at most 50 of them, at most 5 getItems calls to a free API.
 *
 *   npm run amazon:prices:dry   — calls Amazon, prints every decision, writes NOTHING
 *   npm run amazon:prices       — same, and stores/clears rawData.amazonOffer
 *
 * Exit codes: 0 ok · 2 blocked by Amazon (account eligibility) · 1 error.
 *
 * A hand run cannot revalidate ISR pages; product pages pick the change up on
 * their next hourly regeneration. The scheduled job revalidates immediately.
 */

import { assertJobAllowed } from '../lib/costguard/gate'
import { refreshAmazonOffers, MAX_REFRESH_ROWS } from '../lib/amazonCreatorsRefresh'
import { prisma } from '../lib/prisma'

const WRITE = process.argv.includes('--write')

async function main(): Promise<number> {
  await assertJobAllowed({
    operation:          'script:amazon-price-refresh',
    jobClass:           'nonessential',
    provider:           'external-api',
    estRows:            MAX_REFRESH_ROWS,
    estRequests:        1 + Math.ceil(MAX_REFRESH_ROWS / 10),
    estExternalCostUsd: 0,
    maxRuntimeMs:       2 * 60_000,
    write:              WRITE,
    dryRun:             !WRITE,
  })

  console.log(`\n═══ AMAZON UK PRICE REFRESH — ${WRITE ? 'WRITE' : 'DRY RUN (no writes)'} ═══`)
  const s = await refreshAmazonOffers({ write: WRITE })

  console.log(`  status    : ${s.status}${s.reason ? ` — ${s.reason}` : ''}`)
  if (s.requestId) console.log(`  requestId : ${s.requestId} (Amazon's id for this refusal)`)
  console.log(`  targets   : ${s.targets} verified Amazon link row(s)`)
  console.log(`  API calls : ${s.apiCalls} getItems`)
  console.log(`  priced    : ${s.priced}    cleared: ${s.cleared}`)

  if (s.rows.length > 0) console.log('')
  for (const r of s.rows) {
    const mark = r.outcome === 'offer' ? '£' : '·'
    console.log(`  ${mark} ${r.asin}  ${r.detail}${r.change !== 'none' ? `  [${WRITE ? '' : 'would be '}${r.change}]` : ''}`)
    if (r.slug) console.log(`      /product/${r.slug}`)
  }

  if (!WRITE && (s.priced > 0 || s.cleared > 0)) {
    console.log('\n  Dry run — nothing written. Re-run with: npm run amazon:prices')
  }

  if (s.status === 'blocked') return 2
  if (s.status === 'error' || s.status === 'not-configured') return 1
  return 0
}

main()
  .then(async code => {
    await prisma.$disconnect()
    process.exit(code)
  })
  .catch(async err => {
    console.error(`\nFATAL: ${err instanceof Error ? err.message : String(err)}`)
    await prisma.$disconnect()
    process.exit(1)
  })
