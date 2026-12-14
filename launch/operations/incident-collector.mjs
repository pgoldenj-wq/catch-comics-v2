/**
 * incident-collector.mjs — reads failures from the sources Catch Comics
 * already authorises, and keeps a bounded, signed local history of them.
 *
 * WHAT IT READS (all read-only, all already authorised, £0)
 *   - GitHub Actions runs and jobs, via the founder's own `gh` login: a 7-day
 *     window, conditional requests (ETag → 304, which GitHub does not count
 *     against the rate limit), at most 3 pages, saved cursors.
 *   - Vercel build/deploy state, from the GitHub deployments API that Vercel
 *     already posts to. No Vercel credential is used.
 *   - The Cost Guard scheduled run's "Cost Guard state:" line and warnings,
 *     from the latest run's job log only, once per new run.
 *   - Local check files beside the launcher: Browser Trust, AWIN key,
 *     retailer health, launch smoke.
 *
 * WHEN IT READS
 *   Only when Command Centre V2 asks (the bridge calls maybeSync on a page
 *   poll), never more than once a minute, one sync at a time however many
 *   tabs are open. No timer, no background process, no per-visitor polling.
 *   A closed laptop collects nothing; the next sync catches up from the
 *   saved cursor, with overlap, and the reducer drops what it has seen.
 *
 * WHERE IT KEEPS THINGS
 *   <repo>/.command-centre/incidents/ — gitignored and OUTSIDE launch/, which
 *   the static server on 8317 publishes. state.json is written atomically
 *   (temp file + rename) and signed with a per-install key; a file whose
 *   signature does not verify is refused and rebuilt from the providers,
 *   never rendered. Logs are never stored: only the sanitised lines the
 *   model extracts from them.
 */

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  REPO_SLUG, WINDOW_DAYS, applyOccurrences, emptyState, excerptFromLog, incidentIdFor, latencyStats, linkSharedCauses,
  occurrencesFromAwinKey, occurrencesFromBrowserTrust, occurrencesFromCostGuard, occurrencesFromDeployment,
  occurrencesFromLaunchSmoke, occurrencesFromRetailerHealth, occurrencesFromRun, parseCostGuardLog,
  sanitizeText, scheduleOccurrences, scopeOf, signPayload, verifyPayload,
} from './incident-model.mjs'

export const defaultStateDir = repoRoot => join(repoRoot, '.command-centre', 'incidents')

const R = `repos/${REPO_SLUG}`
/** Every path this collector may ask GitHub for. A tripwire, not a parser:
 *  paths are built below from constants and integer ids only. */
const PATH_OK = new RegExp(`^${R.replace(/[/.-]/g, m => `\\${m}`)}/(actions/runs(\\?[A-Za-z_=&%0-9:>-]+)?|actions/runs/\\d+/attempts/\\d+/jobs\\?per_page=\\d+|actions/jobs/\\d+/logs|deployments\\?per_page=\\d+|deployments/\\d+/statuses\\?per_page=\\d+)$`)

/** True for a path the transport will send. Exported so the drill can prove
 *  every path the collector builds is one the transport accepts. */
export const pathAllowed = path => PATH_OK.test(String(path))

export const BOUNDS = {
  RUN_PAGES: 3,
  RUNS_PER_PAGE: 100,
  JOB_FETCHES: 8,
  LOG_FETCHES: 4,
  STATUS_FETCHES: 10,
  DEPLOYMENTS: 30,
  CACHED_RUNS: 400,
  JOB_RETRIES: 3,
  LOG_BYTES: 3 * 1024 * 1024,
  RATE_FLOOR: 200,
}

/* ── gh, as a bounded transport ─────────────────────────────────────────── */

/** Parse `gh api -i` output. gh exits 1 on a 304 but still prints the
 *  status line, so the status line is what is believed, not the exit code. */
export function parseGhOutput(text, code = 0, stderr = '') {
  const m = /^HTTP\/[\d.]+ (\d{3})[^\n]*\n/.exec(String(text ?? ''))
  if (!m) return { ok: false, status: 0, error: sanitizeText(stderr || `gh exited ${code} with no HTTP response`, 200) }
  const status = Number(m[1])
  const rest = text.slice(m[0].length)
  const sep = rest.search(/\r?\n\r?\n/)
  const headerBlock = sep >= 0 ? rest.slice(0, sep) : rest
  const body = sep >= 0 ? rest.slice(sep).replace(/^\r?\n\r?\n/, '') : ''
  const headers = {}
  for (const line of headerBlock.split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim()
  }
  return { ok: status >= 200 && status < 300, status, headers, body, notModified: status === 304 }
}

