#!/usr/bin/env node
/**
 * awin-key-fix.mjs — WRITES PRODUCTION CONFIGURATION. The founder runs it.
 *
 * Makes production use a datafeed key AWIN accepts, in one of the only two ways
 * that can help, and only when awin-key-check.mjs says that way will:
 *
 *   update-and-redeploy  AWIN refuses the production key and accepts the one
 *                        in this computer's .env.local. Copy that key into
 *                        Vercel's AWIN_DATAFEED_KEY (the single entry serving
 *                        Production and Preview), then redeploy production.
 *   redeploy             The key in Vercel changed after the last production
 *                        deploy. Redeploy production so running code reads it.
 *
 * Anything else is refused with the reason: the key already works, a fix is
 * waiting for the next hosted refresh to confirm it, the local key is refused
 * too, or the facts are unclear.
 *
 * WHO RUNS IT
 * The founder, through the "Fix it" button in Command Centre V2 (via the local
 * bridge) or `npm run awin:key:fix` in a terminal. It is deliberately not run by
 * Claude: putting a credential into a service is the founder's action.
 * `npm run awin:key:fix:dry` shows the plan and changes nothing.
 *
 * HOW THE KEY TRAVELS
 * .env.local -> this process's memory -> the Vercel CLI's standard input ->
 * Vercel. Never a command-line argument (other processes can read those), never
 * printed, never written to a file. The status file holds steps, times and a
 * 12-character one-way fingerprint, so a later check can tell "the same key
 * again" from "a new key".
 *
 * SAFETY
 *   - A lock file makes it single-flight across the bridge and terminals.
 *   - Refuses unless this checkout is linked to the catch-comics-v2 project.
 *   - Re-tests the local key with AWIN immediately before copying it.
 *   - Verifies every write: the key's Vercel timestamp must move, and a newer
 *     READY production deployment must exist afterwards.
 *   - The redeploy rebuilds the CURRENT production deployment (same commit),
 *     never this working tree.
 *
 * Status: launch/operations/awin-key-fix-status.json (gitignored), read by the
 * Command Centre card. Exit codes: 0 done or nothing to do, 2 refused, 1 failed.
 */

import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ENV_NAME, FIX_STATUS_JSON, PROJECT_NAME, REPO_ROOT,
  checkAndWrite, cliProblem, findVercelCli, fingerprint, loadEnvLocal, makeVercelRunner,
  openPrisma, probeLocalKey, readJson, readLinkedProject, readVercel, redact, when, writeJsonAtomic,
} from './awin-key-check.mjs'

const LOCK = join(REPO_ROOT, 'launch', 'operations', '.awin-key-fix.lock')
const LOCK_STALE_MS = 45 * 60_000
const UPDATE_TIMEOUT_MS = 2 * 60_000
const REDEPLOY_TIMEOUT_MS = 25 * 60_000

const iso = v => (v ? new Date(v).toISOString() : null)
const ms = v => (v ? new Date(v).getTime() : null)

/** What the check's verdict allows. Only two verdicts lead to a write. */
export function planFix(check) {
  switch (check.verdict) {
    case 'fix-ready':       return { action: 'update-and-redeploy' }
    case 'redeploy-needed': return { action: 'redeploy' }
    case 'ok':              return { action: 'none', reason: 'AWIN already accepts the production key. Nothing to fix.' }
    case 'awaiting-confirmation':
      return { action: 'none', reason: 'The key was already replaced and production redeployed. The next hosted refresh will confirm it; running the fix again would not speed that up.' }
    case 'new-key-needed':
      return { action: 'refuse', reason: "AWIN refuses the key on this computer too (or there is none), so copying it would not help. Put a current datafeed key from AWIN into .env.local first." }
    case 'investigate':
      return { action: 'refuse', reason: 'This same key was already copied to Vercel and production still refused it. Copying it again would not help.' }
    default:
      return { action: 'refuse', reason: `The check could not say what would help: ${check.headline}.` }
  }
}

/**
 * The fix itself. Every dependency is passed in so tests can prove, with fakes,
 * that the key only ever reaches the CLI's standard input.
 *
 *   runCheck()          the read-only check (writes awin-key-latest.json in real use)
 *   runVercel(argv, o)  the Vercel CLI; o.input is its standard input
 *   readVercelMeta()    readVercel() through the same CLI
 *   readKey()           the key from .env.local
 *   probeKey(key)       AWIN's verdict on that key
 *   save(status)        persist the status file (a no-op for dry runs)
 */
