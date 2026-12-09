#!/usr/bin/env node
/**
 * Tests for scripts/costguard-ledger.mjs — run with `npm run test:costguard-ledger`.
 * Zero dependencies, no network.
 */
import assert from 'node:assert/strict'
import { updateLedger } from './costguard-ledger.mjs'

let passed = 0
function check(name, fn) {
  fn()
  passed++
  console.log(`  ok  ${name}`)
}

const H = 3_600_000
const t0 = new Date('2026-12-09T10:20:00Z')
const at = h => new Date(t0.getTime() + h * H)
const seed = { github: { lastFreshAt: '2026-11-04T21:53:01Z', lastFreshMtdUsd: null, source: 'run #886' } }
const reading = (provider, status, when, usd = 1.5, extra = {}) =>
  ({ provider, status, measuredAt: when.toISOString(), lastFreshAt: null, variableMtdUsd: status === 'fresh' ? usd : null, ...extra })
const resp = (when, overrides = {}) => ({
  state: 'AMBER',
  readings: [
    reading('neon', 'fresh', when, 9.03),
    reading('vercel', 'fresh', when, 0),
    reading('github', 'failed', when, null, { note: 'GitHub billing API HTTP 401' }),
    reading('cloudflare', 'fresh', when, 0),
    ...(overrides.readings ?? []),
  ].filter((r, i, all) => all.findLastIndex(x => x.provider === r.provider) === i),
})

console.log('Cost Guard ledger')

