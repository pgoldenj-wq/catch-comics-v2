#!/usr/bin/env node
/**
 * test-awin-key.mjs — offline tests for awin-key-check.mjs and awin-key-fix.mjs.
 *
 * No database, no network, no Vercel CLI: every dependency is a fake. The fix
 * tests prove the key reaches the Vercel CLI's standard input and nowhere else
 * (no argv, no log line, no status file), and that every refusal path makes no
 * write at all.
 *
 *   npm run test:awin-key
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  ACTIONS, classifyAttempt, decide, fingerprint, probeLocalKey, productionVerdict, readVercel, redact, runCheck,
} from './awin-key-check.mjs'
import { planFix, runFix } from './awin-key-fix.mjs'

// Made-up keys shaped like the real kind (32 lowercase hex), derived from a
// label so no key-shaped literal sits in tracked source for test:secrets to flag.
const fakeKey = label => createHash('sha256').update(`made-up awin key: ${label}`).digest('hex').slice(0, 32)
const KEY = fakeKey('primary')
const OTHER_KEY = fakeKey('other')
const NOW = Date.parse('2026-12-13T18:00:00Z')
const H = 3_600_000

let passed = 0, failed = 0
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  PASS  ${name}`) }
  catch (err) { failed++; console.log(`  FAIL  ${name}\n        ${String(err?.message ?? err).split('\n').join('\n        ')}`) }
}

/* ── Fixtures ──────────────────────────────────────────────────────────────── */

const RETAILERS = [
  { id: 'w', domain: 'waterstones.com', lastSyncedAt: '2026-12-09T11:10:59Z' },
  { id: 's', domain: 'scholastic.co.uk', lastSyncedAt: '2026-12-09T11:10:19Z' },
  { id: 'l', domain: 'letsbuybooks.com', lastSyncedAt: '2026-12-09T11:10:37Z' },
]
const refusedRow = (retailerId, at) => ({ retailerId, startedAt: at, status: 'error', productsFetched: 0, errorSummary: '[fetch] Feed download failed: HTTP 404 ' })
/** Three retailers refused once a day for five days, newest 13 Dec 00:01. */
const REFUSED_LOGS = [0, 1, 2, 3, 4].flatMap(d => RETAILERS.map((r, i) =>
  refusedRow(r.id, new Date(Date.parse('2026-12-13T00:01:00Z') - d * 24 * H - i * 60_000).toISOString())))
const refusedProduction = () => productionVerdict(RETAILERS, REFUSED_LOGS, NOW)

const vercelMeta = ({ keyUpdatedAt = '2026-07-16T16:50:23Z', deployAt = '2026-12-13T17:30:47Z', url = 'cc-prod-1.vercel.app' } = {}) => ({
  ok: true, project: 'catch-comics-v2', keyPresent: true, keyTargets: ['preview', 'production'], keyUpdatedAt,
  latestProductionDeploy: { createdAt: deployAt, url, commit: '3328832' },
  redeployNeeded: Date.parse(keyUpdatedAt) > Date.parse(deployAt), error: null,
})
const localAccepted = (key = KEY) => ({ state: 'accepted', httpStatus: 200, error: null, fingerprint: fingerprint(key) })

/* ── classifyAttempt ───────────────────────────────────────────────────────── */

console.log('classifyAttempt')
await test('HTTP 404 on download is a refused key', () => {
  assert.deepEqual(classifyAttempt(refusedRow('w', '2026-12-13T00:01:00Z'), {}, NOW), { result: 'rejected', httpStatus: 404 })
})
await test('HTTP 401 and 403 are refusals too', () => {
  for (const code of [401, 403]) {
    assert.equal(classifyAttempt({ status: 'error', errorSummary: `[fetch] Feed download failed: HTTP ${code} Forbidden`, startedAt: '2026-12-13T00:00:00Z' }, {}, NOW).result, 'rejected')
  }
})
await test('HTTP 500 says nothing about the key', () => {
  assert.equal(classifyAttempt({ status: 'error', errorSummary: '[fetch] Feed download failed: HTTP 500 ', startedAt: '2026-11-28T23:01:00Z' }, {}, NOW).result, 'inconclusive')
})
await test('a finished sync, fetched rows or the staleness guard all prove the key works', () => {
  assert.equal(classifyAttempt({ status: 'success', startedAt: '2026-12-13T00:00:00Z' }, {}, NOW).result, 'accepted')
  assert.equal(classifyAttempt({ status: 'running', productsFetched: 12, startedAt: '2026-12-13T17:50:00Z' }, {}, NOW).result, 'accepted')
  assert.equal(classifyAttempt({ status: 'error', errorSummary: '[fetch] feed last built by Awin 9.0 days ago, over the 7-day freshness limit', startedAt: '2026-12-13T00:00:00Z' }, {}, NOW).result, 'accepted')
})
await test('a young running attempt is pending; one still running after 30 minutes got past the key check', () => {
  assert.equal(classifyAttempt({ status: 'running', startedAt: '2026-12-13T17:50:00Z' }, {}, NOW).result, 'pending')
  assert.equal(classifyAttempt({ status: 'running', startedAt: '2026-12-13T16:00:00Z' }, {}, NOW).result, 'accepted')
})
await test('an unrelated error is inconclusive', () => {
  assert.equal(classifyAttempt({ status: 'error', errorSummary: '[upsert] connection reset', startedAt: '2026-12-13T00:00:00Z' }, {}, NOW).result, 'inconclusive')
})