const ETAG_OK = /^(W\/)?"[^"\r\n]{1,200}"$/

export function ghTransport({ ghExe = 'gh', timeoutMs = 20_000, spawnFn = spawn, cwd } = {}) {
  return (path, { etag = null, raw = false } = {}) => new Promise(resolve => {
    if (!pathAllowed(path)) return resolve({ ok: false, status: 0, error: 'path refused by the collector allow-list' })
    const args = ['api', '-i', '-H', 'Accept: application/vnd.github+json', '-H', 'X-GitHub-Api-Version: 2022-11-28']
    if (etag && ETAG_OK.test(etag)) args.push('-H', `If-None-Match: ${etag}`)
    // A job log carries terminal colour codes and gh refuses to print them to
    // a terminal. This output goes to a pipe and is sanitised, never printed.
    if (raw) args.push('--allow-escape-sequences')
    args.push(path)
    let child
    try {
      child = spawnFn(ghExe, args, {
        cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_PAGER: '' },
      })
    } catch (err) { return resolve({ ok: false, status: 0, error: `gh could not start: ${sanitizeText(err.message, 120)}` }) }
    const chunks = []
    let size = 0, killed = null, stderr = ''
    const timer = setTimeout(() => { killed = 'gh timed out'; child.kill() }, timeoutMs)
    child.stdout?.on('data', c => {
      size += c.length
      if (size > BOUNDS.LOG_BYTES) { killed = 'response larger than the collector reads'; child.kill(); return }
      chunks.push(c)
    })
    child.stderr?.on('data', c => { if (stderr.length < 2000) stderr += c })
    child.on('error', err => { clearTimeout(timer); resolve({ ok: false, status: 0, error: `gh: ${sanitizeText(err.message, 120)}` }) })
    child.on('close', code => {
      clearTimeout(timer)
      if (killed) return resolve({ ok: false, status: 0, error: killed })
      resolve(parseGhOutput(Buffer.concat(chunks).toString('utf8'), code, stderr))
    })
  })
}

/* ── Local files ─────────────────────────────────────────────────────────── */

export const LOCAL_SOURCES = {
  'browser-trust': { file: 'launch/operations/browser-trust-latest.json', parse: occurrencesFromBrowserTrust, stamp: j => j?.runAt },
  'awin-key': { file: 'launch/operations/awin-key-latest.json', parse: occurrencesFromAwinKey, stamp: j => j?.generatedAt },
  'retailer-health': { file: 'launch/operations/retailer-health-latest.json', parse: occurrencesFromRetailerHealth, stamp: j => j?.generatedAt },
  'launch-smoke': { file: 'launch/operations/launch-smoke-latest.json', parse: occurrencesFromLaunchSmoke, stamp: j => j?.checkedAt },
}
const LOCAL_MAX_BYTES = 2 * 1024 * 1024

export const defaultReadLocal = repoRoot => rel => {
  const p = join(repoRoot, ...rel.split('/'))
  if (!existsSync(p)) return { missing: true }
  const text = readFileSync(p, 'utf8')
  if (text.length > LOCAL_MAX_BYTES) return { error: 'file larger than the collector reads' }
  try { return { json: JSON.parse(text.replace(/^\uFEFF/, '')) } } catch { return { error: 'not valid JSON' } }
}

/** Cron lines from the repository's own workflow files (local, read-only). */
export const defaultListWorkflows = repoRoot => () => {
  const dir = join(repoRoot, '.github', 'workflows')
  let names = []
  try { names = readdirSync(dir).filter(n => /\.ya?ml$/.test(n)) } catch { return [] }
  return names.map(n => {
    let text = ''
    try { text = readFileSync(join(dir, n), 'utf8') } catch { /* unreadable: no crons */ }
    const crons = [...text.matchAll(/^\s*-\s*cron:\s*['"]([^'"]+)['"]/gm)].map(m => m[1])
    return { path: `.github/workflows/${n}`, crons }
  })
}

/* ── Persistence ─────────────────────────────────────────────────────────── */

