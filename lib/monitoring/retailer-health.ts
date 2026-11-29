/**
 * retailer-health.ts — the single evaluation of "is each price source still
 * working", shared by the CLI report and the monitoring endpoint.
 *
 * Both callers MUST use this module. A monitor that computes health slightly
 * differently from the dashboard is worse than no monitor, because the two
 * disagree exactly when something is wrong.
 *
 * Nothing here writes. Callers decide what to do with the verdict.
 */

import { SKIP_PLATFORMS, DEFAULT_REFRESH_HOURS } from '@/lib/sync/dispatch'
import { SHOPIFY_VERIFY_DOMAINS } from '@/lib/inngest/functions/offer-refresh'
// Imported rather than re-implemented: a second copy of a secret-redaction
// regex is a second place for it to be forgotten.
import { redactFeedSecrets } from '@/lib/adapters/awin-feed'

/** Days before cleanup-stale sweeps an unseen row. Mirrors cleanup-stale. */
export const SWEEP_DAYS = 30
/** A source with no fresh observation for this long is stale. */
export const STALE_HOURS = 48
/** Observed inside this window counts as freshly published. */
export const FRESH_HOURS = 12

/**
 * Grace on top of a retailer's own interval before "late" becomes "overdue".
 * GitHub throttles scheduled workflows hard — an "hourly" workflow in this repo
 * actually lands 2-4x a day — and Inngest ticks drift too. Without grace the
 * monitor would cry wolf on ordinary scheduling jitter, and an alarm that cries
 * wolf is the same as no alarm.
 */
export const OVERDUE_GRACE_HOURS = 6
/** Hourly dispatcher: this many consecutive missed ticks is an incident. */
export const SCHEDULER_MISSED_HOURS = 3
/** A drop larger than this against the last observation is an incident. */
export const COVERAGE_DROP_PCT = 20
/** job_runs.job_name written by the hourly dispatcher. */
export const SCHEDULER_JOB = 'sync_retailer.scheduled'
/** job_runs.job_name this monitor writes. */
export const MONITOR_JOB = 'monitor.retailer_health'

export type RetailerState =
  | 'FRESH' | 'CHECKED' | 'NOTHING_DUE' | 'VERIFIED_DAILY'
  | 'LIVE_LOOKUP' | 'BLOCKED' | 'STALE' | 'FAILED' | 'NO DATA'

export interface RetailerHealth {
  domain: string
  platform: string
  state: RetailerState
  priced: number
  lastCheck: Date | null
  lastObservation: Date | null
  nextDue: Date | null
  expiry: Date | null
  note: string
  /** True only for states that mean something is actually wrong. */
  fault: boolean
  /**
   * error_summary of the most recent sync attempt, when that attempt failed.
   *
   * Without it a FAILED retailer was reported as "has stopped refreshing → fix
   * the schedule", which on 2026-11-28 sent the founder to a scheduler that
   * had just run perfectly: all three Awin feeds had returned HTTP 404 from a
   * credential the hosted environment no longer had. The recorded reason is
   * the one piece of information that distinguishes those two causes, so the
   * alarm carries it.
   */
  lastError: string | null
  /**
   * Why this source is deliberately dark, from `sync_config.hold_reason`.
   *
   * "Disabled" and "the provider will not give us the data" are different
   * facts with different responses, and until now both printed
   * "scheduled_sync_disabled — NO automated cover", which reads as though
   * someone flipped a switch we could flip back. amazon.co.uk is the case
   * that forced the distinction: both authorised routes are refused at the
   * provider, so there is nothing here to re-enable.
   */
  holdReason: string | null
  /**
   * When that hold should next be re-measured, from
   * `sync_config.hold_review_at`.
   *
   * A hold is a decision with an expiry, not a permanent fact. A provider
   * block can lift without telling us, and a source nobody re-measures is
   * indistinguishable from a source nobody noticed breaking.
   */
  holdReviewAt: Date | null
  /** The exact command that re-measures the hold, from `sync_config.hold_review_command`. */
  holdReviewCommand: string | null
}

export interface Incident {
  /** Stable across runs, so "already open" can be told from "new". */
  key: string
  severity: 'critical' | 'warning'
  title: string
  details: string[]
  action: string
}