export async function runFix(deps) {
  const { runCheck, runVercel, readVercelMeta, readKey, probeKey, linkedProject, dryRun = false, previous = null } = deps
  const now = deps.now ?? (() => Date.now())
  const log = deps.log ?? (() => {})
  const save = deps.save ?? (() => {})

  const status = {
    state: 'running', dryRun, action: null,
    startedAt: iso(now()), finishedAt: null, message: null,
    steps: [], lastSuccessfulFix: previous,
  }
  const step = (id, label) => {
    const s = { id, label, state: 'running', at: iso(now()), note: null }
    status.steps.push(s); save(status); log(`- ${label}`)
    return s
  }
  const pass = (s, note) => { s.state = 'done'; s.note = note ?? null; save(status); if (note) log(`  ok: ${note}`) }
  const finish = (state, message, code, s = null) => {
    if (s) { s.state = state === 'failed' ? 'failed' : 'stopped'; s.note = message }
    status.state = state; status.message = message; status.finishedAt = iso(now()); save(status)
    log(`${state.toUpperCase()}: ${message}`)
    return { code, status }
  }

  let s = step('check', 'Check the production key and the key on this computer')
  const before = await runCheck()
  pass(s, `${before.chip}: ${before.headline}`)
  const plan = planFix(before)
  status.action = plan.action
  if (plan.action === 'none') return finish('nothing-to-do', plan.reason, 0)
  if (plan.action === 'refuse') return finish('refused', plan.reason, 2)

  s = step('preflight', 'Confirm this repo is linked to the right Vercel project')
  if (!runVercel) return finish('refused', 'The Vercel CLI is not installed on this computer (npm i -g vercel), so nothing was changed.', 2, s)
  if (linkedProject !== PROJECT_NAME) {
    return finish('refused', `This checkout is linked to ${linkedProject ? `the "${linkedProject}" project` : 'no Vercel project'}, not ${PROJECT_NAME}, so nothing was changed.`, 2, s)
  }
  pass(s, `Linked to ${PROJECT_NAME}`)

  let pushed = null
  if (plan.action === 'update-and-redeploy') {
    s = step('retest', "Re-test this computer's key with AWIN")
    const key = readKey()
    const probe = await probeKey(key)
    if (probe.state !== 'accepted') {
      return finish('refused', `AWIN no longer accepts the key on this computer (${probe.httpStatus ? `HTTP ${probe.httpStatus}` : probe.error ?? 'missing'}), so nothing was changed.`, 2, s)
    }
    pass(s, 'AWIN accepts it')

    s = step('update-key', 'Copy the key to Vercel (Production and Preview)')
    if (dryRun) {
      pass(s, `Dry run: would run "vercel env update ${ENV_NAME} production --yes" with the key on standard input`)
    } else {
      const res = await runVercel(['env', 'update', ENV_NAME, 'production', '--yes', '--non-interactive'], { input: key, timeoutMs: UPDATE_TIMEOUT_MS })
      if (res.code !== 0) {
        return finish('failed', `Vercel did not accept the update (${cliProblem(res, [key])}). The key in Vercel is probably unchanged; check again before retrying.`, 1, s)
      }
      const meta = await readVercelMeta()
      if (!meta.ok || !meta.keyUpdatedAt || !(ms(meta.keyUpdatedAt) > ms(before.vercel?.keyUpdatedAt ?? 0))) {
        return finish('failed', `The Vercel CLI reported success, but ${ENV_NAME} still shows its old date (${when(meta.keyUpdatedAt)}). Production was not redeployed.`, 1, s)
      }
      pushed = { keyUpdatedAt: meta.keyUpdatedAt, keyFingerprint: fingerprint(key) }
      pass(s, `Updated ${when(meta.keyUpdatedAt)}`)
    }
  }

  s = step('redeploy', 'Redeploy production so it picks up the key')
  const current = await readVercelMeta()
  const from = current.ok ? current.latestProductionDeploy : null
  if (!from?.url) {
    return finish('failed', `Could not find the current production deployment to rebuild (${current.error ?? 'none listed'}).${pushed ? ' The key WAS updated; redeploy production from Vercel, or press Check now and use the redeploy button.' : ''}`, 1, s)
  }
  if (dryRun) {
    pass(s, `Dry run: would run "vercel redeploy ${from.url} --target production"`)
    return finish('dry-run', 'Dry run finished. Nothing was changed.', 0)
  }
  const res = await runVercel(['redeploy', from.url, '--target', 'production', '--non-interactive'], { timeoutMs: REDEPLOY_TIMEOUT_MS })
  const newUrl = /https:\/\/\S+?\.vercel\.app/.exec(res.stdout ?? '')?.[0] ?? null
  if (res.code !== 0) {
    return finish('failed', `The redeploy did not finish cleanly (${cliProblem(res)}).${newUrl ? ` New deployment: ${newUrl}.` : ''} Check it in Vercel, then press Check now.`, 1, s)
  }
  pass(s, `Rebuilt ${from.commit ? `commit ${from.commit}` : from.url}${newUrl ? ` as ${newUrl}` : ''}`)

  s = step('verify-deploy', 'Confirm the new production deployment is live')
  const after = await readVercelMeta()
  const live = after.ok ? after.latestProductionDeploy : null
  if (!live || !(ms(live.createdAt) > ms(from.createdAt))) {
    return finish('failed', 'Vercel does not list a newer live production deployment yet. Check Vercel, then press Check now.', 1, s)
  }
  pass(s, `Live since ${when(live.createdAt)}`)
  status.lastSuccessfulFix = {
    at: iso(now()),
    action: plan.action,
    deployReadyAt: live.createdAt,
    deployUrl: live.url,
    // A redeploy-only fix carries the founder's own key, which this computer never saw.
    keyUpdatedAt: pushed?.keyUpdatedAt ?? null,
    keyFingerprint: pushed?.keyFingerprint ?? null,
  }
  save(status)

  s = step('recheck', 'Check again')
  const final = await runCheck()
  pass(s, `${final.chip}: ${final.headline}`)
  const did = plan.action === 'redeploy' ? 'Production was redeployed' : 'The key was copied to Vercel and production was redeployed'
  return final.verdict === 'awaiting-confirmation' || final.verdict === 'ok'
    ? finish('done', `${did}. ${final.headline}.`, 0)
    : finish('done', `${did}, but the check now says: ${final.headline}.`, 0)
}