let r1
check('first run: fresh providers recorded, long-unknown GitHub alerts with its seeded last reading', () => {
  r1 = updateLedger(null, { response: resp(t0), httpCode: '200', now: t0, seed, run: '1023' })
  assert.equal(r1.ledger.providers.neon.lastFreshAt, t0.toISOString())
  assert.equal(r1.ledger.providers.neon.lastFreshMtdUsd, 9.03)
  assert.equal(r1.ledger.providers.neon.lastFreshSource, 'run 1023')
  assert.equal(r1.ledger.providers.github.lastFreshAt, '2026-11-04T21:53:01Z')
  assert.equal(r1.alert, true)
  const err = r1.notes.find(n => n.level === 'error')
  assert.match(err.text, /github spend UNKNOWN \(failed\) — GitHub billing API HTTP 401/)
  assert.match(err.text, /2026-11-04T21:53:01Z \(35 days ago/)
  assert.match(r1.table, /\| github \| \*\*failed\*\* \| 2026-11-04T21:53:01Z \| 35 days \|/)
  assert.deepEqual(r1.unknown, ['github (35 days)'])
})

let r2
check('next run an hour later: still visible as a warning, but no second email', () => {
  r2 = updateLedger(r1.ledger, { response: resp(at(1)), httpCode: '200', now: at(1), seed })
  assert.equal(r2.alert, false)
  assert.ok(r2.notes.some(n => n.level === 'warning' && /github spend unknown this run/.test(n.text)))
  assert.ok(!r2.notes.some(n => /did not run|was .* ago/.test(n.text)), 'a 1 h gap is normal')
})

check('reminders are weekly, not daily: twice-daily runs stay quiet for 7 days, then one email', () => {
  let l = r2.ledger
  const emailedAt = []
  for (let h = 13; h <= 181; h += 12) {
    const r = updateLedger(l, { response: resp(at(h)), httpCode: '200', now: at(h), seed })
    if (r.alert) {
      emailedAt.push(h)
      assert.ok(r.notes.some(n => n.level === 'error' && /github spend UNKNOWN/.test(n.text)))
    } else {
      assert.ok(r.notes.some(n => n.level === 'warning' && /github spend unknown this run/.test(n.text)), 'still visible every run')
    }
    l = r.ledger
  }
  assert.deepEqual(emailedAt, [169], 'first reminder one week after the first email')
})

check('recovery: a fresh reading clears the unknown state and the alert clock', () => {
  const fresh = resp(at(2), { readings: [reading('github', 'fresh', at(2), 0)] })
  const r = updateLedger(r2.ledger, { response: fresh, httpCode: '200', now: at(2), seed })
  assert.equal(r.alert, false)
  assert.equal(r.ledger.providers.github.lastFreshAt, at(2).toISOString())
  assert.equal(r.ledger.providers.github.unknownSince, null)
  assert.equal(r.ledger.providers.github.lastAlertAt, null)
  assert.deepEqual(r.unknown, [])
})

check('collection failed: nothing overwritten, every provider shown as not collected', () => {
  const r = updateLedger(r2.ledger, { response: null, httpCode: '', now: at(2), seed })
  assert.equal(r.ledger.providers.neon.lastFreshAt, at(1).toISOString(), 'last good reading kept')
  assert.equal(r.ledger.providers.neon.lastStatus, 'not collected')
  assert.equal(r.ledger.lastCollectionAt, at(1).toISOString())
  assert.equal(r.alert, false, 'neon was fresh an hour ago — warn, do not email yet')
  assert.ok(r.notes.some(n => n.level === 'warning' && /neon spend unknown this run \(not collected\)/.test(n.text)))
})

check('collection failing for over a day: emails about every provider it can no longer see', () => {
  let l = r2.ledger
  for (const h of [6, 12, 18]) l = updateLedger(l, { response: null, httpCode: '503', now: at(h), seed }).ledger
  const r = updateLedger(l, { response: null, httpCode: '503', now: at(26), seed })
  assert.equal(r.alert, true)
  for (const p of ['neon', 'vercel', 'cloudflare']) {
    assert.ok(r.notes.some(n => n.level === 'error' && n.text.startsWith(`${p} spend UNKNOWN (not collected)`)), p)
  }
})

check('schedule gap over 24 h fails once; the next run does not repeat it', () => {
  const r = updateLedger(r1.ledger, { response: resp(at(30)), httpCode: '200', now: at(30), seed })
  assert.equal(r.alert, true)
  assert.ok(r.notes.some(n => n.level === 'error' && /did not run for 30 h/.test(n.text)))
  const again = updateLedger(r.ledger, { response: resp(at(31)), httpCode: '200', now: at(31), seed })
  assert.ok(!again.notes.some(n => /did not run/.test(n.text)))
})

check('schedule gap of a few hours is a warning only', () => {
  const r = updateLedger(r1.ledger, { response: resp(at(5)), httpCode: '200', now: at(5), seed })
  assert.ok(r.notes.some(n => n.level === 'warning' && /Previous Cost Guard run was 5 h ago/.test(n.text)))
  assert.ok(!r.notes.some(n => n.level === 'error' && /did not run/.test(n.text)))
})

check('test alert fails the run without touching provider alert clocks', () => {
  const r = updateLedger(r2.ledger, { response: resp(at(2)), httpCode: '200', now: at(2), seed, testAlert: true })
  assert.equal(r.alert, true)
  assert.ok(r.notes.some(n => n.level === 'error' && /^TEST ALERT/.test(n.text)))
  assert.equal(r.ledger.providers.github.lastAlertAt, r2.ledger.providers.github.lastAlertAt)
})

check('a newer last-fresh time from the server store is adopted', () => {
  const late = resp(at(2), { readings: [reading('github', 'failed', at(2), null, { lastFreshAt: at(-3).toISOString() })] })
  const r = updateLedger(r2.ledger, { response: late, httpCode: '200', now: at(2), seed })
  assert.equal(r.ledger.providers.github.lastFreshAt, at(-3).toISOString())
  assert.equal(r.ledger.providers.github.lastFreshSource, 'Cost Guard store history')
})

check('an unconfigured provider is unknown spend, not zero', () => {
  const unconf = resp(t0, { readings: [reading('cloudflare', 'unconfigured', t0)] })
  const r = updateLedger(null, { response: unconf, httpCode: '200', now: t0, seed })
  assert.ok(r.unknown.some(u => u.startsWith('cloudflare')))
  assert.match(r.table, /\| cloudflare \| \*\*unconfigured\*\* \| none on record \|/)
})

console.log(`\n${passed} checks passed`)
