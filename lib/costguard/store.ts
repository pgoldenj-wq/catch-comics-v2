/**
 * lib/costguard/store.ts — persistence for Cost Guard state, snapshots, events.
 *
 * Primary store: Vercel KV (already used by lib/comicvine.ts — KV_REST_API_URL
 * + KV_REST_API_TOKEN). Tiny payloads: one state doc, one snapshot array per
 * month (capped), one capped event list. Costs pennies; no new infrastructure.
 *
 * Fallback: local JSON files under .costguard-state/ (gitignored) so founder-
 * machine scripts and dev still work when KV env is absent. The fallback is
 * per-machine only — cloud jobs and local scripts share state ONLY via KV.
 *
 * SECURITY: server-side only. Never import from a 'use client' component
 * (scripts/test-costguard.ts enforces this).
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CostGuardState, GuardEvent, Snapshot } from './types'

const KEY_STATE     = 'costguard:state'
const KEY_EVENTS    = 'costguard:events'
const keySnapshots  = (monthKey: string) => `costguard:snapshots:${monthKey}`

const MAX_EVENTS            = 300
const MAX_SNAPSHOTS_PER_MO  = 800   // hourly ≈ 744/month

// Resolved lazily at call time — module-load resolution would freeze the cwd
// before test harnesses (or callers) can chdir, pinning state to the wrong dir.
const fallbackDir = () => join(process.cwd(), '.costguard-state')

function kvConfigured(): boolean {
  return Boolean(process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN)
}

/** Lazy import so environments without the package configured never crash. */
async function kvClient() {
  const mod = await import('@vercel/kv')
  return mod.kv
}

// ── Store health ─────────────────────────────────────────────────────────────
// Every failed KV read or write is recorded so a collection can say whether
// its own reads and writes worked. Before this, a refused command (Upstash's
// "max requests limit exceeded" once the monthly quota is spent) looked
// exactly like "nothing stored yet". The log is per instance, so work running
// concurrently in the same instance can show up in another's window; either
// way it is a real failure of the same store.

export interface StoreFailure {
  at: string
  op: 'read' | 'write'
  key: string
  /** Provider error, trimmed. Never includes the stored value. */
  error: string
}

const MAX_FAILURES = 50
let failureSeq = 0
const failures: Array<{ seq: number; failure: StoreFailure }> = []

function recordFailure(op: StoreFailure['op'], key: string, err: unknown): string {
  // @upstash/redis can append ", command was: [...]" — that echoes the value
  // being written, so cut it off.
  const error = ((err as Error)?.message ?? String(err)).split(', command was')[0].slice(0, 160)
  failures.push({ seq: ++failureSeq, failure: { at: new Date().toISOString(), op, key, error } })
  if (failures.length > MAX_FAILURES) failures.shift()
  console.warn(`[costguard-store] KV ${op} failed for ${key}:`, error)
  return error
}

/** Marker for storeFailuresSince(): take one before a unit of work. */
export function storeFailureMark(): number {
  return failureSeq
}

/** Store failures recorded after `mark` (oldest first). */
export function storeFailuresSince(mark: number): StoreFailure[] {
  return failures.filter(f => f.seq > mark).map(f => f.failure)
}

// ── Generic get/set with KV-primary, file-fallback ───────────────────────────

type ReadResult<T> = { ok: true; value: T | null } | { ok: false; error: string }

/** Read that tells "not stored" (ok, null) apart from "could not read" (!ok). */
async function tryReadDoc<T>(key: string): Promise<ReadResult<T>> {
  if (kvConfigured()) {
    try {
      const kv = await kvClient()
      return { ok: true, value: (await kv.get<T>(key)) ?? null }
    } catch (err) {
      return { ok: false, error: recordFailure('read', key, err) }
    }
  }
  try {
    return {
      ok: true,
      value: JSON.parse(readFileSync(join(fallbackDir(), `${key.replace(/:/g, '_')}.json`), 'utf8')) as T,
    }
  } catch {
    return { ok: true, value: null }
  }
}

async function readDoc<T>(key: string): Promise<T | null> {
  const read = await tryReadDoc<T>(key)
  return read.ok ? read.value : null
}

async function writeDoc<T>(key: string, value: T): Promise<boolean> {
  if (kvConfigured()) {
    try {
      const kv = await kvClient()
      await kv.set(key, value)
      return true
    } catch (err) {
      recordFailure('write', key, err)
      return false
    }
  }
  // Windows AV scanners can transiently lock fresh files — retry briefly
  // rather than dropping state on the floor.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      mkdirSync(fallbackDir(), { recursive: true })
      writeFileSync(join(fallbackDir(), `${key.replace(/:/g, '_')}.json`), JSON.stringify(value, null, 2))
      return true
    } catch (err) {
      if (attempt === 3) {
        console.warn(`[costguard-store] file write failed for ${key}:`, (err as Error).message)
        return false
      }
      const until = Date.now() + 50 * attempt
      while (Date.now() < until) { /* brief synchronous backoff */ }
    }
  }
  return false
}

