/**
 * amazon-record-hold.ts — record WHY amazon.co.uk publishes no prices, with a
 * date on which that answer expires.
 *
 * DEFAULT MODE IS READ-ONLY. Writes only with --write.
 *
 * Before this, the retailer row carried `scheduled_sync_disabled: true` and
 * nothing else, so every surface reported "scheduled_sync_disabled — NO
 * automated cover". That reads like a switch somebody could flip back. It is
 * not: on 2026-11-29 both authorised routes were refused at the provider, and
 * no change on our side lifts either one.
 *
 *   Amazon Associates UK Creators API — OAuth succeeds (HTTP 200), getItems
 *   returns AssociateNotEligible. Same answer on 2026-09-22, 2026-10-01 and
 *   2026-11-29. Credentials, marketplace and tag are all correct; the gate is
 *   Amazon's eligibility flag.
 *
 *   Awin "Amazon Sellers Programme (UK)", advertiser 118045 — membership has
 *   been active since 20 May 2026, and both entitled feeds download fine and
 *   carry real GBP prices. They carry no books. Streamed in full on
 *   2026-11-29: 22,284 rows, every one priced and in stock, and ZERO with an
 *   isbn, ean, upc or product_GTIN. The only identifier is the ASIN. It is a
 *   marketplace-seller programme (347 distinct sellers, consumer goods), not
 *   Amazon UK's retail catalogue.
 *
 * This writes ONLY `retailers.sync_config` for amazon.co.uk, merging three
 * keys into whatever is already there. It touches no listing, no price and no
 * canonical product, and it does not change `scheduled_sync_disabled` — Amazon
 * stays affiliate-only either way.
 *
 * The review date is the point of the exercise. A provider block does not
 * announce its own reversal, so a hold with no date becomes folklore. Once the
 * date passes, the retailer monitor raises a warning carrying the re-measure
 * command (see hold-review-due in lib/monitoring/retailer-health.ts).
 *
 *   npx dotenv -e <main>/.env.local -- npx tsx scripts/amazon-record-hold.ts
 *   npx dotenv -e <main>/.env.local -- npx tsx scripts/amazon-record-hold.ts --write
 *   …--write --review-days 30     (re-date an existing hold)
 */
import { PrismaClient, Prisma } from '@prisma/client'

const prisma = new PrismaClient()

const argv  = process.argv.slice(2)
const WRITE = argv.includes('--write')
const REVIEW_DAYS = argv.includes('--review-days')
  ? Number(argv[argv.indexOf('--review-days') + 1])
  : 90

const DOMAIN = 'amazon.co.uk'

/**
 * One sentence a reader can act on, carrying both refusals and the date each
 * was measured. It is shown verbatim by the health report and the monitor, so
 * it states the blocker rather than describing the situation.
 */
const HOLD_REASON =
  'provider-blocked, not switched off, and not a fault to fix. The Creators API ' +
  'requires at least 10 qualifying sales in the ROLLING past 30 days (Amazon own ' +
  'Creators API FAQ); store catchcomics-21 had 0 clicks and 0 sales in that window ' +
  'on 2026-11-29, against 67 clicks / 29 ordered / 13 dispatched year-to-date, so ' +
  'AssociateNotEligible is the correct answer and support cannot lift it. The Awin ' +
  'Amazon Sellers feeds (advertiser 118045) carry 0 book identifiers in 22,284 rows. ' +
  'Affiliate links only.'

const HOLD_REVIEW_COMMAND =
  'The gate is sales volume, not configuration, so read it where it lives: ' +
  'Associates Central > Reports > last 30 days. 10+ qualifying sales unlocks the ' +
  'API, and only then is npm run amazon:creators:test  (exit 2 = still blocked) ' +
  'worth running. Separately npm run amazon:awin:coverage  (0 catalogue matches = ' +
  'the Awin feed still carries no books).'

async function main() {
  const r = await prisma.retailer.findUniqueOrThrow({ where: { domain: DOMAIN } })
  const before = (r.syncConfig ?? {}) as Record<string, unknown>

  const reviewAt = new Date(Date.now() + REVIEW_DAYS * 864e5)
  const after: Record<string, unknown> = {
    ...before,
    hold_reason: HOLD_REASON,
    hold_review_at: reviewAt.toISOString(),
    hold_review_command: HOLD_REVIEW_COMMAND,
  }

  console.log(`retailer   ${r.name} (${r.domain})`)
  console.log(`platform   ${r.platform} · active ${r.isActive} · affiliate ${r.affiliateNetwork ?? 'none'}/${r.affiliateId ?? 'none'}`)
  console.log(`mode       ${WRITE ? 'WRITE' : 'DRY-RUN — prints the plan, writes nothing'}`)

  // Prices are the thing this must not touch. Print the count before and
  // after so a reader can see it did not.
  const [c] = await prisma.$queryRaw<{ live: bigint; priced: bigint }[]>`
    SELECT COUNT(*) FILTER (WHERE deleted_at IS NULL)::bigint AS live,
           COUNT(*) FILTER (WHERE deleted_at IS NULL AND price_amount > 0)::bigint AS priced
    FROM retailer_listings WHERE retailer_id = ${r.id}::uuid`
  console.log(`listings   ${Number(c.live)} live · ${Number(c.priced)} priced  (this script changes neither)`)

  console.log(`\nsync_config BEFORE\n${JSON.stringify(before, null, 2)}`)
  console.log(`\nsync_config AFTER\n${JSON.stringify(after, null, 2)}`)
  console.log(`\nreview due ${reviewAt.toISOString()} (${REVIEW_DAYS} days)`)

  if (!WRITE) { console.log('\nDry run — nothing written.'); await prisma.$disconnect(); return }

  await prisma.retailer.update({
    where: { id: r.id },
    data : { syncConfig: after as Prisma.InputJsonValue },
  })

  const check = await prisma.retailer.findUniqueOrThrow({
    where : { domain: DOMAIN },
    select: { syncConfig: true },
  })
  const [c2] = await prisma.$queryRaw<{ live: bigint; priced: bigint }[]>`
    SELECT COUNT(*) FILTER (WHERE deleted_at IS NULL)::bigint AS live,
           COUNT(*) FILTER (WHERE deleted_at IS NULL AND price_amount > 0)::bigint AS priced
    FROM retailer_listings WHERE retailer_id = ${r.id}::uuid`

  console.log(`\nWRITTEN — sync_config now\n${JSON.stringify(check.syncConfig, null, 2)}`)
  console.log(`listings   ${Number(c2.live)} live · ${Number(c2.priced)} priced  (unchanged: ${Number(c.live) === Number(c2.live) && Number(c.priced) === Number(c2.priced)})`)

  await prisma.$disconnect()
}

main().catch(async e => { await prisma.$disconnect(); console.error(e); process.exit(1) })
