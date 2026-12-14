/**
 * incident-routes.mjs — the bridge's /incidents endpoints, kept out of
 * browser-trust-bridge.mjs so they can be tested without opening a port.
 *
 *   GET  /incidents          the inbox, the coverage table and a CSRF token
 *   POST /incidents/sync     ask for a sync (rate-limited, single-flight)
 *   POST /incidents/ack      { id } — "I have seen this"; never resolves
 *   POST /incidents/send     { id } — one visible Claude Code repair session
 *   POST /incidents/prompt   { id } — the same instruction as text, to copy
 *
 * TRUST
 *   - Loopback only: the Host header must be this bridge on 127.0.0.1 or
 *     localhost (DNS rebinding), and the Origin must be Command Centre's.
 *   - Every POST carries the per-process token from GET /incidents in an
 *     X-CC-CSRF header, and a JSON body, so it is always preflighted.
 *   - The body may carry exactly one thing: an incident id in the server's own
 *     format, which selects a record the SERVER built. No command, path,
 *     prompt, environment or evidence is ever accepted from the page.
 *   - Send refuses unless Claude Code is signed in with the founder's Claude
 *     subscription, no API key is in the bridge's environment, the included
 *     usage is not exhausted, and the incident's source was read recently.
 *     A refusal offers the copy fallback, which is never counted as sent.
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  INCIDENT_EXTRA_SCRIPTS, INCIDENT_ID_RE, REPAIR_TEMPLATES, acknowledge, buildEvidence, evidenceMarkdown,
  incidentInstructions, linkedTo, orderIncidents, sanitizeText,
} from './incident-model.mjs'
import { allSourcesRead, buildCoverage } from './incident-collector.mjs'

export const DEFAULT_HOSTS = ['127.0.0.1:8319', 'localhost:8319']
const USAGE_FRESH_MS = 6 * 3600_000
export const USAGE_BLOCK_PCT = 95

/** Included-usage reading written by the Claude Code status line. Null when
 *  there is none: unknown is shown as unknown, never as headroom. */
export const defaultUsage = repoRoot => () => {
  const p = join(repoRoot, 'launch', 'operations', 'claude-usage-latest.json')
  if (!existsSync(p)) return null
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'))
    const win = w => (w && Number.isFinite(w.used_percentage) ? { usedPct: w.used_percentage, resetsAt: w.resets_at ?? null } : null)
    return { capturedAt: j.capturedAt ?? null, fiveHour: win(j.five_hour), week: win(j.seven_day) }
  } catch { return null }
}

const RUN_STATE = {
  packaging: 'preparing', packaged: 'preparing', launching: 'preparing', running: 'launched',
  completed: 'reported-back', failed: 'failed', blocked: 'blocked', stale: 'blocked',
}
export const packageIdFor = inc => `incident-${inc.id.slice(4)}-g${Math.max(0, Number(inc.generation) || 0)}`

function safeEq(a, b) {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''))
  return x.length === y.length && timingSafeEqual(x, y)
}

