#!/usr/bin/env node
/**
 * awin-key-check.mjs — READ-ONLY. Does AWIN accept the datafeed key that
 * production uses, and if not, what would fix it?
 *
 * WHY THIS EXISTS
 * AWIN_DATAFEED_KEY in Vercel was last changed on 16 Jul 2026, and AWIN refused
 * that key (HTTP 404) on every hosted feed download from then on, while the key
 * in .env.local kept working. Nothing said so in plain words: Retailers showed
 * three FAILED rows and the prices aged towards their 30-day expiry. This check
 * names the problem and the one action that would fix it, for the "AWIN key"
 * card in Command Centre V2 (launch/command-centre-v2.html).
 *
 * WHAT IT READS (nothing is written except the output file below)
 *   1. sync_logs for active AWIN_FEED retailers. Hosted downloads use the
 *      PRODUCTION key, and AWIN refuses a bad key within seconds with HTTP 401,
 *      403 or 404 ("Feed download failed: HTTP 404").
 *   2. Vercel metadata, through the Vercel CLI: when AWIN_DATAFEED_KEY last
 *      changed and when production was last deployed. `vercel env ls` returns
 *      names and dates, never values.
 *   3. The key in this computer's .env.local, tested with one request to AWIN's
 *      free feed-list endpoint. The response body is discarded unread.
 *
 * WHAT IT WRITES
 *   launch/operations/awin-key-latest.json (gitignored): the verdict, the facts
 *   behind it and the action that would help. It never contains a key.
 *
 *   npm run awin:key:check
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseEnv } from 'node:util'

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const LATEST_JSON = join(REPO_ROOT, 'launch', 'operations', 'awin-key-latest.json')
export const FIX_STATUS_JSON = join(REPO_ROOT, 'launch', 'operations', 'awin-key-fix-status.json')
export const ENV_NAME = 'AWIN_DATAFEED_KEY'
export const PROJECT_NAME = 'catch-comics-v2'

/** AWIN's answers to a key it will not accept. Anything else (5xx, 429) says nothing about the key. */
const REFUSED_HTTP = new Set([401, 403, 404])
/** A hosted attempt still running after this long got past the key check: refusals end in seconds. */
const PENDING_MS = 30 * 60_000
const LOOKBACK_MS = 14 * 86_400_000
/** lib/sync/dispatch.ts caps the failure backoff at 24 h and the scheduler ticks hourly. */
const RETRY_WITHIN_MS = 25 * 3_600_000

