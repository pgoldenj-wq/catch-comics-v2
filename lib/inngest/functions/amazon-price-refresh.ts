/**
 * amazon/price-refresh — genuine Amazon UK prices from the Creators API.
 *
 * Every 6 hours (at :17, clear of the hourly sync). Refreshes the Amazon price
 * snapshot on each hand-verified Amazon link row — see
 * lib/amazonCreatorsRefresh.ts for exactly what it may touch.
 *
 * Self-activating, and self-retiring:
 *   • While Amazon refuses access (AssociateNotEligible: fewer than 10 qualified
 *     sales in the trailing 30 days) each run costs one token request and ONE
 *     getItems call, writes nothing, and records `blocked` with Amazon's
 *     request id in job_runs.
 *   • The first run after Amazon grants access stores prices; product pages
 *     show them with Amazon's required "as of" stamp and disclaimers.
 *   • If access lapses again, the next run clears every stored Amazon price.
 *     Independently, nothing older than 23h renders and nothing older than 24h
 *     survives in a viewer's browser, so a stopped job cannot leave a stale
 *     price on the site.
 *
 * Cost: ≤ 4 runs/day × (1 token + ≤ 5 getItems) against a free API, ≤ 50 row
 * updates per run, no retries (the next run is six hours away anyway).
 */

import { revalidatePath }        from 'next/cache'
import { inngest }               from '@/lib/inngest/client'
import { prisma }                from '@/lib/prisma'
import { inngestCostGate }       from '@/lib/costguard/inngest'
import { isAmazonCreatorsConfigured } from '@/lib/amazonCreatorsEnv'
import { refreshAmazonOffers, MAX_REFRESH_ROWS } from '@/lib/amazonCreatorsRefresh'

export const amazonPriceRefresh = inngest.createFunction(
  {
    id      : 'amazon-price-refresh',
    name    : 'Amazon UK Price Refresh (Creators API)',
    retries : 0,
    triggers: [{ cron: '17 */6 * * *' }],
  },
  async ({ step, runId }) => {
    // No credentials in this environment → nothing to do, no calls, no rows.
    if (!isAmazonCreatorsConfigured()) {
      return { skipped: 'not-configured' }
    }

    const costGate = await step.run('costguard-gate', () =>
      inngestCostGate({
        operation:    'inngest:amazon-price-refresh',
        jobClass:     'nonessential',
        estRows:      MAX_REFRESH_ROWS,
        estRequests:  1 + Math.ceil(MAX_REFRESH_ROWS / 10),
        maxRuntimeMs: 2 * 60_000,
        write:        true,
      }))
    if (!costGate.allowed) {
      console.warn(`[costguard] amazon-price-refresh skipped: ${costGate.reason}`)
      return { skipped: 'costguard', reason: costGate.reason }
    }

    const jobRun = await step.run('create-job-run', () =>
      prisma.jobRun.create({
        data  : { jobName: 'amazon.price_refresh', status: 'running', inngestRunId: runId },
        select: { id: true },
      }),
    )

    const summary = await step.run('refresh-offers', () => refreshAmazonOffers({ write: true }))

    // Product pages are ISR (revalidate = 3600). Mark the ones whose Amazon
    // price changed so the next visit renders the new price and timestamp.
    const revalidated = await step.run('revalidate-pages', () => {
      let n = 0
      for (const slug of summary.changedSlugs) {
        try {
          revalidatePath(`/product/${slug}`)
          n++
        } catch (err) {
          console.warn(`[amazon-price-refresh] revalidatePath failed for ${slug}: ${(err as Error).message}`)
        }
      }
      return n
    })

    await step.run('update-job-run', () =>
      prisma.jobRun.update({
        where: { id: jobRun.id },
        data : {
          status        : summary.status === 'error' ? 'error' : 'success',
          finishedAt    : new Date(),
          itemsProcessed: summary.targets,
          errorSummary  : summary.status === 'error' ? summary.reason : null,
          metadata      : {
            outcome    : summary.status,
            reason     : summary.reason,
            requestId  : summary.requestId,
            apiCalls   : summary.apiCalls,
            priced     : summary.priced,
            cleared    : summary.cleared,
            revalidated,
            rows       : summary.rows,
          },
        },
      }),
    )

    return {
      status   : summary.status,
      reason   : summary.reason,
      requestId: summary.requestId,
      targets  : summary.targets,
      apiCalls : summary.apiCalls,
      priced   : summary.priced,
      cleared  : summary.cleared,
      revalidated,
    }
  },
)
