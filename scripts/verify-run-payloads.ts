/**
 * verify-run-payloads.ts — READ-ONLY. What did each recorded job run actually
 * do, per retailer?
 *
 * diagnose-scheduler-tick.ts answers "did the cron tick?". This answers the
 * next question: for the runs that DID happen, which retailers did they touch
 * and what changed. It prints the full job_runs.metadata payload (the
 * diagnostic truncates it) alongside the retailer rows whose last_seen_at
 * falls inside each run's window, so a claim like "the 02:00 refresh covered
 * both Shopify retailers" is read from listing rows rather than inferred from
 * a count that happens to match.
 *
 * Writes nothing.
 *
 *   npx dotenv -e <main>/.env.local -- npx tsx scripts/verify-run-payloads.ts [sinceISO]
 */
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
const ts = (d: Date | null | undefined) =>
  d ? d.toISOString().replace('T', ' ').slice(0, 19) : '—'

async function main() {
  const since = process.argv[2]
    ? new Date(process.argv[2])
    : new Date(Date.now() - 36 * 3_600_000)

  console.log(`## Recorded runs since ${ts(since)} (UTC)\n`)

  const runs = await prisma.jobRun.findMany({
    where: { startedAt: { gte: since } },
    orderBy: { startedAt: 'desc' },
  })

  if (!runs.length) console.log('  (no job_runs rows in this window)\n')

  for (const r of runs) {
    const secs = r.finishedAt
      ? ((r.finishedAt.getTime() - r.startedAt.getTime()) / 1000).toFixed(1) + 's'
      : 'unfinished'
    console.log(`  ${ts(r.startedAt)}  ${r.jobName}`)
    console.log(`      status ${r.status} · ${r.itemsProcessed} items · ${secs}`)
    console.log(`      inngest run id: ${r.inngestRunId ?? '(none — not an Inngest function)'}`)
    if (r.errorSummary) console.log(`      ERROR: ${r.errorSummary}`)
    console.log(`      payload: ${JSON.stringify(r.metadata)}`)
    console.log()
  }

  // ── Which retailers each run window actually touched ──────────────────────
  // A run's claim is only as good as the rows it moved. Bucket every priced
  // listing by the hour its last_seen_at landed in, per retailer, so an
  // unattended refresh is visible as rows moving and not just as a log line.
  console.log('## Priced listings by retailer and last_seen_at hour (same window)\n')
  const buckets = await prisma.$queryRaw<
    { domain: string; hour: Date; rows: bigint }[]
  >`
    SELECT r.domain,
           date_trunc('hour', rl.last_seen_at) AS hour,
           COUNT(*) AS rows
    FROM retailer_listings rl
    JOIN retailers r ON r.id = rl.retailer_id
    WHERE rl.last_seen_at >= ${since}
      AND rl.deleted_at IS NULL
      AND rl.price_amount > 0
    GROUP BY 1, 2
    ORDER BY 2 DESC, 1
  `
  if (!buckets.length) console.log('  (no priced listing was re-seen in this window)\n')
  for (const b of buckets) {
    console.log(`  ${ts(b.hour)}  ${String(b.domain).padEnd(20)} ${String(Number(b.rows)).padStart(5)} rows re-seen`)
  }

  // ── Rows the refresh took out of stock ────────────────────────────────────
  console.log('\n## Listings marked out of stock in this window\n')
  // retailer_listings has no updated_at, so last_seen_at is the only timestamp
  // that places a stock-status change in a run window.
  const sold = await prisma.$queryRaw<
    { domain: string; title: string | null; seen: Date }[]
  >`
    SELECT r.domain, cp.title, rl.last_seen_at AS seen
    FROM retailer_listings rl
    JOIN retailers r ON r.id = rl.retailer_id
    LEFT JOIN canonical_products cp ON cp.id = rl.canonical_product_id
    WHERE rl.last_seen_at >= ${since}
      AND rl.deleted_at IS NULL
      AND rl.stock_status = 'OUT_OF_STOCK'
    ORDER BY rl.last_seen_at DESC
    LIMIT 25
  `
  if (!sold.length) console.log('  (none)')
  for (const s of sold) {
    console.log(`  ${ts(s.seen)}  ${String(s.domain).padEnd(18)} ${(s.title ?? '(unmatched)').slice(0, 56)}`)
  }

  await prisma.$disconnect()
}

main().catch(async (e) => {
  console.error(e)
  await prisma.$disconnect()
  process.exit(1)
})
