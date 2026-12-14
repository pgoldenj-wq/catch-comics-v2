/**
 * scripts/test-kv-quota-fixture.ts — what the site does when Upstash refuses
 * commands.
 *
 * Run: npm run test:kv-quota
 *
 * Starts a local stand-in for the Upstash REST API that answers the way
 * production did from 16:22 UTC on 7 Dec 2026, when the free plan's monthly
 * quota ran out:
 *
 *   ERR max requests limit exceeded. Limit: 500000, Usage: 500000
 *
 * and points KV_REST_API_URL at it. Two modes: every command refused, and
 * reads answered but writes refused (what Cost Guard run #1019 saw). Nothing
 * leaves 127.0.0.1: no real KV, no provider API, no ComicVine.
 */

import { createHmac } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const QUOTA_ERROR =
  'ERR max requests limit exceeded. Limit: 500000, Usage: 500000. ' +
  'See https://upstash.com/docs/redis/troubleshooting/max_requests_limit'

// No real provider may be called: strip every credential the collectors read.
for (const k of [
  'NEON_API_KEY', 'NEON_ORG_ID', 'GITHUB_BILLING_TOKEN', 'COSTGUARD_GITHUB_USER',
  'CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'COMIC_VINE_API_KEY',
  'RATE_LIMIT_DISABLED',
]) delete process.env[k]
const WEBHOOK_SECRET = 'fixture-signing-secret-not-a-credential'
process.env.COSTGUARD_WEBHOOK_SECRET = WEBHOOK_SECRET
process.env.COSTGUARD_CRON_SECRET = 'fixture-cron-secret-not-a-credential'
const workDir = mkdtempSync(join(tmpdir(), 'kv-quota-fixture-'))
process.chdir(workDir)

// ── The stand-in ─────────────────────────────────────────────────────────────

let mode: 'refuse-all' | 'refuse-writes' = 'refuse-all'
/** Every command the app sent, lower-cased name only. */
const seen: string[] = []

const server = createServer((req, res) => {
  let raw = ''
  req.on('data', chunk => { raw += chunk })
  req.on('end', () => {
    const isPipeline = (req.url ?? '').startsWith('/pipeline') || (req.url ?? '').startsWith('/multi-exec')
    let commands: unknown[][] = []
    try {
      const parsed = JSON.parse(raw || '[]')
      commands = isPipeline ? parsed : [parsed]
    } catch { /* malformed: answer as refused */ }
    const answers = commands.map(cmd => {
      const name = String(cmd?.[0] ?? '').toLowerCase()
      seen.push(name)
      if (mode === 'refuse-writes' && name === 'get') return { result: null }
      return { error: QUOTA_ERROR }
    })
    res.setHeader('content-type', 'application/json')
    if (isPipeline) {
      res.writeHead(200)
      res.end(JSON.stringify(answers))
      return
    }
    const one = answers[0] ?? { error: QUOTA_ERROR }
    res.writeHead('error' in one ? 400 : 200)
    res.end(JSON.stringify(one))
  })
})

let pass = 0
let fail = 0
function ok(name: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(` ✓ ${name}`) }
  else { fail++; console.error(` ✗ ${name}${detail ? ` — ${detail}` : ''}`) }
}
const writesSeen = () => seen.filter(c => c !== 'get').length