const iso = v => (v ? new Date(v).toISOString() : null)
const ms = v => (v ? new Date(v).getTime() : null)
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`

/* ── Helpers shared with awin-key-fix.mjs ──────────────────────────────────── */

/** Load <repo>/.env.local without overriding anything already set. Values are never printed. */
export function loadEnvLocal(root = REPO_ROOT) {
  const file = join(root, '.env.local')
  if (!existsSync(file)) return false
  for (const [k, v] of Object.entries(parseEnv(readFileSync(file, 'utf8')))) {
    if (process.env[k] === undefined) process.env[k] = v
  }
  return true
}

/** Strip a key, and anything shaped like a credential, from text before it is stored or shown. */
export function redact(text, secrets = []) {
  let s = String(text ?? '')
  for (const secret of secrets) if (secret && secret.length >= 6) s = s.split(secret).join('<redacted>')
  return s
    .replace(/\/apikey\/[^/\s"'?]+/gi, '/apikey/<redacted>')
    .replace(/\b[A-Za-z0-9_]{32,}\b/g, '<redacted>')
}

/** One-way, 12 characters: enough to tell "the same key again" from "a new key", useless for anything else. */
export function fingerprint(key) {
  return key ? createHash('sha256').update('catch-comics/awin-datafeed-key/' + key).digest('hex').slice(0, 12) : null
}

/** Times in this computer's zone, in the same shape the Command Centre uses. */
export function when(v) {
  return v
    ? new Date(v).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : 'never'
}

/** Write JSON so a reader never sees half a file. */
export function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n')
  renameSync(tmp, path)
}

export function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

/** The last successful fix, carried in the fix status file. */
export function readLastFix(path = FIX_STATUS_JSON) {
  return readJson(path)?.lastSuccessfulFix ?? null
}

/** Which Vercel project this checkout is linked to (.vercel/repo.json or .vercel/project.json). */
export function readLinkedProject(root = REPO_ROOT) {
  const repo = readJson(join(root, '.vercel', 'repo.json'))
  const names = (repo?.projects ?? []).filter(p => !p.directory || p.directory === '.').map(p => p.name)
  if (names.length) return names[0]
  return readJson(join(root, '.vercel', 'project.json'))?.projectName ?? null
}

/**
 * The Vercel CLI's real entry point. The npm shim is a .cmd, which Node will
 * not spawn without a shell, and no shell is involved anywhere here.
 */
export function findVercelCli() {
  const home = process.env.USERPROFILE || process.env.HOME || ''
  const appdata = process.env.APPDATA || (home ? join(home, 'AppData', 'Roaming') : '')
  const candidates = [
    appdata && join(appdata, 'npm', 'node_modules', 'vercel', 'dist', 'vc.js'),
    '/usr/local/lib/node_modules/vercel/dist/vc.js',
    '/usr/lib/node_modules/vercel/dist/vc.js',
    '/opt/homebrew/lib/node_modules/vercel/dist/vc.js',
  ]
  return candidates.find(p => p && existsSync(p)) ?? null
}

/**
 * Run the Vercel CLI with a fixed argv and shell:false. `input` goes to its
 * standard input and nowhere else; output is captured, never echoed.
 */
export function makeVercelRunner(cliPath, { cwd = REPO_ROOT } = {}) {
  return (args, { input = null, timeoutMs = 120_000 } = {}) => new Promise(done => {
    const child = spawn(process.execPath, [cliPath, ...args, '--no-color'], {
      cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, FORCE_COLOR: '0' },
    })
    let stdout = '', stderr = '', timedOut = false
    child.stdout.on('data', c => { if (stdout.length < 2_000_000) stdout += c })
    child.stderr.on('data', c => { if (stderr.length < 200_000) stderr += c })
    const timer = setTimeout(() => { timedOut = true; child.kill() }, timeoutMs)
    child.on('error', err => { clearTimeout(timer); done({ code: -1, stdout, stderr: String(err.code || err.name), timedOut }) })
    child.on('close', code => { clearTimeout(timer); done({ code: code ?? -1, stdout, stderr, timedOut }) })
    child.stdin.on('error', () => {})
    child.stdin.end(input ?? undefined)
  })
}

/** The most useful single line of a CLI failure, redacted and short. */
export function cliProblem(res, secrets = []) {
  if (res.timedOut) return 'timed out'
  const lines = `${res.stderr}\n${res.stdout}`.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const line = lines.find(l => /error|not linked|not authorized|forbidden|log in|login|invalid/i.test(l)) ?? lines.at(-1) ?? `exit ${res.code}`
  return redact(line, secrets).replace(/^Error:\s*/i, '').slice(0, 180)
}

/* ── Production: what the hosted downloads say ─────────────────────────────── */

/**
 * One hosted attempt, judged only on what it says about the KEY:
 *   rejected     AWIN refused the download with 401, 403 or 404
 *   accepted     the attempt got past AWIN's key check
 *   pending      still running and young enough to fail yet
 *   inconclusive anything else (AWIN 5xx, network errors, other failures)
 */
export function classifyAttempt(row, { lastSyncedAt = null, isLatest = false } = {}, now = Date.now()) {
  const summary = row.errorSummary ?? ''
  const http = /Feed download failed: HTTP (\d{3})/.exec(summary)
  if (http) {
    const code = Number(http[1])
    return REFUSED_HTTP.has(code) ? { result: 'rejected', httpStatus: code } : { result: 'inconclusive', httpStatus: code }
  }
  if (row.status === 'success' || row.status === 'completed') return { result: 'accepted' }
  if ((row.productsFetched ?? 0) > 0) return { result: 'accepted' }
  // The staleness guard reads the feed's build time with the key, so reaching it proves the key works.
  if (/freshness limit/i.test(summary)) return { result: 'accepted' }
  if (row.status === 'error') return { result: 'inconclusive' }
  // The adapter advances last_synced_at only on real completion.
  if (isLatest && lastSyncedAt && ms(lastSyncedAt) > ms(row.startedAt)) return { result: 'accepted' }
  if (row.status === 'running') {
    return now - ms(row.startedAt) < PENDING_MS ? { result: 'pending' } : { result: 'accepted' }
  }
  return { result: 'inconclusive' }
}

export function productionVerdict(retailers, logs, now = Date.now()) {
  const byId = new Map(retailers.map(r => [r.id, r]))
  const sorted = logs.filter(l => byId.has(l.retailerId)).sort((a, b) => ms(b.startedAt) - ms(a.startedAt))
  const newestIndex = new Map()
  sorted.forEach((l, i) => { if (!newestIndex.has(l.retailerId)) newestIndex.set(l.retailerId, i) })
  const attempts = sorted.map((l, i) => {
    const r = byId.get(l.retailerId)
    return { at: iso(l.startedAt), domain: r.domain, ...classifyAttempt(l, { lastSyncedAt: r.lastSyncedAt, isLatest: newestIndex.get(l.retailerId) === i }, now) }
  })

  const decisive = attempts.find(a => a.result === 'accepted' || a.result === 'rejected') ?? null
  const pending = attempts.find(a => a.result === 'pending') ?? null
  let rejectedSince = null, rejectedAttempts = 0, lastAcceptedAt = null
  for (const a of attempts) {
    if (a.result === 'accepted') { lastAcceptedAt = a.at; break }
    if (a.result === 'rejected') { rejectedSince = a.at; rejectedAttempts++ }
  }
  const refused = decisive?.result === 'rejected'

  return {
    verdict: decisive ? decisive.result : pending ? 'pending' : 'unknown',
    latestAttemptAt: attempts[0]?.at ?? null,
    latestDecisiveAt: decisive?.at ?? null,
    latestRejectedAt: refused ? decisive.at : null,
    httpStatus: decisive?.httpStatus ?? null,
    rejectedSince: refused ? rejectedSince : null,
    rejectedAttempts: refused ? rejectedAttempts : 0,
    lastAcceptedAt,
    pendingSince: pending?.at ?? null,
    confirmBy: attempts[0] ? iso(ms(attempts[0].at) + RETRY_WITHIN_MS) : null,
    lookbackDays: LOOKBACK_MS / 86_400_000,
    retailers: retailers.map(r => {
      const i = newestIndex.get(r.id)
      const a = i === undefined ? null : attempts[i]
      return { domain: r.domain, latestAttemptAt: a?.at ?? null, result: a?.result ?? 'no attempts', httpStatus: a?.httpStatus ?? null }
    }),
    error: null,
  }
}

export async function readHosted(prisma, now = Date.now()) {
  const rows = await prisma.retailer.findMany({
    where: { platform: 'AWIN_FEED', isActive: true },
    select: { id: true, domain: true, lastSyncedAt: true, syncConfig: true },
  })
  // A retailer with its own api_key in sync_config does not use the Vercel variable.
  const ownKey = r => r.syncConfig && typeof r.syncConfig === 'object' && typeof r.syncConfig.api_key === 'string' && r.syncConfig.api_key.length > 0
  const retailers = rows.filter(r => !ownKey(r)).map(r => ({ id: r.id, domain: r.domain, lastSyncedAt: iso(r.lastSyncedAt) }))
  const logs = retailers.length
    ? await prisma.syncLog.findMany({
        where: { retailerId: { in: retailers.map(r => r.id) }, startedAt: { gte: new Date(now - LOOKBACK_MS) } },
        orderBy: { startedAt: 'desc' },
        take: 500,
        select: { retailerId: true, startedAt: true, status: true, productsFetched: true, errorSummary: true },
      })
    : []
  return { ...productionVerdict(retailers, logs, now), retailersWithOwnKey: rows.filter(ownKey).map(r => r.domain) }
}

/* ── Vercel: when the key changed, when production was deployed ─────────────── */

export async function readVercel(runVercel, { linkedProject = null } = {}) {
  if (!runVercel) return { ok: false, project: linkedProject, error: 'the Vercel CLI is not installed on this computer' }
  const [envRes, listRes] = await Promise.all([
    runVercel(['env', 'ls', 'production', '--format', 'json', '--non-interactive']),
    runVercel(['list', '--environment', 'production', '--status', 'READY', '--format', 'json', '--non-interactive']),
  ])
  if (envRes.code !== 0) return { ok: false, project: linkedProject, error: cliProblem(envRes) }
  if (listRes.code !== 0) return { ok: false, project: linkedProject, error: cliProblem(listRes) }
  let envs, deployments
  try {
    const e = JSON.parse(envRes.stdout)
    envs = Array.isArray(e) ? e : e.envs
    const d = JSON.parse(listRes.stdout)
    deployments = Array.isArray(d) ? d : d.deployments
  } catch {
    return { ok: false, project: linkedProject, error: 'the Vercel CLI answered with something other than JSON' }
  }
  if (!Array.isArray(envs) || !Array.isArray(deployments)) return { ok: false, project: linkedProject, error: 'unexpected Vercel CLI output' }

  const entry = envs.find(x => x.key === ENV_NAME) ?? null
  const latest = deployments
    .filter(x => (x.state ?? x.readyState) === 'READY' && (x.target ?? 'production') === 'production')
    .sort((a, b) => ms(b.createdAt ?? b.created) - ms(a.createdAt ?? a.created))[0] ?? null
  const deploy = latest ? {
    createdAt: iso(latest.createdAt ?? latest.created),
    url: latest.url ?? null,
    commit: (latest.meta?.githubCommitSha ?? '').slice(0, 7) || null,
  } : null
  const keyUpdatedAt = entry ? iso(entry.updatedAt ?? entry.createdAt) : null
  return {
    ok: true,
    project: linkedProject,
    keyPresent: !!entry,
    keyTargets: entry ? [].concat(entry.target ?? []) : [],
    keyUpdatedAt,
    latestProductionDeploy: deploy,
    redeployNeeded: !!(keyUpdatedAt && deploy && ms(keyUpdatedAt) > ms(deploy.createdAt)),
    error: null,
  }
}

/* ── This computer: does AWIN accept the key in .env.local? ────────────────── */

export async function probeLocalKey(key, fetchImpl = globalThis.fetch) {
  if (!key) return { state: 'missing', httpStatus: null, error: null, fingerprint: null }
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 20_000)
  try {
    // Same endpoint the adapter uses for a feed's build time. Only the status matters.
    const res = await fetchImpl(`https://productdata.awin.com/datafeed/list/apikey/${key}/`, { signal: ac.signal })
    try { await res.body?.cancel() } catch { /* already closed */ }
    const state = res.ok ? 'accepted' : REFUSED_HTTP.has(res.status) ? 'rejected' : 'error'
    return { state, httpStatus: res.status, error: state === 'error' ? `AWIN answered HTTP ${res.status}` : null, fingerprint: fingerprint(key) }
  } catch (err) {
    // Never err.message: a fetch error can carry the URL, and the URL carries the key.
    const why = err?.name === 'AbortError' ? 'timed out after 20 s' : String(err?.cause?.code || err?.code || err?.name || 'request failed')
    return { state: 'error', httpStatus: null, error: why, fingerprint: fingerprint(key) }
  } finally {
    clearTimeout(timer)
  }
}