const hrs = (a: Date, b: Date) => (a.getTime() - b.getTime()) / 3_600_000
const num = (v: unknown) => Number(v ?? 0)
const iso = (d: Date | null | undefined) =>
  d ? d.toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'never'

/** Minimal shape so this works with the singleton and with a script's client. */
interface Queryable {
  $queryRaw<T = unknown>(q: TemplateStringsArray, ...v: unknown[]): Promise<T>
}

export const FAULT_STATES: RetailerState[] = ['STALE', 'FAILED', 'NO DATA']

export async function evaluateRetailerHealth(
  prisma: Queryable,
  now: Date = new Date(),
): Promise<RetailerHealth[]> {
  const next0200 = new Date(now)
  next0200.setUTCHours(2, 0, 0, 0)
  if (next0200 <= now) next0200.setUTCDate(next0200.getUTCDate() + 1)

  const rows = await prisma.$queryRaw<Array<Record<string, unknown>>>`
    SELECT r.domain,
           r.platform::text AS platform,
           r.last_synced_at AS "lastSyncedAt",
           COALESCE((r.sync_config->'scheduled_sync_disabled') = 'true'::jsonb, false) AS disabled,
           CASE WHEN jsonb_typeof(r.sync_config->'refreshIntervalHours') = 'number'
                THEN (r.sync_config->>'refreshIntervalHours')::int END AS "intervalHours",
           r.sync_config->>'hold_reason'          AS "holdReason",
           r.sync_config->>'hold_review_at'       AS "holdReviewAt",
           r.sync_config->>'hold_review_command'  AS "holdReviewCommand",
           COUNT(rl.id)::int    AS priced,
           MIN(rl.last_seen_at) AS "oldestSeen",
           MAX(rl.last_seen_at) AS "newestSeen",
           ph.newest_observation AS "newestObservation",
           la.status             AS "lastAttemptStatus",
           la.error_summary      AS "lastError"
    FROM retailers r
    LEFT JOIN retailer_listings rl
      ON rl.retailer_id = r.id AND rl.deleted_at IS NULL AND rl.price_amount > 0
    LEFT JOIN LATERAL (
      SELECT MAX(h.recorded_at) AS newest_observation
      FROM price_history h
      JOIN retailer_listings l ON l.id = h.retailer_listing_id
      WHERE l.retailer_id = r.id
    ) ph ON true
    LEFT JOIN LATERAL (
      SELECT s.status, s.error_summary FROM sync_logs s WHERE s.retailer_id = r.id
      ORDER BY s.started_at DESC LIMIT 1
    ) la ON true
    WHERE r.is_active = true
    GROUP BY r.id, r.domain, r.platform, r.last_synced_at, r.sync_config,
             ph.newest_observation, la.status, la.error_summary
    ORDER BY COUNT(rl.id) DESC, r.domain
  `

  return rows.map(r => {
    const platform   = String(r.platform)
    const domain     = String(r.domain)
    const disabled   = r.disabled === true
    const skip       = SKIP_PLATFORMS.has(platform)
    const newestSeen = (r.newestSeen as Date | null) ?? null
    const oldestSeen = (r.oldestSeen as Date | null) ?? null
    const lastSynced = (r.lastSyncedAt as Date | null) ?? null
    const interval   = r.intervalHours === null || r.intervalHours === undefined
      ? (DEFAULT_REFRESH_HOURS[platform] ?? 24) : num(r.intervalHours)

    const holdReason        = typeof r.holdReason === 'string' && r.holdReason.trim() ? r.holdReason.trim() : null
    const holdReviewCommand = typeof r.holdReviewCommand === 'string' && r.holdReviewCommand.trim() ? r.holdReviewCommand.trim() : null
    // Stored as an ISO string in JSON, so an unparseable value must not become
    // an Invalid Date that compares false against every check and silently
    // disables the review alarm.
    const parsedReview = typeof r.holdReviewAt === 'string' ? new Date(r.holdReviewAt) : null
    const holdReviewAt = parsedReview && !Number.isNaN(parsedReview.getTime()) ? parsedReview : null

    const verifiedDaily = SHOPIFY_VERIFY_DOMAINS.includes(domain)
    const isStale = !!newestSeen && hrs(now, newestSeen) > STALE_HOURS
    const isFresh = !!newestSeen && hrs(now, newestSeen) < FRESH_HOURS

    const nextDue = verifiedDaily ? next0200
      : lastSynced ? new Date(lastSynced.getTime() + interval * 3_600_000) : null
    const expiry  = oldestSeen ? new Date(oldestSeen.getTime() + SWEEP_DAYS * 864e5) : null

    let state: RetailerState
    if (platform === 'EBAY')                   state = 'LIVE_LOOKUP'
    else if (r.lastAttemptStatus === 'error')  state = 'FAILED'
    else if (verifiedDaily)                    state = isStale ? 'STALE' : isFresh ? 'FRESH' : 'VERIFIED_DAILY'
    else if (disabled || skip)                 state = 'BLOCKED'
    else if (!newestSeen)                      state = 'NO DATA'
    else if (isStale)                          state = 'STALE'
    else if (isFresh)                          state = 'FRESH'
    else if (nextDue && nextDue > now)         state = 'NOTHING_DUE'
    else                                       state = 'CHECKED'

    // A link-only retailer with no feed has nothing to go stale, so NO DATA
    // there is the designed state, not a fault.
    const fault = FAULT_STATES.includes(state) && !(state === 'NO DATA' && (skip || disabled))

    return {
      domain, platform, state, priced: num(r.priced),
      lastCheck: newestSeen,
      lastObservation: (r.newestObservation as Date | null) ?? null,
      nextDue, expiry,
      note: platform === 'EBAY'
          ? 'live Browse API lookup per shopper request — no stored rows by design'
          : verifiedDaily ? 'excluded from the hourly cron — covered by offer_refresh, daily 02:00 UTC'
          : disabled      ? (holdReason ?? 'scheduled_sync_disabled — NO automated cover')
          : skip          ? `${platform} in SKIP_PLATFORMS — affiliate link only, no price feed`
          : '',
      fault,
      // Redacted again at read time, not only at write time. The adapter
      // strips the datafeed key by URL shape before storing, but this value
      // travels on to Slack, so it is cheaper to re-apply the one shared
      // redaction than to assume every writer remembered to.
      lastError: r.lastAttemptStatus === 'error' && typeof r.lastError === 'string'
        ? redactFeedSecrets(r.lastError).replace(/\s+/g, ' ').trim().slice(0, 200)
        : null,
      holdReason, holdReviewAt, holdReviewCommand,
    }
  })
}

