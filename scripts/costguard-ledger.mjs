#!/usr/bin/env node
/**
 * Cost Guard ledger — the last successful reading of every provider, kept in
 * the GitHub Actions cache so it survives the thing it is meant to watch.
 *
 * Why: until Dec 2026 "last fresh" came only from the Cost Guard store in
 * Redis. When the public site exhausted that shared Redis quota (7 Dec), every
 * run lost its history at once and could no longer say when a provider was
 * last measured or what it cost. GitHub billing had been unknown since 4 Nov
 * (expired token) and no run ever emailed about it, because a partially
 * blind AMBER run passes.
 *
 * Each run of .github/workflows/cost-guard.yml calls this after collecting:
 *   - records, per provider, the last successful reading and its timestamp;
 *   - keeps unknown spend visible on every run (table + annotation), and fails
 *     the run — GitHub's alert email — once a provider has been unknown for
 *     more than 24 h, then weekly while it stays unknown. (Daily emails about a
 *     gap only the founder can close — an expired token, a Redis quota that
 *     resets next month — teach them to ignore Cost Guard's emails.)
 *   - notices when GitHub's scheduler skipped runs (gap warning; a gap over
 *     24 h fails the run once).
 *
 * Usage:
 *   node scripts/costguard-ledger.mjs --ledger .costguard/ledger.json \
 *     --response /tmp/cg-response.json --http /tmp/cg-http.txt \
 *     --seed .github/costguard-ledger-seed.json [--run 1023] [--now ISO] [--test-alert]
 *
 * Zero dependencies (the spend-check job does not install packages).
 */
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'

export const PROVIDERS = ['neon', 'vercel', 'github', 'cloudflare']
const H = 3_600_000
/** A provider unknown for longer than this emails the founder… */
export const UNKNOWN_ALERT_AFTER_MS = 24 * H
/** …then reminds weekly while it stays unknown (never once per run). */
export const REMIND_UNKNOWN_EVERY_MS = 7 * 24 * H
/** A schedule-gap email is not repeated within a day. */
export const GAP_REALERT_MS = 24 * H
/** GitHub delays scheduled runs; worth a note on the run. */
export const GAP_WARN_MS = 3 * H
/** No run for a day: spend went unwatched — email once. */
export const GAP_ALERT_MS = 24 * H

export function fmtAge(ms) {
  if (ms < H) return `${Math.max(1, Math.round(ms / 60_000))} min`
  if (ms < 48 * H) return `${Math.round(ms / H)} h`
  return `${Math.round(ms / (24 * H))} days`
}

const usd = v => (typeof v === 'number' && Number.isFinite(v) ? `$${v.toFixed(2)}` : 'not recorded')

/**
 * Pure update: previous ledger + this run's collect result → next ledger,
 * annotations and whether to fail the run (which is what sends the email).
 */
