/**
 * lib/costguard/collect.ts — the usage snapshot collector.
 *
 * Runs all provider adapters, appends a snapshot, evaluates the state
 * machine, persists the new state, and emits deduplicated events for any
 * new findings. Called by:
 *   - POST /api/costguard/collect (hourly GitHub Actions cron)
 *   - npm run costguard:collect   (manual / founder machine)
 *
 * This cycle's readings are always evaluated, even when the store will not
 * save or return them. The collector used to write the snapshot and then read
 * the month back to evaluate it. When Upstash's free quota ran out on
 * 7 Dec 2026 that round trip threw fresh Neon, Vercel and Cloudflare readings
 * away, and every run reported "not configured" and then "stale" for
 * providers that had answered.
 *
 * Server-side only.
 */

import { COSTGUARD_CONFIG as CFG } from './config'
import { evaluate, monthKeyOf } from './engine'
import {
  appendEvent, appendSnapshot, readState, readVercelWebhookMemo, setState,
  storeFailureMark, storeFailuresSince, storeMode, type StoreFailure,
} from './store'
import { collectCloudflare } from './providers/cloudflare'
import { collectGithub } from './providers/github'
import { collectNeon } from './providers/neon'
import { collectVercel } from './providers/vercel'
import type { CostGuardState, ProviderId, Snapshot } from './types'

/** What this cycle actually learned about one provider. */
export interface ProviderReading {
  provider: ProviderId
  /**
   * fresh        — answered this cycle with usable data
   * failed       — configured, but no usable answer (spend unknown)
   * unconfigured — no credentials, so never measured (spend unknown)
   */
  status: 'fresh' | 'failed' | 'unconfigured'
  /** When this cycle measured it; null unless fresh. */
  measuredAt: string | null
  /** Most recent fresh reading in the history the store could return. */
  lastFreshAt: string | null
  /** Variable month-to-date spend; null when unknown. */
  variableMtdUsd: number | null
  note?: string
}

export interface CollectResult {
  state: CostGuardState
  snapshot: Snapshot
  readings: ProviderReading[]
  storeMode: 'kv' | 'file'
  store: {
    /** Every store read and write in this cycle worked. */
    healthy: boolean
    snapshotSaved: boolean
    failures: StoreFailure[]
  }
  emittedEvents: number
}

function describeStoreProblem(failures: StoreFailure[]): string | undefined {
  if (failures.length === 0) return undefined
  const first = failures[0].error.replace(/^Command failed:\s*/i, '').slice(0, 120)
  return `${failures.length} store operation${failures.length === 1 ? '' : 's'} refused: ${first}`
}

export async function runCollection(now: Date = new Date()): Promise<CollectResult> {
  const mark = storeFailureMark()

  const memo = await readVercelWebhookMemo()
  const [neon, vercel, github, cloudflare] = await Promise.all([
    collectNeon(now),
    collectVercel(memo.ok ? memo.memo : null, now, memo.ok ? undefined : memo.error),
    collectGithub(now),
    collectCloudflare(now),
  ])

  const providers = [neon, vercel, github, cloudflare]
  const snapshot: Snapshot = {
    at: now.toISOString(),
    monthKey: monthKeyOf(now),
    providers,
    totalVariableMtdUsd: Number(
      providers.reduce((s, p) => s + (p.ok ? p.variableMtdUsd : 0), 0).toFixed(2),
    ),
    totalFixedUsd: Number(
      providers.reduce((s, p) => s + p.fixedMonthlyUsd, 0).toFixed(2),
    ),
  }

  // `snapshots` always ends with this cycle's snapshot, saved or not.
  const { snapshots, stored: snapshotSaved } = await appendSnapshot(snapshot)

  // Vercel spend reaches Cost Guard only as a Spend Management webhook that
  // this same store must record, and the webhook answers 503 when it cannot.
  // So while the store will not save this cycle's snapshot, a missing (or
  // older) report proves nothing: one sent today would have been refused too.
  // Unknown, never $0. On 14 Dec 2026 hosted runs read Vercel "fresh, $0"
  // while Upstash answered reads and refused every write.
  if (!snapshotSaved && vercel.ok) {
    const m = memo.ok ? memo.memo : null
    const onFile = m && m.at.slice(0, 7) === now.toISOString().slice(0, 7)
      ? ` Last report on file: $${m.reportedSpendUsd.toFixed(2)} (${m.pctUsed}% of limit) at ${m.at}.`
      : ''
    vercel.ok = false
    vercel.note = 'Spend Management reports reach Cost Guard only through its store, which is refusing writes ' +
      `(the webhook answers 503), so a missing report proves nothing.${onFile} Vercel spend unknown this cycle.`
    snapshot.totalVariableMtdUsd = Number(
      providers.reduce((s, p) => s + (p.ok ? p.variableMtdUsd : 0), 0).toFixed(2),
    )
  }

  const previous = await readState()
  const { state, newFindings } = evaluate(
    snapshots,
    previous.ok ? previous.state : null,
    now,
    { storeProblem: describeStoreProblem(storeFailuresSince(mark)) },
  )
  // Never write state we could not read first: an unread LOCKDOWN latch would
  // be overwritten by a state that never saw it.
  if (previous.ok) {
    await setState(state)
  } else {
    state.reasons.push(
      'Previous Cost Guard state unreadable — this result was not saved, and any LOCKDOWN already recorded still stands.',
    )
  }

  let emitted = 0
  for (const finding of newFindings) {
    const ok = await appendEvent(
      {
        at: now.toISOString(),
        kind: finding.startsWith('State changed') ? 'state-change' : 'anomaly',
        provider: 'global',
        dedupeKey: `finding:${finding.replace(/[\d.$]+/g, '#')}`, // numbers vary — dedupe on shape
        message: finding,
        detail: {
          variableMtdUsd: state.totals.variableMtdUsd,
          projectedMonthUsd: state.totals.projectedMonthUsd,
          burnUsdPerDay: state.totals.burnUsdPerDay,
          state: state.state,
        },
      },
      CFG.alertDedupeWindowMs,
    )
    if (ok) emitted += 1
  }

  // Collection problems are themselves events (visible, deduped).
  for (const p of providers) {
    if (p.configured && !p.ok) {
      await appendEvent(
        {
          at: now.toISOString(),
          kind: 'collection-error',
          provider: p.provider,
          dedupeKey: `collect-error:${p.provider}`,
          message: `${p.provider} collection failed: ${p.note ?? 'unknown error'}`,
        },
        CFG.alertDedupeWindowMs,
      )
    }
  }

  const readings: ProviderReading[] = providers.map(p => {
    const status: ProviderReading['status'] =
      !p.configured ? 'unconfigured' : p.ok ? 'fresh' : 'failed'
    let lastFreshAt: string | null = null
    for (let i = snapshots.length - 1; i >= 0 && !lastFreshAt; i--) {
      const h = snapshots[i].providers.find(x => x.provider === p.provider)
      if (h?.configured && h.ok) lastFreshAt = h.collectedAt
    }
    return {
      provider: p.provider,
      status,
      measuredAt: status === 'fresh' ? p.collectedAt : null,
      lastFreshAt,
      variableMtdUsd: status === 'fresh' ? p.variableMtdUsd : null,
      ...(p.note ? { note: p.note } : {}),
    }
  })

  const failures = storeFailuresSince(mark)
  return {
    state,
    snapshot,
    readings,
    storeMode: storeMode(),
    store: { healthy: failures.length === 0, snapshotSaved, failures },
    emittedEvents: emitted,
  }
}