function atomicWrite(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  const fd = openSync(tmp, 'w')
  try { writeSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
  for (let i = 0; ; i++) {
    try { renameSync(tmp, file); return } catch (err) {
      // Windows: a reader (or an antivirus scan) can hold the target briefly.
      if (i >= 4 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) { try { rmSync(tmp, { force: true }) } catch { /* ignore */ } throw err }
      const until = Date.now() + 25 * (i + 1); while (Date.now() < until) { /* brief, bounded */ }
    }
  }
}

export class IncidentStore {
  constructor(dir) {
    this.dir = dir
    this.file = join(dir, 'state.json')
    this.keyFile = join(dir, 'state.key')
  }

  key() {
    if (this._key) return this._key
    mkdirSync(this.dir, { recursive: true })
    if (!existsSync(this.keyFile)) {
      try { writeFileSyncExclusive(this.keyFile, randomBytes(32).toString('hex')) } catch { /* another process made it */ }
    }
    const k = readFileSync(this.keyFile, 'utf8').trim()
    if (!/^[a-f0-9]{64}$/.test(k)) throw new Error('state.key is not a 32-byte hex key')
    this._key = Buffer.from(k, 'hex')
    return this._key
  }

  /** { state, integrity: { ok, reason } } — a refused file is reported, never used. */
  load() {
    if (!existsSync(this.file)) return { state: emptyState(), integrity: { ok: true, reason: 'no saved history yet' } }
    let doc
    try { doc = JSON.parse(readFileSync(this.file, 'utf8')) } catch { return { state: emptyState(), integrity: { ok: false, reason: 'saved history is not valid JSON — refused and rebuilt' } } }
    let key
    try { key = this.key() } catch (err) { return { state: emptyState(), integrity: { ok: false, reason: `history key unreadable (${err.message}) — refused and rebuilt` } } }
    if (typeof doc?.payload !== 'string' || !verifyPayload(doc.payload, doc.mac, key)) {
      return { state: emptyState(), integrity: { ok: false, reason: 'saved history failed its signature check — refused and rebuilt from the providers' } }
    }
    let state
    try { state = JSON.parse(doc.payload) } catch { return { state: emptyState(), integrity: { ok: false, reason: 'signed history did not parse — refused and rebuilt' } } }
    if (state?.version !== 1 || typeof state.incidents !== 'object') return { state: emptyState(), integrity: { ok: false, reason: 'saved history is from an unknown version — rebuilt' } }
    for (const k of ['seen', 'lastRecovery', 'sources', 'cursors']) state[k] ??= {}
    return { state, integrity: { ok: true, reason: 'signature verified' } }
  }

  save(state) {
    mkdirSync(this.dir, { recursive: true })
    const payload = JSON.stringify(state)
    atomicWrite(this.file, JSON.stringify({ v: 1, savedAt: new Date().toISOString(), payload, mac: signPayload(payload, this.key()) }))
  }
}

function writeFileSyncExclusive(file, text) {
  const fd = openSync(file, 'wx')
  try { writeSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
}

/* ── The collector ───────────────────────────────────────────────────────── */

const FAILED = new Set(['failure', 'timed_out', 'startup_failure'])
const compactRun = r => ({
  id: r.id, name: r.name, path: r.path, event: r.event, status: r.status, conclusion: r.conclusion,
  head_branch: r.head_branch, head_sha: r.head_sha, run_attempt: r.run_attempt, created_at: r.created_at,
  updated_at: r.updated_at, html_url: r.html_url,
})
const compactJob = j => ({
  id: j.id, name: j.name, status: j.status, conclusion: j.conclusion, completed_at: j.completed_at, html_url: j.html_url,
  steps: (j.steps ?? []).slice(0, 60).map(s => ({ name: s.name, conclusion: s.conclusion })),
})

export class IncidentCollector {
  constructor({
    repoRoot, stateDir = defaultStateDir(repoRoot), gh = null, readLocal = null, listWorkflows = null,
    now = () => Date.now(), random = Math.random, minIntervalMs = 60_000, log = console,
  } = {}) {
    this.repoRoot = repoRoot
    this.store = new IncidentStore(stateDir)
    this.gh = gh ?? ghTransport({ cwd: repoRoot })
    this.readLocal = readLocal ?? defaultReadLocal(repoRoot)
    this.listWorkflows = listWorkflows ?? defaultListWorkflows(repoRoot)
    this.now = now
    this.random = random
    this.minIntervalMs = minIntervalMs
    this.log = log
    const { state, integrity } = this.store.load()
    this.state = state
    this.integrity = { ...integrity, checkedAt: new Date(now()).toISOString() }
    if (!integrity.ok) this.log.error?.(`[incidents] ${integrity.reason}`)
    this.inflight = null
    this.lastAttemptAt = 0
  }

  /** Start a sync if one is due. Never waits for it; returns whether it started. */
  maybeSync() {
    if (this.inflight) return false
    if (this.now() - this.lastAttemptAt < this.minIntervalMs) return false
    this.sync().catch(err => this.log.error?.('[incidents] sync failed:', err.message))
    return true
  }

  /** One sync at a time. A second caller joins the one in flight. */
  sync({ force = false } = {}) {
    if (this.inflight) return this.inflight
    if (!force && this.now() - this.lastAttemptAt < this.minIntervalMs && this.lastAttemptAt) return Promise.resolve(this.snapshot())
    this.lastAttemptAt = this.now()
    this.inflight = this.#sync().finally(() => { this.inflight = null })
    return this.inflight
  }

  #source(key) {
    return (this.state.sources[key] ??= { received: 0, duplicates: 0, lastAttemptAt: null, lastSuccessAt: null, error: null, dataAt: null })
  }

  #apply(key, occs, { backfill }) {
    const src = this.#source(key)
    const observedAt = new Date(this.now()).toISOString()
    const { stats } = applyOccurrences(this.state, occs, { observedAt, backfill })
    src.received += stats.received - stats.duplicates
    src.duplicates += stats.duplicates
    return stats
  }

  #backfillFor(key) {
    const src = this.#source(key)
    // A first read, or a read after a long gap, is catching up: its delays
    // describe the gap, not the alerting path, so they are not latency.
    return !src.lastSuccessAt || this.now() - Date.parse(src.lastSuccessAt) > 30 * 60_000
  }

  async #sync() {
    const startedAt = new Date(this.now()).toISOString()
    const result = { startedAt, sources: {} }

    // 1. Local check files: cheap, and independent of GitHub being reachable.
    for (const [key, def] of Object.entries(LOCAL_SOURCES)) {
      const src = this.#source(key)
      src.lastAttemptAt = startedAt
      let read
      try { read = this.readLocal(def.file) } catch (err) { read = { error: sanitizeText(err.message, 120) } }
      if (read?.missing) { src.error = 'file not present on this computer'; src.missing = true; result.sources[key] = 'missing'; continue }
      if (!read?.json) { src.error = read?.error ?? 'unreadable'; result.sources[key] = 'error'; continue }
      const stamp = def.stamp(read.json)
      const backfill = this.#backfillFor(key)
      this.#apply(key, def.parse(read.json), { backfill })
      src.error = null; src.missing = false
      src.lastSuccessAt = startedAt
      src.dataAt = stamp ?? null
      result.sources[key] = 'ok'
    }

    // 2. GitHub (Actions, Vercel deployments, Cost Guard, schedules).
    await this.#syncGithub(result)

    this.state.lastSyncAt = new Date(this.now()).toISOString()
    linkSharedCauses(this.state)
    try { this.store.save(this.state) } catch (err) {
      this.log.error?.('[incidents] could not save history:', err.message)
      result.saveError = sanitizeText(err.message, 160)
    }
    return { ...this.snapshot(), sync: result }
  }

  #githubBlocked() {
    const b = this.state.cursors.githubBackoff
    if (b?.until && this.now() < Date.parse(b.until)) return `backing off after ${b.failures} failed read${b.failures === 1 ? '' : 's'} until ${b.until}`
    const rate = this.state.cursors.githubRate
    if (rate && rate.remaining !== null && rate.remaining < BOUNDS.RATE_FLOOR && this.now() < rate.resetAt) {
      return `GitHub rate limit low (${rate.remaining} left) — paused until ${new Date(rate.resetAt).toISOString()}`
    }
    return null
  }

  #noteRate(res) {
    const rem = Number(res?.headers?.['x-ratelimit-remaining'])
    const reset = Number(res?.headers?.['x-ratelimit-reset'])
    if (Number.isFinite(rem)) this.state.cursors.githubRate = { remaining: rem, resetAt: Number.isFinite(reset) ? reset * 1000 : this.now() + 3600_000 }
  }

  #failGithub(error) {
    const b = this.state.cursors.githubBackoff ?? { failures: 0 }
    b.failures += 1
    const base = Math.min(30 * 60_000, 60_000 * 2 ** (b.failures - 1))
    const jitter = 0.8 + 0.4 * this.random()
    b.until = new Date(this.now() + Math.round(base * jitter)).toISOString()
    b.lastError = sanitizeText(error, 200)
    this.state.cursors.githubBackoff = b
    for (const key of ['github-actions', 'vercel', 'cost-guard', 'schedule']) this.#source(key).error = b.lastError
  }

  async #call(path, opts) {
    const res = await this.gh(path, opts)
    this.#noteRate(res)
    this.requests = (this.requests ?? 0) + 1
    if (res.notModified) this.notModified = (this.notModified ?? 0) + 1
    return res
  }

  async #syncGithub(result) {
    const keys = ['github-actions', 'vercel', 'cost-guard', 'schedule']
    const at = new Date(this.now()).toISOString()
    for (const k of keys) this.#source(k).lastAttemptAt = at
    const blocked = this.#githubBlocked()
    if (blocked) {
      for (const k of keys) { this.#source(k).error = blocked; result.sources[k] = 'paused' }
      return
    }
    const cur = this.state.cursors
    this.requests = 0; this.notModified = 0

    // ── Runs: the 7-day window, conditional, bounded pages ──
    const since = new Date(this.now() - WINDOW_DAYS * 86400_000).toISOString().slice(0, 10)
    const runsCur = (cur.runs ??= { items: {}, etag: null, since: null })
    const firstPath = `${R}/actions/runs?created=%3E%3D${since}&per_page=${BOUNDS.RUNS_PER_PAGE}`
    const first = await this.#call(firstPath, { etag: runsCur.since === since ? runsCur.etag : null })
    if (!first.ok && !first.notModified) return this.#failGithub(first.error ?? `GitHub answered ${first.status} for workflow runs`)
    if (first.ok) {
      const pages = [first]
      let next = nextLink(first.headers?.link)
      while (next && pages.length < BOUNDS.RUN_PAGES) {
        const res = await this.#call(`${R}/actions/runs?created=%3E%3D${since}&per_page=${BOUNDS.RUNS_PER_PAGE}&page=${next}`)
        if (!res.ok) break
        pages.push(res)
        next = nextLink(res.headers?.link)
      }
      for (const p of pages) {
        let body
        try { body = JSON.parse(p.body) } catch { continue }
        for (const r of body.workflow_runs ?? []) if (Number.isInteger(r.id)) runsCur.items[r.id] = compactRun(r)
      }
      runsCur.etag = first.headers?.etag ?? null
      runsCur.since = since
      runsCur.truncated = !!next
    }
    const cutoff = this.now() - (WINDOW_DAYS + 1) * 86400_000
    for (const [id, r] of Object.entries(runsCur.items)) if (Date.parse(r.created_at) < cutoff) delete runsCur.items[id]
    const runs = Object.values(runsCur.items).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, BOUNDS.CACHED_RUNS)

    // ── Jobs for failed runs, and for successes that may recover a job-level card ──
    const jobsCur = (cur.jobs ??= {})
    const jobTries = (cur.jobTries ??= {})
    const evCur = (cur.jobEvidence ??= {})
    // A success is read at job level only where it could recover something: an
    // open card, or a failure in this same window (a rebuild or a catch-up
    // must not need a second sync to see that a failure already recovered).
    const openPrefixes = new Set(Object.values(this.state.incidents)
      .filter(i => i.status !== 'resolved' && i.cause.startsWith('gha|')).map(i => i.cause.slice(0, i.cause.lastIndexOf('|') + 1)))
    for (const r of runs) if (r.status === 'completed' && FAILED.has(r.conclusion)) openPrefixes.add(`gha|${r.path}|${scopeOf(r)}|`)
    let jobFetches = 0, logFetches = 0
    for (const r of runs) {
      if (r.status !== 'completed') continue
      const k = `${r.id}:${r.run_attempt}`
      if (jobsCur[k]) continue
      const wanted = FAILED.has(r.conclusion) || (r.conclusion === 'success' && openPrefixes.has(`gha|${r.path}|${scopeOf(r)}|`))
      if (!wanted || jobFetches >= BOUNDS.JOB_FETCHES) continue
      jobFetches += 1
      const res = await this.#call(`${R}/actions/runs/${r.id}/attempts/${r.run_attempt}/jobs?per_page=50`)
      if (!res.ok) { jobTries[k] = (jobTries[k] ?? 0) + 1; continue }
      try { jobsCur[k] = (JSON.parse(res.body).jobs ?? []).slice(0, 50).map(compactJob) } catch { jobTries[k] = (jobTries[k] ?? 0) + 1 }
    }
    for (const r of runs) {
      if (!FAILED.has(r.conclusion)) continue
      for (const j of jobsCur[`${r.id}:${r.run_attempt}`] ?? []) {
        if (!FAILED.has(j.conclusion) || evCur[j.id] || logFetches >= BOUNDS.LOG_FETCHES) continue
        logFetches += 1
        const res = await this.#call(`${R}/actions/jobs/${j.id}/logs`, { raw: true })
        // A log that cannot be read is recorded as "no log", not retried forever.
        evCur[j.id] = res.ok ? excerptFromLog(res.body) : []
      }
    }
    pruneKeys(jobsCur, 600); pruneKeys(evCur, 600); pruneKeys(jobTries, 600)

    // ── Occurrences from runs ──
    const runOccs = []
    for (const r of runs) {
      const k = `${r.id}:${r.run_attempt}`
      let jobs = jobsCur[k] ?? null
      if (r.status === 'completed' && FAILED.has(r.conclusion) && !jobs) {
        // Not read yet: wait for the next sync rather than open a run-level
        // card that a job-level one would later duplicate. After repeated
        // refusals, record it at run level, honestly marked as having no log.
        if ((jobTries[k] ?? 0) < BOUNDS.JOB_RETRIES) continue
        jobs = []
      }
      runOccs.push(...occurrencesFromRun(r, jobs, evCur, this.now()))
    }
    this.#apply('github-actions', runOccs, { backfill: this.#backfillFor('github-actions') })
    const ok = new Date(this.now()).toISOString()
    Object.assign(this.#source('github-actions'), { lastSuccessAt: ok, error: null, dataAt: runs[0]?.updated_at ?? null, truncated: !!runsCur.truncated })
    result.sources['github-actions'] = 'ok'

    // ── Missing schedules, from the same runs and the local cron lines ──
    let workflows = []
    try { workflows = this.listWorkflows() } catch { workflows = [] }
    this.#apply('schedule', scheduleOccurrences(workflows, runs, this.now()), { backfill: this.#backfillFor('schedule') })
    Object.assign(this.#source('schedule'), { lastSuccessAt: ok, error: null, dataAt: ok, workflows: workflows.filter(w => w.crons.length).length })
    result.sources.schedule = 'ok'

    // ── Cost Guard: the latest completed scheduled/dispatched run only ──
    const cg = runs.find(r => r.path === '.github/workflows/cost-guard.yml' && ['schedule', 'workflow_dispatch'].includes(r.event) && r.status === 'completed')
    const cgCur = (cur.costGuard ??= { lastRunKey: null })
    const cgSrc = this.#source('cost-guard')
    if (!cg) {
      cgSrc.error = `no completed scheduled Cost Guard run in the last ${WINDOW_DAYS} days`
      result.sources['cost-guard'] = 'empty'
    } else if (cgCur.lastRunKey === `${cg.id}:${cg.run_attempt}`) {
      Object.assign(cgSrc, { lastSuccessAt: ok, error: null })
      result.sources['cost-guard'] = 'unchanged'
    } else {
      let jobs = jobsCur[`${cg.id}:${cg.run_attempt}`]
      if (!jobs) {
        const res = await this.#call(`${R}/actions/runs/${cg.id}/attempts/${cg.run_attempt}/jobs?per_page=50`)
        if (res.ok) { try { jobs = jobsCur[`${cg.id}:${cg.run_attempt}`] = (JSON.parse(res.body).jobs ?? []).map(compactJob) } catch { jobs = null } }
      }
      const job = (jobs ?? []).find(j => j.name === 'spend-check') ?? (jobs ?? []).find(j => j.conclusion !== 'skipped')
      if (!job) {
        cgSrc.error = 'the latest Cost Guard run has no readable spend-check job'
        result.sources['cost-guard'] = 'error'
      } else {
        const res = await this.#call(`${R}/actions/jobs/${job.id}/logs`, { raw: true })
        if (!res.ok) {
          cgSrc.error = res.error ?? `GitHub answered ${res.status} for the Cost Guard log`
          result.sources['cost-guard'] = 'error'
        } else {
          const parsed = parseCostGuardLog(res.body)
          this.#apply('cost-guard', occurrencesFromCostGuard(cg, parsed), { backfill: this.#backfillFor('cost-guard') })
          cgCur.lastRunKey = `${cg.id}:${cg.run_attempt}`
          cgCur.lastState = parsed.state ? { state: parsed.state.state, unknown: parsed.state.unknown, fresh: parsed.state.fresh, measured: parsed.state.measured } : null
          Object.assign(cgSrc, { lastSuccessAt: ok, error: null, dataAt: cg.updated_at })
          result.sources['cost-guard'] = 'ok'
        }
      }
    }

    // ── Vercel, through GitHub deployments ──
    const depCur = (cur.deployments ??= { items: {}, etag: null, statuses: {} })
    const depRes = await this.#call(`${R}/deployments?per_page=${BOUNDS.DEPLOYMENTS}`, { etag: depCur.etag })
    const vSrc = this.#source('vercel')
    if (!depRes.ok && !depRes.notModified) {
      vSrc.error = depRes.error ?? `GitHub answered ${depRes.status} for deployments`
      result.sources.vercel = 'error'
    } else {
      if (depRes.ok) {
        try {
          for (const d of JSON.parse(depRes.body) ?? []) {
            if (Number.isInteger(d.id)) depCur.items[d.id] = { id: d.id, environment: d.environment, sha: d.sha, ref: d.ref, created_at: d.created_at, creator: d.creator?.login ?? null }
          }
          depCur.etag = depRes.headers?.etag ?? null
        } catch { /* keep the previous cache */ }
      }
      for (const [id, d] of Object.entries(depCur.items)) if (Date.parse(d.created_at) < cutoff) { delete depCur.items[id]; delete depCur.statuses[id] }
      const deps = Object.values(depCur.items).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, BOUNDS.DEPLOYMENTS)
      let statusFetches = 0
      for (const d of deps) {
        const known = depCur.statuses[d.id]
        const terminal = known && ['success', 'failure', 'error', 'inactive'].includes(known[0]?.state)
        if (terminal || statusFetches >= BOUNDS.STATUS_FETCHES) continue
        statusFetches += 1
        const res = await this.#call(`${R}/deployments/${d.id}/statuses?per_page=10`)
        if (!res.ok) continue
        try {
          depCur.statuses[d.id] = (JSON.parse(res.body) ?? []).slice(0, 10).map(s => ({
            id: s.id, state: s.state, created_at: s.created_at, description: s.description,
            target_url: s.target_url, log_url: s.log_url, environment_url: s.environment_url,
          })).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
        } catch { /* try again next sync */ }
      }
      const branchBySha = {}
      for (const r of runs) if (r.head_sha && r.head_branch && !branchBySha[r.head_sha]) branchBySha[r.head_sha] = r.head_branch
      const depOccs = deps.flatMap(d => occurrencesFromDeployment(d, depCur.statuses[d.id] ?? null, branchBySha, this.now()))
      this.#apply('vercel', depOccs, { backfill: this.#backfillFor('vercel') })
      Object.assign(vSrc, { lastSuccessAt: ok, error: null, dataAt: deps[0]?.created_at ?? null })
      result.sources.vercel = 'ok'
    }

    cur.githubBackoff = null
    cur.lastGithub = { at: ok, requests: this.requests, notModified: this.notModified }
  }

  /** Everything the page needs, from memory. Never touches a provider. */
  snapshot() {
    return {
      revision: this.state.revision ?? 0,
      lastSyncAt: this.state.lastSyncAt ?? null,
      syncing: !!this.inflight,
      integrity: this.integrity,
      incidents: this.state.incidents,
      sources: this.state.sources,
      cursors: { lastGithub: this.state.cursors.lastGithub ?? null, githubRate: this.state.cursors.githubRate ?? null,
        githubBackoff: this.state.cursors.githubBackoff ?? null, costGuard: this.state.cursors.costGuard ?? null },
    }
  }

  incident(id) { return this.state.incidents[id] ?? null }

  /** Persist a change made outside a sync (acknowledge, a repair's state). */
  persist() { try { this.store.save(this.state); return true } catch (err) { this.log.error?.('[incidents] could not save history:', err.message); return false } }
}