/* ── Lock ──────────────────────────────────────────────────────────────────── */

function acquireLock(path = LOCK, now = Date.now()) {
  try {
    const fd = openSync(path, 'wx')
    writeSync(fd, JSON.stringify({ pid: process.pid, at: iso(now) }))
    closeSync(fd)
    return true
  } catch (err) {
    if (err.code !== 'EEXIST') throw err
    let held
    try { held = JSON.parse(readFileSync(path, 'utf8')) } catch { held = null }
    if (held?.at && now - ms(held.at) > LOCK_STALE_MS) {
      unlinkSync(path)
      return acquireLock(path, now)
    }
    return false
  }
}

function releaseLock(path = LOCK) {
  try { unlinkSync(path) } catch { /* already gone */ }
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  loadEnvLocal()
  if (!dryRun && !acquireLock()) {
    console.error('[awin-key-fix] another AWIN key fix is already running (launch/operations/.awin-key-fix.lock). Nothing was changed.')
    process.exit(2)
  }
  let prisma = null
  try {
    prisma = openPrisma()
    const cli = findVercelCli()
    const runVercel = cli ? makeVercelRunner(cli) : null
    const linkedProject = readLinkedProject()
    const { code } = await runFix({
      runCheck: () => checkAndWrite({ prisma, runVercel, linkedProject }),
      runVercel,
      readVercelMeta: () => readVercel(runVercel, { linkedProject }),
      readKey: () => process.env[ENV_NAME] || null,
      probeKey: key => probeLocalKey(key),
      linkedProject,
      dryRun,
      previous: readJson(FIX_STATUS_JSON)?.lastSuccessfulFix ?? null,
      save: dryRun ? () => {} : st => writeJsonAtomic(FIX_STATUS_JSON, st),
      log: line => console.log(`[awin-key-fix] ${line}`),
    })
    process.exitCode = code
  } catch (err) {
    // Never leave the card saying "running" after a crash.
    const st = dryRun ? null : readJson(FIX_STATUS_JSON)
    if (st?.state === 'running') {
      writeJsonAtomic(FIX_STATUS_JSON, {
        ...st, state: 'failed', finishedAt: new Date().toISOString(),
        message: `Stopped by an unexpected error: ${redact(err?.message ?? String(err), [process.env[ENV_NAME]]).slice(0, 200)}. Press Check now to see where things stand.`,
      })
    }
    throw err
  } finally {
    await prisma?.$disconnect()
    if (!dryRun) releaseLock()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(err => {
    console.error('[awin-key-fix] failed:', redact(err?.message ?? String(err), [process.env[ENV_NAME]]))
    process.exit(1)
  })
}