export function createIncidentRoutes({
  collector, runner, readinessFn, usageFn = () => null, env = process.env,
  allowedOrigins, allowedHosts = DEFAULT_HOSTS, verifyScripts = [], now = () => Date.now(),
}) {
  const csrf = randomBytes(24).toString('hex')
  const sending = new Set()

  /** Every reason the subscription route might not be the one that pays. */
  function claudeGate({ fresh = false } = {}) {
    let r
    try { r = readinessFn({ fresh }) } catch (err) { return { ok: false, state: 'unknown', reason: `Could not check Claude Code (${sanitizeText(err.message, 120)}).` } }
    const usage = (() => { try { return usageFn() } catch { return null } })()
    const base = { plan: r?.auth?.plan ?? null, method: r?.auth?.method ?? null, usage }
    if (!r || r.state !== 'connected') {
      const why = {
        'signin-required': 'Claude Code is signed out on this computer. Use “Sign in to Claude” in the Claude section, then send again.',
        'not-installed': 'Claude Code is not installed on this computer.',
        'repo-unavailable': 'The repository could not be opened for a repair.',
      }[r?.state] ?? 'Claude Code could not be checked.'
      return { ...base, ok: false, state: r?.state ?? 'unknown', reason: why }
    }
    if (r.auth?.method !== 'claude.ai') {
      return { ...base, ok: false, state: 'paid-route', reason: 'Claude Code is not signed in with your Claude subscription, so a session could bill API credit. Sending is refused.' }
    }
    if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) {
      return { ...base, ok: false, state: 'paid-route', reason: 'An Anthropic API key is set where Command Centre runs, and a session would bill it instead of your subscription. Sending is refused.' }
    }
    if (usage?.capturedAt && now() - Date.parse(usage.capturedAt) <= USAGE_FRESH_MS) {
      const hot = [['5-hour', usage.fiveHour], ['weekly', usage.week]]
        .find(([, w]) => w && w.usedPct >= USAGE_BLOCK_PCT && (!w.resetsAt || Date.parse(w.resetsAt) > now()))
      if (hot) {
        return { ...base, ok: false, state: 'quota', reason: `Your Claude plan's ${hot[0]} included usage is ${Math.round(hot[1].usedPct)}% used. Sending is refused rather than risk extra usage; copy the prompt and run it after the reset.` }
      }
    }
    return { ...base, ok: true, state: 'connected', reason: null }
  }

  function runsByPackage() {
    const m = new Map()
    for (const r of runner.list()) if (r.kind === 'incident') m.set(r.reviewId, r)
    return m
  }

  function repairView(inc, runs, sourceState) {
    const rec = runs.get(packageIdFor(inc))
    const older = [...runs.values()].filter(r => r.incidentId === inc.id && r.reviewId !== packageIdFor(inc))
      .sort((a, b) => String(b.submittedAt).localeCompare(String(a.submittedAt)))[0]
    if (!rec) {
      if (inc.status === 'resolved') return { state: 'not-needed', label: 'Recovered — no repair needed', previous: older ? older.reviewId : null }
      if (!['live', 'delayed'].includes(sourceState)) {
        return { state: 'awaiting-evidence', label: 'Awaiting evidence — its source has not been read recently', previous: older ? older.reviewId : null }
      }
      return { state: 'idle', label: null, previous: older ? older.reviewId : null }
    }
    let state = RUN_STATE[rec.state] ?? 'failed'
    let label = {
      preparing: 'Preparing the repair package…', launched: 'Claude Code is open and working — this is not a fix yet',
      failed: rec.reason ?? 'The repair failed', blocked: rec.reason ?? 'Not launched',
    }[state] ?? null
    if (state === 'reported-back') {
      const recoveredAfter = inc.status === 'resolved' && inc.recovery?.observedAt && rec.launchedAt
        && Date.parse(inc.recovery.observedAt) > Date.parse(rec.launchedAt)
      if (recoveredAfter) { state = 'verified'; label = 'Recovered after the repair — confirmed by its source' }
      else { state = 'awaiting-evidence'; label = 'Claude reported back. Stays open until its source shows a recovery.' }
    }
    return {
      state, label: label ? sanitizeText(label, 300) : null, packageId: rec.reviewId, attempts: rec.attempts,
      submittedAt: rec.submittedAt, launchedAt: rec.launchedAt, finishedAt: rec.finishedAt,
      branch: rec.branch, outcome: rec.report?.outcome ?? null, retryable: ['failed', 'blocked'].includes(state),
    }
  }

  function card(inc, runs, coverage) {
    const l = inc.latest ?? {}
    const t = REPAIR_TEMPLATES[inc.klass] ?? {}
    const sourceRow = coverage.find(r => r.key === sourceKey(inc.source))
    const sourceState = sourceRow?.state ?? 'never'
    return {
      id: inc.id, title: inc.title, klass: inc.klass, severity: inc.severity, status: inc.status,
      environment: inc.environment, component: inc.component, source: inc.source, sourceState,
      firstSeenAt: inc.firstSeenAt, firstFailureAt: inc.firstFailureAt, lastFailureAt: inc.lastFailureAt,
      lastObservedAt: inc.lastObservedAt, failures: inc.failures, reopened: inc.reopened, generation: inc.generation,
      ack: inc.ack ? { at: inc.ack.at } : null, resolvedAt: inc.resolvedAt,
      recovery: inc.recovery ? { at: inc.recovery.at, url: inc.recovery.url ?? null, observedAt: inc.recovery.observedAt } : null,
      latest: {
        sha: l.sha ? String(l.sha).slice(0, 12) : null, branch: l.branch ?? null, attempt: l.attempt ?? null, url: l.url ?? null,
        workflow: l.workflow ?? null, job: l.job ?? null, step: l.step ?? null, conclusion: l.conclusion ?? null,
        eventAt: l.eventAt ?? null, noLogs: !!l.noLogs, knownCause: l.knownCause ?? null,
        evidence: (l.evidence ?? []).slice(0, 8), note: l.note ?? null,
      },
      linked: linkedTo(collector.state, inc.id).map(x => ({
        id: x.id, title: x.title, status: x.status, failures: x.failures, lastFailureAt: x.lastFailureAt, url: x.latest?.url ?? null,
      })),
      expected: t.expected ?? null, success: t.success ?? null, probe: t.probe ?? null,
      repair: repairView(inc, runs, sourceState),
    }
  }

  function view() {
    const snap = collector.snapshot()
    const coverage = buildCoverage(snap, now())
    const runs = runsByPackage()
    const roots = orderIncidents(Object.values(collector.state.incidents).filter(i => !i.sharedWith))
    const unresolved = roots.filter(i => i.status !== 'resolved')
    const gate = claudeGate({ fresh: false })
    return {
      csrf, revision: snap.revision, lastSyncAt: snap.lastSyncAt, syncing: snap.syncing, integrity: snap.integrity,
      generatedAt: new Date(now()).toISOString(),
      incidents: unresolved.map(i => card(i, runs, coverage)),
      resolved: roots.filter(i => i.status === 'resolved')
        .sort((a, b) => String(b.resolvedAt).localeCompare(String(a.resolvedAt))).slice(0, 8).map(i => card(i, runs, coverage)),
      counts: {
        open: unresolved.filter(i => i.status === 'open').length,
        acknowledged: unresolved.filter(i => i.status === 'acknowledged').length,
        urgent: unresolved.filter(i => i.severity === 'urgent').length,
        linked: Object.values(collector.state.incidents).filter(i => i.sharedWith).length,
      },
      coverage, allRead: allSourcesRead(coverage),
      github: snap.cursors,
      claude: { ok: gate.ok, state: gate.state, reason: gate.reason, plan: gate.plan, usage: gate.usage },
    }
  }

  const idFrom = body => {
    const id = typeof body?.id === 'string' ? body.id : ''
    const extra = Object.keys(body ?? {}).filter(k => k !== 'id')
    if (!INCIDENT_ID_RE.test(id) || extra.length) return null
    return id
  }

  function promptFor(inc) {
    const ev = buildEvidence(inc, { generatedAt: new Date(now()).toISOString(), sourceSync: collector.state.lastSyncAt ?? null,
      linked: linkedTo(collector.state, inc.id) })
    return { ev, md: evidenceMarkdown(ev) }
  }

  async function send(id) {
    const inc = collector.incident(id)
    if (!inc) return [404, { error: 'unknown incident' }]
    if (inc.sharedWith) return [409, { state: 'linked', error: 'This failure is linked to another card. Send that card instead.', root: inc.sharedWith }]
    if (inc.status === 'resolved') return [409, { state: 'not-needed', error: 'Already recovered — nothing to repair.' }]
    const runs = runsByPackage()
    const existing = runs.get(packageIdFor(inc))
    if (sending.has(id) || (existing && !['failed', 'blocked', 'stale'].includes(existing.state) && existing.state !== 'completed')) {
      // A second press while the first is still in hand: the same session, never a second one.
      return [200, { duplicate: true, repair: repairView(inc, runs, 'live') }]
    }
    const coverage = buildCoverage(collector.snapshot(), now())
    const srcState = coverage.find(r => r.key === sourceKey(inc.source))?.state ?? 'never'
    if (!['live', 'delayed'].includes(srcState)) {
      return [409, { state: 'awaiting-evidence', error: 'Its source has not been read recently. Sync first, so the repair starts from current evidence.', copyAvailable: true }]
    }
    const gate = claudeGate({ fresh: true })
    if (!gate.ok) return [409, { state: 'blocked', error: gate.reason, gate: gate.state, copyAvailable: true }]
    sending.add(id)
    try {
      const { ev, md } = promptFor(inc)
      const rec = runner.submitIncident({ incident: inc, evidence: ev, evidenceMd: md })
      inc.repair = { packageId: rec.reviewId, sentAt: new Date(now()).toISOString(), generation: inc.generation }
      collector.persist()
      return [rec.state === 'failed' ? 500 : 202, { duplicate: !!rec.duplicate, repair: repairView(inc, runsByPackage(), srcState) }]
    } catch (err) {
      return [400, { state: 'failed', error: sanitizeText(err.message, 300) }]
    } finally { sending.delete(id) }
  }

  return {
    csrf,
    claudeGate,
    view,
    handles: path => path === '/incidents' || path.startsWith('/incidents/'),
    /** Returns [status, body]. The bridge sends it with its own CORS headers. */
    async handle(req, path, readJsonBody) {
      const host = String(req.headers.host ?? '').toLowerCase()
      if (!allowedHosts.includes(host)) return [403, { error: 'host not allowed' }]
      const origin = req.headers.origin
      if (!origin || !allowedOrigins.has(origin)) return [403, { error: 'origin not allowed' }]

      if (req.method === 'GET' && path === '/incidents') {
        collector.maybeSync()
        return [200, view()]
      }
      if (req.method !== 'POST') return [405, { error: 'method not allowed' }]
      if (!safeEq(req.headers['x-cc-csrf'], csrf)) return [403, { error: 'missing or stale page token — reload Command Centre' }]
      if (!/^application\/json\b/i.test(String(req.headers['content-type'] ?? ''))) return [415, { error: 'JSON only' }]
      let body
      try { body = await readJsonBody(req) } catch { return [400, { error: 'body was not valid JSON' }] }

      if (path === '/incidents/sync') {
        if (body && Object.keys(body).length) return [400, { error: 'this action takes no parameters' }]
        const started = collector.maybeSync()
        return [202, { started, syncing: !!collector.inflight }]
      }
      const id = idFrom(body)
      if (!id) return [400, { error: 'expected exactly { id } in the inbox\'s own format' }]
      if (path === '/incidents/ack') {
        const r = acknowledge(collector.state, id, new Date(now()).toISOString())
        if (!r.ok) return [409, { error: r.reason }]
        collector.persist()
        return [200, { ok: true, status: r.incident.status }]
      }
      if (path === '/incidents/send') return send(id)
      if (path === '/incidents/prompt') {
        const inc = collector.incident(id)
        if (!inc) return [404, { error: 'unknown incident' }]
        const { md } = promptFor(inc)
        const prompt = incidentInstructions(inc, { verifyScripts, extraScripts: [...INCIDENT_EXTRA_SCRIPTS], inlineEvidence: md })
        return [200, { prompt, counted: false }]
      }
      return [404, { error: 'not found' }]
    },
  }
}

/** Which coverage row speaks for an incident's source. */
function sourceKey(source) {
  return { 'github-actions': 'github-actions', schedule: 'schedule', vercel: 'vercel', 'cost-guard': 'cost-guard',
    'browser-trust': 'browser-trust', 'awin-key': 'awin-key', 'retailer-health': 'retailer-health', 'launch-smoke': 'launch-smoke' }[source] ?? source
}