/* ── productionVerdict ─────────────────────────────────────────────────────── */

console.log('productionVerdict')
await test('fifteen refusals across three retailers: refused since the oldest, latest is the newest', () => {
  const p = refusedProduction()
  assert.equal(p.verdict, 'rejected')
  assert.equal(p.httpStatus, 404)
  assert.equal(p.rejectedAttempts, 15)
  assert.equal(p.latestRejectedAt, '2026-12-13T00:01:00.000Z')
  assert.equal(p.rejectedSince, '2026-12-08T23:59:00.000Z')
  assert.equal(p.lastAcceptedAt, null)
  assert.equal(p.confirmBy, '2026-12-14T01:01:00.000Z')
  assert.deepEqual(p.retailers.map(r => r.result), ['rejected', 'rejected', 'rejected'])
})
await test('an AWIN 500 in the middle does not break the run of refusals, and one accepted attempt ends it', () => {
  const logs = [
    refusedRow('w', '2026-12-13T00:01:00Z'),
    { retailerId: 's', startedAt: '2026-12-12T00:01:00Z', status: 'error', productsFetched: 0, errorSummary: '[fetch] Feed download failed: HTTP 500 ' },
    refusedRow('l', '2026-12-11T00:01:00Z'),
    { retailerId: 'w', startedAt: '2026-12-10T00:01:00Z', status: 'success', productsFetched: 3528, errorSummary: null },
    refusedRow('s', '2026-12-09T00:01:00Z'),
  ]
  const p = productionVerdict(RETAILERS, logs, NOW)
  assert.equal(p.verdict, 'rejected')
  assert.equal(p.rejectedAttempts, 2)
  assert.equal(p.rejectedSince, '2026-12-11T00:01:00.000Z')
  assert.equal(p.lastAcceptedAt, '2026-12-10T00:01:00.000Z')
})
await test('the newest decisive attempt wins: an accepted download after refusals is "accepted"', () => {
  const logs = [{ retailerId: 'w', startedAt: '2026-12-13T12:00:00Z', status: 'success', productsFetched: 10 }, ...REFUSED_LOGS]
  assert.equal(productionVerdict(RETAILERS, logs, NOW).verdict, 'accepted')
})
await test('no attempts at all is unknown', () => {
  assert.equal(productionVerdict(RETAILERS, [], NOW).verdict, 'unknown')
})

/* ── decide ────────────────────────────────────────────────────────────────── */