function nextLink(link) {
  const m = /<[^>]*[?&]page=(\d+)[^>]*>;\s*rel="next"/.exec(String(link ?? ''))
  return m ? Number(m[1]) : null
}

function pruneKeys(obj, max) {
  const keys = Object.keys(obj)
  if (keys.length > max) for (const k of keys.slice(0, keys.length - max)) delete obj[k]
}

/* ── Coverage ────────────────────────────────────────────────────────────────
   What this inbox can and cannot see, said plainly. A row with no successful
   read is UNKNOWN, never healthy; a class with no authorised source is listed
   as not covered rather than left out.                                     */
export const COVERAGE_ROWS = [
  { source: 'GitHub Actions', klass: 'Workflow runs: failures, timeouts, start-up failures, queued with no runner (cancelled and skipped recorded, not alerted)', transport: 'gh api · conditional (ETag) · 7-day window · up to 3 pages', key: 'github-actions', covered: 'yes' },
  { source: 'GitHub Actions', klass: 'Pull-request check failures (pull_request runs)', transport: 'same read', key: 'github-actions', covered: 'partial', gap: 'Third-party check runs and branch-protection required checks are not read' },
  { source: 'GitHub Actions', klass: 'Missed schedules (Cost Guard, launch smoke, retailer monitor)', transport: 'derived from runs + the workflows\' cron lines', key: 'schedule', covered: 'yes', gap: 'GitHub schedules are best-effort: alerts after 6h (hourly) or 30h (daily)' },
  { source: 'Inngest sync', klass: 'Function sync on deploy', transport: 'workflow runs (deployment_status)', key: 'github-actions', covered: 'yes' },
  { source: 'Vercel', klass: 'Build and deploy state, production and preview', transport: 'GitHub deployments + statuses, posted by Vercel', key: 'vercel', covered: 'partial', gap: 'Only what Vercel posts to GitHub' },
  { source: 'Cost Guard', klass: 'Scheduled run: "Cost Guard state:" line and warnings, green runs included', transport: 'latest run\'s job log via gh api', key: 'cost-guard', covered: 'yes' },
  { source: 'Browser Trust', klass: 'Journey suite result (skips are not passes)', transport: 'local file · operations/browser-trust-latest.json', key: 'browser-trust', covered: 'yes' },
  { source: 'AWIN key', klass: 'Datafeed key accepted or refused', transport: 'local file · operations/awin-key-latest.json', key: 'awin-key', covered: 'yes' },
  { source: 'Retailer monitor', klass: 'Per-retailer stale, failed or no data', transport: 'local file · operations/retailer-health-latest.json (+ workflow runs)', key: 'retailer-health', covered: 'yes' },
  { source: 'Launch smoke', klass: 'Production smoke checks', transport: 'local file · operations/launch-smoke-latest.json (+ workflow runs)', key: 'launch-smoke', covered: 'yes' },
  { source: 'Vercel', klass: 'Runtime errors (function logs)', transport: '—', key: null, covered: 'no', gap: 'No authorised read-only source; this collector holds no Vercel credential' },
  { source: 'Vercel', klass: 'Domain, DNS and certificate alerts', transport: '—', key: null, covered: 'no', gap: 'Not posted to GitHub' },
  { source: 'Vercel', klass: 'Billing and usage alerts', transport: '—', key: null, covered: 'no', gap: 'Spend is Cost Guard\'s job; see its row' },
  { source: 'Vercel', klass: 'Instant rollbacks and promotions', transport: '—', key: null, covered: 'no', gap: 'Not posted to GitHub' },
  { source: 'GitHub', klass: 'Billing, Actions minutes and security alerts', transport: '—', key: null, covered: 'no', gap: 'Not read' },
  { source: 'Email', klass: 'Email-only notices from GitHub and Vercel', transport: '—', key: null, covered: 'no', gap: 'No approved mailbox connector. Email parity is not claimed.' },
]