/* ── The verdict ───────────────────────────────────────────────────────────── */

export const ACTIONS = {
  update: {
    kind: 'update-and-redeploy',
    label: 'Fix it: copy the working key to Vercel',
    confirm: "This replaces AWIN_DATAFEED_KEY in Vercel (Production and Preview) with the key in this computer's .env.local, then redeploys production. That takes about three minutes and the site stays up. The key goes straight from this computer to Vercel: it is never shown, logged or sent to Claude.",
  },
  redeploy: {
    kind: 'redeploy',
    label: 'Redeploy production',
    confirm: 'This rebuilds the current production deployment, the same code, so it picks up the changed key. That takes about three minutes and the site stays up.',
  },
}

export function decide({ production, vercel, local, lastFix = null }) {
  const out = (verdict, tone, chip, headline, detail, action = null) => ({ verdict, tone, chip, headline, detail, action })
  const deploy = vercel?.ok ? vercel.latestProductionDeploy : null

  if (vercel?.ok && vercel.redeployNeeded) {
    return out('redeploy-needed', 'warn', 'Redeploy needed',
      'The key in Vercel changed after production was last deployed',
      `AWIN_DATAFEED_KEY changed ${when(vercel.keyUpdatedAt)}; production was last deployed ${when(deploy.createdAt)}. Running code keeps the old key until production is redeployed.`,
      ACTIONS.redeploy)
  }
  if (production.verdict === 'accepted') {
    return out('ok', 'ok', 'Working', 'AWIN accepts the production key',
      `The latest hosted feed download (${when(production.latestDecisiveAt)}) got past AWIN's key check.`)
  }
  if (production.verdict === 'rejected') {
    const refused = `Every hosted feed download since ${when(production.rejectedSince)} was refused with HTTP ${production.httpStatus} (${plural(production.rejectedAttempts, 'attempt')}; latest ${when(production.latestRejectedAt)}${production.lastAcceptedAt ? '' : `; none accepted in the last ${production.lookbackDays} days`}).`
    if (!vercel?.ok) {
      return out('unknown', 'unk', 'Unknown', 'AWIN refuses the production key, but Vercel could not be read',
        `${refused} The Vercel CLI did not answer (${vercel?.error ?? 'unknown error'}), so it is unclear whether the key was already replaced. Run vercel login on this computer, then check again.`)
    }
    if (vercel.keyUpdatedAt && ms(vercel.keyUpdatedAt) > ms(production.latestRejectedAt) && deploy && ms(deploy.createdAt) > ms(vercel.keyUpdatedAt)) {
      return out('awaiting-confirmation', 'warn', 'Confirming',
        'Key replaced and production redeployed: waiting for the next hosted refresh',
        `The key changed ${when(vercel.keyUpdatedAt)} and production was redeployed ${when(deploy.createdAt)}, both after the last refused download (${when(production.latestRejectedAt)}). The scheduler retries within a day of its last attempt, so this should confirm by ${when(production.confirmBy)}.`)
    }
    if (local.state === 'accepted' && lastFix?.keyFingerprint && lastFix.keyFingerprint === local.fingerprint && ms(lastFix.deployReadyAt) < ms(production.latestRejectedAt)) {
      return out('investigate', 'bad', 'Investigate', 'Production still refuses the key after the fix',
        `${refused} The fix copied this computer's key to Vercel ${when(lastFix.keyUpdatedAt)} and production was redeployed ${when(lastFix.deployReadyAt)}, yet AWIN still refused it in production. Copying the same key again would not help: this needs investigating.`)
    }
    if (local.state === 'accepted') {
      return out('fix-ready', 'bad', 'Refused', 'AWIN is refusing the production key',
        `${refused} The key on this computer works, so copying it to Vercel and redeploying should fix it.`,
        ACTIONS.update)
    }
    if (local.state === 'rejected' || local.state === 'missing') {
      return out('new-key-needed', 'bad', 'New key needed',
        local.state === 'missing' ? 'AWIN refuses the production key, and this computer has none' : 'AWIN refuses the production key and the one on this computer',
        `${refused} Copy a current datafeed key from your AWIN account into .env.local as AWIN_DATAFEED_KEY, then press Check now.`)
    }
    return out('unknown', 'unk', 'Unknown', "AWIN refuses the production key; this computer's key could not be tested",
      `${refused} Testing the local key failed (${local.error ?? 'unknown error'}). Check again in a few minutes.`)
  }
  if (production.verdict === 'pending') {
    return out('checking', 'warn', 'Checking', 'A hosted refresh is running now',
      `It started ${when(production.pendingSince)}. Check again in a few minutes.`)
  }
  return out('unknown', 'unk', 'Unknown', 'Not enough evidence to judge the production key',
    production.error
      ? `The database could not be read (${production.error}).`
      : `No hosted AWIN download in the last ${production.lookbackDays ?? 14} days gave a clear answer.`)
}