export function updateLedger(prev, { response, httpCode, now, seed = {}, run = 'local', testAlert = false }) {
  const nowMs = now.getTime()
  const nowIso = now.toISOString()
  const ledger = prev && prev.version === 1
    ? JSON.parse(JSON.stringify(prev))
    : { version: 1, providers: {} }
  const notes = []
  let alert = false

  // ── Did the schedule fire? ─────────────────────────────────────────────────
  if (ledger.lastRunAt) {
    const gap = nowMs - Date.parse(ledger.lastRunAt)
    const gapAlertedRecently = ledger.lastGapAlertAt && nowMs - Date.parse(ledger.lastGapAlertAt) < GAP_REALERT_MS
    if (gap > GAP_ALERT_MS && !gapAlertedRecently) {
      alert = true
      ledger.lastGapAlertAt = nowIso
      notes.push({ level: 'error', text: `Cost Guard did not run for ${fmtAge(gap)} (previous run ${ledger.lastRunAt}) — GitHub's scheduler skipped it, so spend went unwatched in that window.` })
    } else if (gap > GAP_WARN_MS) {
      notes.push({ level: 'warning', text: `Previous Cost Guard run was ${fmtAge(gap)} ago (${ledger.lastRunAt}) — GitHub delayed or skipped the hourly schedule.` })
    }
  }
  ledger.lastRunAt = nowIso

  const collected = String(httpCode).trim() === '200' && response && typeof response.state === 'string'
  if (collected) ledger.lastCollectionAt = nowIso
  const readings = new Map(
    (collected && Array.isArray(response.readings) ? response.readings : []).map(r => [r.provider, r]),
  )

  // ── Per provider: last good reading, unknown spend ─────────────────────────
  const rows = []
  const unknown = []
  for (const id of PROVIDERS) {
    const e = (ledger.providers[id] ??= {})
    if (!e.lastFreshAt && seed[id]?.lastFreshAt) {
      e.lastFreshAt = seed[id].lastFreshAt
      e.lastFreshMtdUsd = seed[id].lastFreshMtdUsd ?? null
      e.lastFreshSource = seed[id].source ?? 'seed'
    }
    const r = readings.get(id)
    const status = r?.status ?? (collected ? 'missing' : 'not collected')

    if (status === 'fresh') {
      e.lastFreshAt = r.measuredAt ?? nowIso
      e.lastFreshMtdUsd = typeof r.variableMtdUsd === 'number' ? r.variableMtdUsd : null
      e.lastFreshSource = `run ${run}`
      e.unknownSince = null
      e.lastAlertAt = null
    } else {
      // The server's own history (when its store works) may know a fresher
      // reading than this ledger — e.g. one taken by a manual collection.
      if (r?.lastFreshAt && (!e.lastFreshAt || Date.parse(r.lastFreshAt) > Date.parse(e.lastFreshAt))) {
        e.lastFreshAt = r.lastFreshAt
        e.lastFreshMtdUsd = null
        e.lastFreshSource = 'Cost Guard store history'
      }
      e.unknownSince ??= e.lastFreshAt ?? nowIso
      const age = nowMs - Date.parse(e.lastFreshAt ?? e.unknownSince)
      const alertedRecently = e.lastAlertAt && nowMs - Date.parse(e.lastAlertAt) < REMIND_UNKNOWN_EVERY_MS
      const last = e.lastFreshAt
        ? `last successful reading ${e.lastFreshAt} (${fmtAge(age)} ago, variable MTD ${usd(e.lastFreshMtdUsd)})`
        : `no successful reading on record (unknown for ${fmtAge(age)})`
      const why = r?.note ? ` — ${String(r.note).slice(0, 160)}` : ''
      if (age > UNKNOWN_ALERT_AFTER_MS && !alertedRecently) {
        alert = true
        e.lastAlertAt = nowIso
        notes.push({ level: 'error', text: `${id} spend UNKNOWN (${status})${why}; ${last}. Reminder emails follow weekly until it recovers; every run shows it.` })
      } else {
        notes.push({ level: 'warning', text: `${id} spend unknown this run (${status})${why}; ${last}.` })
      }
      unknown.push(`${id} (${fmtAge(age)})`)
    }
    e.lastStatus = status
    e.lastNote = r?.note ?? null
    rows.push({ id, status, e, ageMs: e.lastFreshAt ? nowMs - Date.parse(e.lastFreshAt) : null })
  }

  if (testAlert) {
    alert = true
    notes.push({ level: 'error', text: 'TEST ALERT — this run failed on purpose to prove that Cost Guard alert emails reach you. Nothing is wrong; no action needed.' })
  }

  ledger.updatedAt = nowIso
  const table = [
    '',
    '#### Last successful reading per provider',
    '',
    '| Provider | This run | Last successful reading | Age | Variable MTD then | Source |',
    '|---|---|---|---|---|---|',
    ...rows.map(({ id, status, e, ageMs }) =>
      `| ${id} | ${status === 'fresh' ? 'fresh' : `**${status}**`} | ${e.lastFreshAt ?? 'none on record'} | ${ageMs == null ? '—' : fmtAge(ageMs)} | ${usd(e.lastFreshMtdUsd)} | ${e.lastFreshSource ?? '—'} |`),
    '',
    `Unknown spend: ${unknown.length ? unknown.join(', ') : 'none'} · last collection ${ledger.lastCollectionAt ?? 'never'} · ledger kept in the Actions cache (survives a Redis outage)`,
    '',
  ].join('\n')

  return { ledger, notes, alert, table, unknown }
}

function readJson(path) {
  try { return JSON.parse(fs.readFileSync(path, 'utf8')) } catch { return null }
}

function main(argv) {
  const arg = (name, dflt = null) => {
    const i = argv.indexOf(`--${name}`)
    return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt
  }
  const ledgerPath = arg('ledger', '.costguard/ledger.json')
  const httpPath = arg('http')
  const result = updateLedger(readJson(ledgerPath), {
    response: readJson(arg('response', '/tmp/cg-response.json')),
    httpCode: httpPath && fs.existsSync(httpPath) ? fs.readFileSync(httpPath, 'utf8') : '',
    now: new Date(arg('now') ?? Date.now()),
    seed: readJson(arg('seed', '.github/costguard-ledger-seed.json')) ?? {},
    run: arg('run', 'local'),
    testAlert: argv.includes('--test-alert'),
  })
  fs.mkdirSync(ledgerPath.replace(/[\\/][^\\/]*$/, '') || '.', { recursive: true })
  fs.writeFileSync(ledgerPath, JSON.stringify(result.ledger, null, 2))
  for (const n of result.notes) console.log(`::${n.level}::${n.text.replace(/\r?\n/g, ' ')}`)
  console.log(`Unknown spend: ${result.unknown.length ? result.unknown.join(', ') : 'none'}`)
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, result.table)
  else console.log(result.table)
  if (result.alert) {
    console.log('Alert due — failing this run so GitHub emails the founder.')
    process.exit(1)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2))