async function main() {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  process.env.KV_REST_API_URL = `http://127.0.0.1:${port}`
  process.env.KV_REST_API_TOKEN = 'fixture-token-not-a-credential'

  // Imported only now, so every module sees the stand-in as its KV.
  const { NextRequest } = await import('next/server')
  const { rateLimit } = await import('../lib/security/rateLimit')
  const { cvGet, cvSet } = await import('../lib/comicvine')
  const store = await import('../lib/costguard/store')
  const { runCollection } = await import('../lib/costguard/collect')
  const collectRoute = await import('../app/api/costguard/collect/route')
  const webhookRoute = await import('../app/api/costguard/vercel-webhook/route')

  console.log('\nUpstash quota exhausted: every command refused\n──────────────────────────────────────────────')

  // ── Rate limiter: protection without spending a command ───────────────────
  {
    seen.length = 0
    let refused = 0
    for (let i = 0; i < 25; i++) {
      const r = await rateLimit({ identifier: 'comic-search:203.0.113.7', limit: 20, windowSec: 60 })
      if (!r.ok) refused++
    }
    ok('rate limiter sends no command to Upstash', seen.length === 0, `${seen.length} commands`)
    ok('rate limiter still refuses requests 21–25 in one window', refused === 5, `${refused} refused`)
    const nextWindow = await rateLimit({
      identifier: 'comic-search:203.0.113.7', limit: 20, windowSec: 60, nowMs: Date.now() + 61_000,
    })
    ok('the next window starts fresh', nextWindow.ok)
    const otherIp = await rateLimit({ identifier: 'comic-search:198.51.100.9', limit: 20, windowSec: 60 })
    ok('another caller is unaffected', otherIp.ok)
  }

  // ── ComicVine cache: one failing round trip, then memory ──────────────────
  {
    seen.length = 0
    const first = await cvGet('search', 'cv-search-vol:fixture title')
    const afterFirst = seen.length
    ok('a refused cache read falls back to memory (miss, no throw)', first === null)
    ok('only that first read reached Upstash', afterFirst === 1, `${afterFirst} commands`)
    for (let i = 0; i < 50; i++) await cvGet('search', `cv-search-vol:fixture ${i}`)
    await cvSet('search', 'cv-search-vol:fixture title', { volumeId: '42', name: 'Fixture', startYear: 2020, publisher: 'Test' })
    ok('the breaker keeps the next 51 reads and writes off Upstash', seen.length === afterFirst,
      `${seen.length - afterFirst} extra commands`)
    const back = await cvGet<{ volumeId: string }>('search', 'cv-search-vol:fixture title')
    ok('results are still cached (in memory) while KV is out', back?.volumeId === '42')
  }

  // ── Cost Guard store: never overwrite history it could not read ───────────
  {
    seen.length = 0
    const snap = {
      at: new Date().toISOString(), monthKey: '2026-12', providers: [],
      totalVariableMtdUsd: 0, totalFixedUsd: 0,
    }
    const appended = await store.appendSnapshot(snap)
    ok('appendSnapshot keeps this cycle\'s snapshot for evaluation', appended.snapshots.length === 1 &&
      appended.snapshots[0].at === snap.at)
    ok('appendSnapshot reports it was not saved', appended.stored === false)
    const isNew = await store.appendEvent(
      { at: new Date().toISOString(), kind: 'anomaly', provider: 'global', dedupeKey: 'fixture', message: 'fixture' },
      3_600_000,
    )
    ok('an event that cannot be de-duplicated still counts as new (alert not lost)', isNew === true)
    await store.markDeliveryProcessed('id:fixture')
    ok('no write follows a refused read (month history, events, ledger intact)', writesSeen() === 0,
      seen.join(','))
  }

  // ── Collection with the store refusing everything ─────────────────────────
  {
    seen.length = 0
    const r = await runCollection(new Date())
    const vercel = r.readings.find(x => x.provider === 'vercel')
    ok('Vercel spend is unknown, not $0, when its report is unreadable',
      vercel?.status === 'failed' && vercel.variableMtdUsd === null, JSON.stringify(vercel))
    ok('the store is reported unhealthy and the snapshot unsaved', !r.store.healthy && !r.store.snapshotSaved)
    ok('never GREEN while the store is down', r.state.state !== 'GREEN', r.state.state)
    ok('the reasons name the store', r.state.reasons.some(x => x.includes('store unavailable')))
    ok('state is not written over a state that could not be read', !seen.includes('set'), seen.join(','))
    ok('providers without credentials are unknown, never fresh',
      r.readings.filter(x => x.provider !== 'vercel').every(x => x.status === 'unconfigured' && x.measuredAt === null))
  }

  // ── Spend webhook: no false acknowledgement ───────────────────────────────
  {
    const body = JSON.stringify({
      id: 'evt_fixture_75', type: 'budget.threshold.reached',
      payload: { budgetAmount: 25, currentSpend: 18.75, percentage: 75 },
    })
    const sig = createHmac('sha1', WEBHOOK_SECRET).update(body, 'utf8').digest('hex')
    seen.length = 0
    const res = await webhookRoute.POST(new NextRequest('https://www.catchcomics.com/api/costguard/vercel-webhook', {
      method: 'POST', body, headers: { 'content-type': 'application/json', 'x-vercel-signature': sig },
    }))
    ok('a spend report the store refused is answered 503, not 200', res.status === 503, `got ${res.status}`)
    // Only the memo write is attempted; the unread state is never overwritten.
    ok('…and no state is written over an unread one', seen.filter(c => c === 'set').length === 1, seen.join(','))
  }

  console.log('\nUpstash answering reads, refusing writes (Cost Guard run #1019)\n────────────────────────────────────────────────────────────────')
  mode = 'refuse-writes'

  {
    seen.length = 0
    const r = await runCollection(new Date())
    const vercel = r.readings.find(x => x.provider === 'vercel')
    // The memo READ works here, but a Spend Management report sent now would
    // be refused (the 503 above), so "no report on file" is not $0. Neon and
    // Cloudflare are measured from their own APIs and would stay fresh; they
    // have no credentials in this fixture.
    ok('Vercel is unknown, not $0, while the store refuses the writes its spend reports need',
      vercel?.status === 'failed' && vercel.variableMtdUsd === null && vercel.measuredAt === null,
      JSON.stringify(vercel))
    ok('…and its note says why', /refusing writes/.test(vercel?.note ?? '') && /unknown/i.test(vercel?.note ?? ''),
      vercel?.note)
    ok('…and the state does not count it as fresh',
      !r.state.perProvider.some(p => p.provider === 'vercel' && p.fresh) &&
      r.state.staleProviders.includes('vercel'))
    ok('the snapshot is reported unsaved', r.store.snapshotSaved === false && !r.store.healthy)
    ok('never GREEN while writes are refused', r.state.state !== 'GREEN', r.state.state)
  }

  {
    const res = await collectRoute.POST(new NextRequest('https://www.catchcomics.com/api/costguard/collect', {
      method: 'POST', headers: { authorization: `Bearer ${process.env.COSTGUARD_CRON_SECRET}` },
    }))
    const j = await res.json() as {
      freshProviders: string[]; unknownProviders: string[]; measuredAt: string
      readings: Array<{ provider: string; status: string; measuredAt: string | null }>
      store: { healthy: boolean; snapshotSaved: boolean; failures: number; firstFailure: string | null }
    }
    ok('collect route answers 200', res.status === 200, `got ${res.status}`)
    ok('response does not call Vercel fresh while writes are refused', !j.freshProviders.includes('vercel'),
      JSON.stringify(j.freshProviders))
    ok('response names the unknown providers, Vercel included',
      ['neon', 'vercel', 'github', 'cloudflare'].every(p => j.unknownProviders.includes(p)), JSON.stringify(j.unknownProviders))
    ok('response says when it was measured', typeof j.measuredAt === 'string' &&
      j.readings.find(x => x.provider === 'vercel')?.measuredAt === null)
    ok('response reports the refused store', j.store.healthy === false && j.store.snapshotSaved === false &&
      /max requests limit/.test(j.store.firstFailure ?? ''), JSON.stringify(j.store))
    ok('response does not echo stored values', !(j.store.firstFailure ?? '').includes('command was'))
  }

  console.log(`\n${pass} passed · ${fail} failed`)
  if (fail > 0) process.exitCode = 1
}

main()
  .catch(err => { console.error('test-kv-quota-fixture crashed:', err); process.exitCode = 1 })
  .finally(() => {
    server.close()
    try { rmSync(workDir, { recursive: true, force: true }) } catch { /* Windows lock */ }
  })