export interface IncidentContext {
  /** Most recent hourly-dispatcher tick, or null if it has never recorded one. */
  lastSchedulerTick: Date | null
  /** Total priced listings at the previous monitor run, if there was one. */
  previousPriced: number | null
}

/**
 * Turn health into incidents. Deliberately few, each one actionable: an alert
 * a reader cannot act on trains them to ignore the channel.
 */
export function detectIncidents(
  health: RetailerHealth[],
  ctx: IncidentContext,
  now: Date = new Date(),
): Incident[] {
  const out: Incident[] = []
  const totalPriced = health.reduce((s, h) => s + h.priced, 0)

  // 1. The dispatcher itself. Checked first: if it is dead, individual
  //    retailers will follow it down, and reporting five overdue retailers
  //    instead of one dead scheduler would bury the cause in the symptoms.
  const tickAge = ctx.lastSchedulerTick ? hrs(now, ctx.lastSchedulerTick) : null
  if (tickAge === null || tickAge > SCHEDULER_MISSED_HOURS) {
    out.push({
      key: 'scheduler-missed',
      severity: 'critical',
      title: 'The hourly price scheduler is not running',
      details: [
        ctx.lastSchedulerTick
          ? `last dispatcher tick ${iso(ctx.lastSchedulerTick)} (${tickAge!.toFixed(1)}h ago, allowed ${SCHEDULER_MISSED_HOURS}h)`
          : 'the dispatcher has never recorded a tick',
        'every feed-based retailer depends on it, so no Awin price can refresh',
        `${totalPriced} priced offers are affected as they come due`,
      ],
      action: 'Check sync-retailer-scheduled in Inngest (production → Functions): is it paused, or unregistered?',
    })
  }

  // 2. A single retailer late while the rest are fine — the case a
  //    site-wide smoke test cannot see.
  for (const h of health) {
    if (h.state === 'BLOCKED' || h.state === 'LIVE_LOOKUP') continue
    const lateBy = h.nextDue ? hrs(now, h.nextDue) : null
    const overdue = lateBy !== null && lateBy > OVERDUE_GRACE_HOURS
    if (!h.fault && !overdue) continue
    // "It never ran" and "it ran and the source refused us" need different
    // first moves, so they get different messages. A FAILED retailer already
    // tells us the dispatcher is working; pointing at the schedule would send
    // the reader to the one part that is demonstrably fine.
    const attempted = h.state === 'FAILED'
    out.push({
      key: `retailer-overdue:${h.domain}`,
      severity: h.priced > 0 ? 'critical' : 'warning',
      title: attempted
        ? `${h.domain} is failing its refresh`
        : `${h.domain} has stopped refreshing`,
      details: [
        `state ${h.state}${overdue ? ` · ${lateBy!.toFixed(1)}h past due (grace ${OVERDUE_GRACE_HOURS}h)` : ''}`,
        `last successful source check ${iso(h.lastCheck)}`,
        ...(h.lastError ? [`the last attempt ran and failed: ${h.lastError}`] : []),
        h.priced > 0
          ? `${h.priced} priced offers shoppers can see are going stale; they are swept from ${iso(h.expiry)}`
          : 'no priced offers from this retailer are visible to shoppers',
      ],
      action: h.note.includes('offer_refresh')
        ? 'Check offer-refresh-verified-offers in Inngest — this retailer is covered by the 02:00 job, not the hourly cron.'
        : attempted
        ? `The schedule is running; the source rejected it. Fix the cause above, then run npm run awin:ingest -- ${h.domain} --write once to clear the failure backoff.`
        : `Run npm run awin:ingest -- ${h.domain} --write to restore prices now, then fix the schedule.`,
    })
  }

  // 3. A deliberately dark source whose hold has outlived its review date.
  //
  //    Without this, a source that is off for a good reason is indistinguishable
  //    from a source nobody ever looks at again. amazon.co.uk is exactly that
  //    case: on 2026-11-29 both authorised routes were refused at the provider
  //    — the Creators API with AssociateNotEligible, and the Awin Amazon
  //    Sellers feeds by carrying no book identifier on any of their 22,284
  //    rows — and neither refusal will announce its own reversal. The hold
  //    therefore carries a date, and the date is what gets checked.
  //
  //    Warning rather than critical, and silent until the date passes, so a
  //    known-dark source never competes for attention with a shop that broke
  //    today. That is the whole reason this is a separate incident and not a
  //    `fault`: faults are things to fix now.
  for (const h of health) {
    if (!h.holdReviewAt || h.holdReviewAt > now) continue
    const overdueDays = (now.getTime() - h.holdReviewAt.getTime()) / 864e5
    out.push({
      key: `hold-review-due:${h.domain}`,
      severity: 'warning',
      title: `${h.domain} is still dark and its hold is due for review`,
      details: [
        ...(h.holdReason ? [`recorded reason: ${h.holdReason}`] : []),
        `review was due ${iso(h.holdReviewAt)} (${overdueDays.toFixed(0)} day(s) ago)`,
        h.priced > 0
          ? `${h.priced} priced offers are still visible from this source`
          : 'this source publishes no prices at all while the hold stands',
      ],
      action: h.holdReviewCommand
        ? `Re-measure it: ${h.holdReviewCommand}. If it now succeeds, clear hold_reason / hold_review_at on the retailer; if it still fails, move the date on so the next check is dated too.`
        : `Re-measure whether this source is still blocked, then either clear or re-date sync_config.hold_review_at on ${h.domain}.`,
    })
  }

  // 4. Coverage falling without any single retailer looking broken — the
  //    shape of a silent partial failure.
  if (ctx.previousPriced !== null && ctx.previousPriced > 0) {
    const dropPct = ((ctx.previousPriced - totalPriced) / ctx.previousPriced) * 100
    if (dropPct > COVERAGE_DROP_PCT) {
      out.push({
        key: 'coverage-drop',
        severity: 'critical',
        title: 'Priced coverage fell sharply',
        details: [
          `priced offers ${ctx.previousPriced} → ${totalPriced} (down ${dropPct.toFixed(1)}%, threshold ${COVERAGE_DROP_PCT}%)`,
          'shoppers are seeing fewer prices than they were at the last check',
        ],
        action: 'Check whether cleanup-stale swept rows that should have been refreshed first.',
      })
    }
  }

  return out
}