const LIVE_MS = 3 * 60_000, DELAYED_MS = 60 * 60_000

export function buildCoverage(snapshot, now = Date.now()) {
  const sources = snapshot?.sources ?? {}
  return COVERAGE_ROWS.map(row => {
    if (!row.key) return { ...row, state: 'not-covered', lastSyncAt: null, dataAt: null, received: null, delay: null }
    const s = sources[row.key] ?? {}
    const last = s.lastSuccessAt ? Date.parse(s.lastSuccessAt) : null
    let state = 'never'
    if (s.missing) state = 'missing'
    else if (last !== null) state = s.error ? 'error' : now - last <= LIVE_MS ? 'live' : now - last <= DELAYED_MS ? 'delayed' : 'disconnected'
    else if (s.error) state = 'error'
    const gaps = [row.gap, s.error ? `Last read: ${s.error}` : null, s.truncated ? 'Window larger than 3 pages: oldest runs not read' : null].filter(Boolean)
    return {
      ...row, state, lastSyncAt: s.lastSuccessAt ?? null, lastAttemptAt: s.lastAttemptAt ?? null, dataAt: s.dataAt ?? null,
      received: s.received ?? 0, duplicates: s.duplicates ?? 0, delay: latencyStats(s.latencyMs), gap: gaps.join(' · ') || null,
    }
  })
}

/** True only when every covered source has been read successfully recently.
 *  This is the ONLY condition under which an empty inbox may say "nothing
 *  failing" — otherwise it says what it could not read. */
export function allSourcesRead(coverage) {
  return coverage.filter(r => r.key).every(r => r.state === 'live' || r.state === 'delayed')
}

export { incidentIdFor }