/**
 * Run the whole check. Every dependency is passed in, so tests can drive it
 * without a database, a network or the Vercel CLI.
 */
export async function runCheck({ prisma, runVercel, linkedProject = null, localKey = null, fetchImpl, lastFix = null, now = Date.now() }) {
  let production
  try {
    production = await readHosted(prisma, now)
  } catch (err) {
    production = { verdict: 'unknown', retailers: [], error: redact(String(err?.errorCode || err?.code || err?.name || 'error')) }
  }
  const [vercel, local] = await Promise.all([
    readVercel(runVercel, { linkedProject }),
    probeLocalKey(localKey, fetchImpl),
  ])
  return {
    generatedAt: new Date(now).toISOString(),
    ...decide({ production, vercel, local, lastFix }),
    production,
    vercel,
    // The fingerprint stays in memory: this file is for display.
    local: {
      keyPresent: local.state !== 'missing',
      state: local.state,
      httpStatus: local.httpStatus,
      error: local.error,
      sameAsLastFix: !!(lastFix?.keyFingerprint && local.fingerprint && lastFix.keyFingerprint === local.fingerprint),
    },
  }
}

/** Real dependencies: .env.local, Prisma, the Vercel CLI. Writes awin-key-latest.json unless write is false. */
export async function checkAndWrite({ prisma, runVercel, linkedProject, write = true } = {}) {
  const result = await runCheck({
    prisma,
    runVercel,
    linkedProject,
    localKey: process.env[ENV_NAME] || null,
    lastFix: readLastFix(),
  })
  if (write) writeJsonAtomic(LATEST_JSON, result)
  return result
}

export function openPrisma() {
  const { PrismaClient } = createRequire(import.meta.url)('@prisma/client')
  return new PrismaClient()
}

async function main() {
  loadEnvLocal()
  const prisma = openPrisma()
  const cli = findVercelCli()
  try {
    const result = await checkAndWrite({ prisma, runVercel: cli ? makeVercelRunner(cli) : null, linkedProject: readLinkedProject() })
    console.log(`[awin-key] ${result.chip.toUpperCase()}: ${result.headline}`)
    console.log(`[awin-key] ${result.detail}`)
    if (result.action) console.log(`[awin-key] Fix: npm run awin:key:fix (${result.action.label})`)
    console.log(`[awin-key] wrote ${relative(REPO_ROOT, LATEST_JSON)}`)
  } finally {
    await prisma.$disconnect()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error('[awin-key] check failed:', redact(err?.message ?? String(err), [process.env[ENV_NAME]]))
    process.exit(1)
  })
}