// ── Public API ───────────────────────────────────────────────────────────────

export function storeMode(): 'kv' | 'file' {
  return kvConfigured() ? 'kv' : 'file'
}

export async function getState(): Promise<CostGuardState | null> {
  return readDoc<CostGuardState>(KEY_STATE)
}

/** As getState, but says when the store could not be read. */
export async function readState(): Promise<
  { ok: true; state: CostGuardState | null } | { ok: false; error: string }
> {
  const read = await tryReadDoc<CostGuardState>(KEY_STATE)
  return read.ok ? { ok: true, state: read.value } : read
}

export async function setState(state: CostGuardState): Promise<boolean> {
  return writeDoc(KEY_STATE, state)
}

export async function getSnapshots(monthKey: string): Promise<Snapshot[]> {
  return (await readDoc<Snapshot[]>(keySnapshots(monthKey))) ?? []
}

export interface AppendSnapshotResult {
  /**
   * The month's snapshots ending with `snap` — this cycle's readings are
   * always included, whether or not the store could save them.
   */
  snapshots: Snapshot[]
  /** False when the snapshot could not be saved. */
  stored: boolean
}

export async function appendSnapshot(snap: Snapshot): Promise<AppendSnapshotResult> {
  const prior = await tryReadDoc<Snapshot[]>(keySnapshots(snap.monthKey))
  if (!prior.ok) {
    // Writing now would replace the month's whole history with one snapshot.
    return { snapshots: [snap], stored: false }
  }
  const snapshots = [...(prior.value ?? []), snap].slice(-MAX_SNAPSHOTS_PER_MO)
  const stored = await writeDoc(keySnapshots(snap.monthKey), snapshots)
  return { snapshots, stored }
}

/** Latest Vercel Spend Management webhook report (provider-pushed truth). */
export interface VercelWebhookMemoDoc {
  reportedSpendUsd: number
  limitUsd: number
  pctUsed: number
  at: string
}

export async function getVercelWebhookMemo(): Promise<VercelWebhookMemoDoc | null> {
  return readDoc<VercelWebhookMemoDoc>('costguard:vercel-webhook-memo')
}

/** As getVercelWebhookMemo, but says when the store could not be read. */
export async function readVercelWebhookMemo(): Promise<
  { ok: true; memo: VercelWebhookMemoDoc | null } | { ok: false; error: string }
> {
  const read = await tryReadDoc<VercelWebhookMemoDoc>('costguard:vercel-webhook-memo')
  return read.ok ? { ok: true, memo: read.value } : read
}

export async function setVercelWebhookMemo(memo: VercelWebhookMemoDoc): Promise<boolean> {
  return writeDoc('costguard:vercel-webhook-memo', memo)
}

export async function getEvents(): Promise<GuardEvent[]> {
  return (await readDoc<GuardEvent[]>(KEY_EVENTS)) ?? []
}

// ── Webhook delivery idempotency ─────────────────────────────────────────────
// Vercel (like most providers) may redeliver the same event. Enforcement must
// be applied at most once per delivery, so the webhook route checks this
// bounded ledger BEFORE mutating any state.

const KEY_DELIVERIES = 'costguard:webhook-deliveries'
const MAX_DELIVERY_IDS = 200

export async function wasDeliveryProcessed(deliveryId: string): Promise<boolean> {
  const ids = (await readDoc<string[]>(KEY_DELIVERIES)) ?? []
  return ids.includes(deliveryId)
}

export async function markDeliveryProcessed(deliveryId: string): Promise<void> {
  const read = await tryReadDoc<string[]>(KEY_DELIVERIES)
  // On a failed read, writing would replace the ledger with this one id.
  if (!read.ok) return
  const ids = read.value ?? []
  if (ids.includes(deliveryId)) return
  ids.push(deliveryId)
  await writeDoc(KEY_DELIVERIES, ids.slice(-MAX_DELIVERY_IDS))
}

/**
 * Append an event with dedupe: an event whose dedupeKey matches one recorded
 * inside `dedupeWindowMs` is dropped (returns false). Recovery/state-change
 * events pass a unique key so they are never suppressed.
 *
 * `true` means "a new finding" — callers use it to decide whether to alert.
 * When the store cannot be read the duplicate check cannot run, so the event
 * counts as new (an alert repeated beats an alert lost), but nothing is
 * written: a write after a failed read would replace the whole history.
 */
export async function appendEvent(
  event: GuardEvent,
  dedupeWindowMs: number,
): Promise<boolean> {
  const read = await tryReadDoc<GuardEvent[]>(KEY_EVENTS)
  if (!read.ok) return true
  const events = read.value ?? []
  if (event.dedupeKey) {
    const cutoff = Date.now() - dedupeWindowMs
    const dup = events.some(
      e => e.dedupeKey === event.dedupeKey && Date.parse(e.at) > cutoff,
    )
    if (dup) return false
  }
  events.push(event)
  await writeDoc(KEY_EVENTS, events.slice(-MAX_EVENTS))
  return true
}
