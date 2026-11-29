/**
 * cleanup.stale_listings — daily stale listing cleanup.
 *
 * Runs at 03:00 UTC daily. Two passes:
 *
 *   Pass 1 — OUT_OF_STOCK: mark listings as OUT_OF_STOCK if:
 *     - stock_status is IN_STOCK, LOW_STOCK, or PREORDER
 *     - last_seen_at is more than 30 days ago  (raised from 7 — AWIN/direct feeds
 *       are synced manually and were being wiped too aggressively)
 *     - not already soft-deleted
 *
 *   Pass 2 — Soft-delete: set deleted_at on listings where:
 *     - last_seen_at is more than 30 days ago
 *     - deleted_at is still null
 *
 * Soft-deletion preserves the row for price history integrity. The
 * product page and search queries filter WHERE deleted_at IS NULL.
 *
 * Results are logged to job_runs.
 */

import { inngest }  from '@/lib/inngest/client'
import { prisma }   from '@/lib/prisma'
import { inngestCostGate } from '@/lib/costguard/inngest'

const STALE_OOS_DAYS   = 30
const SOFT_DELETE_DAYS = 30

function daysAgo(n: number): Date {
  return new Date(Date.now() - n * 24 * 60 * 60 * 1000)
}

export const cleanupStale = inngest.createFunction(
  {
    id:       'cleanup-stale-listings',
    name:     'Cleanup Stale Listings',
    retries:  1,
    triggers: [{ cron: '0 3 * * *' }],   // 03:00 UTC daily
  },
  async ({ step, runId }) => {
    // Cost Guard: soft-delete sweep — deferrable (data hygiene), blocked only
    // in LOCKDOWN.
    const costGate = await step.run('costguard-gate', () =>
      inngestCostGate({
        operation:    'inngest:cleanup-stale',
        jobClass:     'deferrable',
        estRows:      50_000,
        estRequests:  10,
        maxRuntimeMs: 10 * 60_000,
        write:        true,
      }))
    if (!costGate.allowed) {
      console.warn(`[costguard] cleanup-stale skipped: ${costGate.reason}`)
      return { skipped: 'costguard', reason: costGate.reason }
    }

    // ── Step 1: create job run ───────────────────────────────────────────────
    const jobRun = await step.run('create-job-run', () =>
      prisma.jobRun.create({
        data: { jobName: 'cleanup.stale_listings', status: 'running', inngestRunId: runId },
        select: { id: true },
      }),
    )

    // ── Step 2: mark stale listings OUT_OF_STOCK ─────────────────────────────
    const { count: markedOos } = await step.run('mark-out-of-stock', () =>
      prisma.retailerListing.updateMany({
        where: {
          deletedAt:   null,
          lastSeenAt:  { lt: daysAgo(STALE_OOS_DAYS) },
          stockStatus: { in: ['IN_STOCK', 'LOW_STOCK', 'PREORDER'] },
        },
        data: { stockStatus: 'OUT_OF_STOCK' },
      }),
    )

    console.log(`[cleanup-stale] marked ${markedOos} listings OUT_OF_STOCK (>${STALE_OOS_DAYS} days stale)`)

    // ── Step 3: soft-delete very old listings ────────────────────────────────
    // One narrow exception: a VERIFIED Amazon link-only row. Those rows carry
    // no price and no stock — they are a derived /dp/<asin> destination whose
    // ISBN-to-ASIN pair a human confirmed on Amazon's own page. There is no
    // observation in them to go stale, so the 30-day rule would delete a
    // correct link for having nothing to re-observe, exactly the way the
    // retention sweep once removed pricing.
    //
    // Deliberately NOT a blanket exemption for zero-price rows: it is pinned
    // to this retailer AND to the linkOnlyVerified flag that
    // scripts/amazon-link-verified.ts sets. Every other retailer's zero-price
    // rows still age out. Withdrawal still works — that script's --retire
    // clears the flag and soft-deletes in one step, so a wrong or dead
    // destination can always be taken down.
    const { count: softDeleted } = await step.run('soft-delete-old', () =>
      prisma.retailerListing.updateMany({
        where: {
          deletedAt:  null,
          lastSeenAt: { lt: daysAgo(SOFT_DELETE_DAYS) },
          NOT: {
            AND: [
              { priceAmount: { lte: 0 } },
              { retailer: { domain: 'amazon.co.uk' } },
              { rawData: { path: ['linkOnlyVerified'], equals: true } },
            ],
          },
        },
        data: { deletedAt: new Date() },
      }),
    )

    console.log(`[cleanup-stale] soft-deleted ${softDeleted} listings (>30 days not seen)`)

    // ── Step 4: update job run ───────────────────────────────────────────────
    await step.run('update-job-run', () =>
      prisma.jobRun.update({
        where: { id: jobRun.id },
        data: {
          status:        'success',
          finishedAt:    new Date(),
          itemsProcessed: markedOos + softDeleted,
          metadata: {
            markedOutOfStock: markedOos,
            softDeleted,
          },
        },
      }),
    )

    return { markedOos, softDeleted }
  },
)