console.log('decide')
await test('today: production refused, local key works, Vercel key from July -> fix-ready with the copy action', () => {
  const d = decide({ production: refusedProduction(), vercel: vercelMeta(), local: localAccepted() })
  assert.equal(d.verdict, 'fix-ready')
  assert.equal(d.action, ACTIONS.update)
  assert.match(d.detail, /HTTP 404 \(15 attempts/)
})
await test('the founder changed the key in Vercel but production was not redeployed -> redeploy-needed', () => {
  const d = decide({ production: refusedProduction(), vercel: vercelMeta({ keyUpdatedAt: '2026-12-13T17:45:00Z' }), local: localAccepted() })
  assert.equal(d.verdict, 'redeploy-needed')
  assert.equal(d.action, ACTIONS.redeploy)
})
await test('key changed and deployed after the last refusal -> awaiting-confirmation, no action', () => {
  const d = decide({ production: refusedProduction(), vercel: vercelMeta({ keyUpdatedAt: '2026-12-13T17:45:00Z', deployAt: '2026-12-13T17:52:00Z' }), local: localAccepted() })
  assert.equal(d.verdict, 'awaiting-confirmation')
  assert.equal(d.action, null)
})
await test('the same key was pushed and production still refused it afterwards -> investigate, no action', () => {
  const lastFix = { keyFingerprint: fingerprint(KEY), keyUpdatedAt: '2026-12-11T10:00:00Z', deployReadyAt: '2026-12-11T10:05:00Z' }
  const d = decide({ production: refusedProduction(), vercel: vercelMeta({ keyUpdatedAt: '2026-12-11T10:00:00Z', deployAt: '2026-12-11T10:05:00Z' }), local: localAccepted(), lastFix })
  assert.equal(d.verdict, 'investigate')
  assert.equal(d.action, null)
})
await test('...but a NEW key on this computer makes the fix worth offering again', () => {
  const lastFix = { keyFingerprint: fingerprint(OTHER_KEY), keyUpdatedAt: '2026-12-11T10:00:00Z', deployReadyAt: '2026-12-11T10:05:00Z' }
  const d = decide({ production: refusedProduction(), vercel: vercelMeta({ keyUpdatedAt: '2026-12-11T10:00:00Z', deployAt: '2026-12-11T10:05:00Z' }), local: localAccepted(), lastFix })
  assert.equal(d.verdict, 'fix-ready')
})
await test('local key refused or missing -> new-key-needed, no action', () => {
  for (const local of [{ state: 'rejected', httpStatus: 404 }, { state: 'missing' }]) {
    const d = decide({ production: refusedProduction(), vercel: vercelMeta(), local })
    assert.equal(d.verdict, 'new-key-needed')
    assert.equal(d.action, null)
  }
})
await test('Vercel unreadable while production is refused -> unknown, never a blind fix', () => {
  const d = decide({ production: refusedProduction(), vercel: { ok: false, error: 'not logged in' }, local: localAccepted() })
  assert.equal(d.verdict, 'unknown')
  assert.equal(d.action, null)
})
await test('production accepted -> ok, no action', () => {
  const production = productionVerdict(RETAILERS, [{ retailerId: 'w', startedAt: '2026-12-13T12:00:00Z', status: 'success', productsFetched: 10 }], NOW)
  const d = decide({ production, vercel: vercelMeta(), local: localAccepted() })
  assert.equal(d.verdict, 'ok')
  assert.equal(d.action, null)
})

/* ── Secrets never leak ────────────────────────────────────────────────────── */

console.log('secrets')
await test('redact removes the key, apikey URL segments and long tokens', () => {
  const s = redact(`GET https://productdata.awin.com/datafeed/list/apikey/${KEY}/ failed; token ${OTHER_KEY}`, [KEY])
  assert.ok(!s.includes(KEY) && !s.includes(OTHER_KEY), s)
})
await test('probeLocalKey: 200 accepted, 404 rejected, and a thrown error never carries the URL', async () => {
  const ok = await probeLocalKey(KEY, async () => ({ ok: true, status: 200, body: { cancel: async () => {} } }))
  assert.equal(ok.state, 'accepted')
  const no = await probeLocalKey(KEY, async () => ({ ok: false, status: 404, body: null }))
  assert.equal(no.state, 'rejected')
  const boom = await probeLocalKey(KEY, async url => { const e = new TypeError(`fetch failed for ${url}`); e.cause = { code: 'ENOTFOUND' }; throw e })
  assert.equal(boom.state, 'error')
  assert.equal(boom.error, 'ENOTFOUND')
  assert.ok(!JSON.stringify(boom).includes(KEY))
  assert.equal((await probeLocalKey(null)).state, 'missing')
})
await test('runCheck output contains no key and no fingerprint', async () => {
  const prisma = {
    retailer: { findMany: async () => RETAILERS.map(r => ({ ...r, syncConfig: { feed_id: '1' } })) },
    syncLog: { findMany: async () => REFUSED_LOGS },
  }
  const runVercel = fakeVercel().run
  const out = await runCheck({ prisma, runVercel, linkedProject: 'catch-comics-v2', localKey: KEY, fetchImpl: async () => ({ ok: true, status: 200 }), now: NOW })
  assert.equal(out.verdict, 'fix-ready')
  const text = JSON.stringify(out)
  assert.ok(!text.includes(KEY), 'key in output')
  assert.ok(!text.includes(fingerprint(KEY)), 'fingerprint in output')
})
await test('readVercel parses names and dates only, and turns a CLI failure into a short redacted reason', async () => {
  const good = await readVercel(fakeVercel().run, { linkedProject: 'catch-comics-v2' })
  assert.equal(good.ok, true)
  assert.equal(good.keyUpdatedAt, '2026-07-16T16:50:23.946Z')
  assert.equal(good.latestProductionDeploy.url, 'cc-prod-2.vercel.app')
  assert.equal(good.redeployNeeded, false)
  const bad = await readVercel(async () => ({ code: 1, stdout: '', stderr: `Error: Not authorized ${OTHER_KEY}` }))
  assert.equal(bad.ok, false)
  assert.ok(!bad.error.includes(OTHER_KEY), bad.error)
})

/* ── The fix ───────────────────────────────────────────────────────────────── */

/**
 * A fake Vercel: records every call; `env update` moves the key's timestamp and
 * `redeploy` adds a newer READY production deployment, like the real thing.
 */
function fakeVercel({ updateCode = 0, updateMovesDate = true, redeployCode = 0 } = {}) {
  const state = {
    keyUpdatedAt: Date.parse('2026-07-16T16:50:23.946Z'),
    deployments: [
      { url: 'cc-prod-1.vercel.app', createdAt: Date.parse('2026-12-11T09:07:34Z'), state: 'READY', target: 'production', meta: { githubCommitSha: '28e397f0' } },
      { url: 'cc-prod-2.vercel.app', createdAt: Date.parse('2026-12-13T17:30:47Z'), state: 'READY', target: 'production', meta: { githubCommitSha: '33288320' } },
    ],
  }
  const calls = []
  const run = async (args, { input = null } = {}) => {
    calls.push({ args, input })
    const [a, b] = args
    if (a === 'env' && b === 'ls') return { code: 0, stdout: JSON.stringify({ envs: [{ key: 'AWIN_DATAFEED_KEY', target: ['preview', 'production'], updatedAt: state.keyUpdatedAt }] }), stderr: '' }
    if (a === 'list') return { code: 0, stdout: JSON.stringify({ deployments: state.deployments }), stderr: '' }
    if (a === 'env' && b === 'update') {
      if (updateCode !== 0) return { code: updateCode, stdout: '', stderr: 'Error: Not authorized' }
      if (updateMovesDate) state.keyUpdatedAt = Date.parse('2026-12-13T18:01:00Z')
      return { code: 0, stdout: '', stderr: 'Updated Environment Variable AWIN_DATAFEED_KEY' }
    }
    if (a === 'redeploy') {
      if (redeployCode !== 0) return { code: redeployCode, stdout: 'https://cc-prod-3.vercel.app', stderr: 'Error: Build failed' }
      state.deployments.push({ url: 'cc-prod-3.vercel.app', createdAt: Date.parse('2026-12-13T18:04:00Z'), state: 'READY', target: 'production', meta: { githubCommitSha: '33288320' } })
      return { code: 0, stdout: 'https://cc-prod-3.vercel.app', stderr: '' }
    }
    return { code: 1, stdout: '', stderr: `unexpected command ${args.join(' ')}` }
  }
  return { run, calls, state, writes: () => calls.filter(c => c.args[0] === 'redeploy' || (c.args[0] === 'env' && c.args[1] === 'update')) }
}

/** Drive runFix with a fake Vercel and a scripted sequence of check verdicts. */
async function fix({ verdicts, vercel = fakeVercel(), linkedProject = 'catch-comics-v2', probe = 'accepted', dryRun = false, key = KEY }) {
  const saved = [], logs = []
  let i = 0
  const result = await runFix({
    runCheck: async () => {
      const verdict = verdicts[Math.min(i++, verdicts.length - 1)]
      return { verdict, chip: verdict, headline: `verdict ${verdict}`, vercel: await readVercel(vercel.run, { linkedProject }) }
    },
    runVercel: vercel.run,
    readVercelMeta: () => readVercel(vercel.run, { linkedProject }),
    readKey: () => key,
    probeKey: async () => ({ state: probe, httpStatus: probe === 'accepted' ? 200 : 404 }),
    linkedProject, dryRun,
    now: (() => { let t = NOW; return () => (t += 1000) })(),
    save: st => saved.push(JSON.stringify(st)),
    log: line => logs.push(line),
  })
  return { ...result, vercel, saved, logs }
}

console.log('runFix')
await test('fix-ready: the key goes to the CLI on standard input only, then production is redeployed and verified', async () => {
  const r = await fix({ verdicts: ['fix-ready', 'awaiting-confirmation'] })
  assert.equal(r.code, 0)
  assert.equal(r.status.state, 'done')
  const update = r.vercel.calls.find(c => c.args[0] === 'env' && c.args[1] === 'update')
  assert.deepEqual(update.args, ['env', 'update', 'AWIN_DATAFEED_KEY', 'production', '--yes', '--non-interactive'])
  assert.equal(update.input, KEY)
  const redeploy = r.vercel.calls.find(c => c.args[0] === 'redeploy')
  assert.deepEqual(redeploy.args, ['redeploy', 'cc-prod-2.vercel.app', '--target', 'production', '--non-interactive'])
  for (const c of r.vercel.calls) assert.ok(!c.args.join(' ').includes(KEY), `key in argv: ${c.args.join(' ')}`)
  for (const c of r.vercel.calls.filter(c => c !== update)) assert.equal(c.input, null, `input sent to ${c.args.join(' ')}`)
  assert.ok(!r.logs.join('\n').includes(KEY), 'key in a log line')
  assert.ok(!r.saved.join('\n').includes(KEY), 'key in the status file')
  assert.equal(r.status.lastSuccessfulFix.keyFingerprint, fingerprint(KEY))
  assert.equal(r.status.lastSuccessfulFix.deployUrl, 'cc-prod-3.vercel.app')
})
await test('redeploy-needed: production is redeployed and the key is not touched', async () => {
  const r = await fix({ verdicts: ['redeploy-needed', 'awaiting-confirmation'] })
  assert.equal(r.code, 0)
  assert.equal(r.vercel.calls.filter(c => c.args[1] === 'update').length, 0)
  assert.equal(r.vercel.calls.filter(c => c.args[0] === 'redeploy').length, 1)
  assert.equal(r.status.lastSuccessfulFix.keyFingerprint, null)
})
await test('every verdict that should not write makes no write at all', async () => {
  for (const [verdict, code, state] of [['ok', 0, 'nothing-to-do'], ['awaiting-confirmation', 0, 'nothing-to-do'], ['new-key-needed', 2, 'refused'], ['investigate', 2, 'refused'], ['unknown', 2, 'refused'], ['checking', 2, 'refused']]) {
    const r = await fix({ verdicts: [verdict] })
    assert.equal(r.code, code, verdict)
    assert.equal(r.status.state, state, verdict)
    assert.equal(r.vercel.writes().length, 0, `${verdict} wrote`)
  }
})
await test('a checkout linked to another project is refused before any write', async () => {
  const r = await fix({ verdicts: ['fix-ready'], linkedProject: 'some-other-project' })
  assert.equal(r.code, 2)
  assert.equal(r.vercel.writes().length, 0)
})
await test('if AWIN stops accepting the local key just before the copy, nothing is written', async () => {
  const r = await fix({ verdicts: ['fix-ready'], probe: 'rejected' })
  assert.equal(r.code, 2)
  assert.equal(r.vercel.writes().length, 0)
})
await test('a dry run plans both steps and writes nothing', async () => {
  const r = await fix({ verdicts: ['fix-ready'], dryRun: true })
  assert.equal(r.code, 0)
  assert.equal(r.status.state, 'dry-run')
  assert.equal(r.vercel.writes().length, 0)
})
await test('a failed key update stops before the redeploy', async () => {
  const r = await fix({ verdicts: ['fix-ready'], vercel: fakeVercel({ updateCode: 1 }) })
  assert.equal(r.code, 1)
  assert.equal(r.vercel.calls.filter(c => c.args[0] === 'redeploy').length, 0)
})
await test('an update the CLI calls a success but which did not move the date stops before the redeploy', async () => {
  const r = await fix({ verdicts: ['fix-ready'], vercel: fakeVercel({ updateMovesDate: false }) })
  assert.equal(r.code, 1)
  assert.equal(r.vercel.calls.filter(c => c.args[0] === 'redeploy').length, 0)
})
await test('a failed redeploy is reported as failed, not done', async () => {
  const r = await fix({ verdicts: ['redeploy-needed'], vercel: fakeVercel({ redeployCode: 1 }) })
  assert.equal(r.code, 1)
  assert.equal(r.status.state, 'failed')
  assert.equal(r.status.lastSuccessfulFix, null)
})
await test('planFix: only fix-ready and redeploy-needed lead to a write', () => {
  const writes = ['ok', 'fix-ready', 'redeploy-needed', 'awaiting-confirmation', 'new-key-needed', 'investigate', 'checking', 'unknown']
    .filter(v => !['none', 'refuse'].includes(planFix({ verdict: v, headline: '' }).action))
  assert.deepEqual(writes, ['fix-ready', 'redeploy-needed'])
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
