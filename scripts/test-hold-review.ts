/**
 * test-hold-review.ts — proves the dated-hold alarm behaves, without waiting
 * until 2027 to find out.
 *
 * The thing being guarded: amazon.co.uk publishes no prices and is SUPPOSED
 * to publish none, because both authorised routes are refused at the provider
 * (Creators API → AssociateNotEligible; the Awin Amazon Sellers feeds carry no
 * book identifier on any of their 22,284 rows). A source that is dark for a
 * good reason looks exactly like a source nobody checks any more, so the hold
 * carries a review date and the monitor raises a warning once it passes.
 *
 * That alarm is unexercised by definition until the date arrives, which is the
 * kind of code that quietly does not work. These are the four properties that
 * matter:
 *
 *   1. a hold whose review date is still in the future stays SILENT —
 *      otherwise a deliberate pause nags from the day it is set;
 *   2. a hold past its review date RAISES a warning, carrying the recorded
 *      reason and the exact re-measure command;
 *   3. it is a warning and never a `fault`, so a known-dark source cannot
 *      outrank a shop that broke today;
 *   4. a retailer with no hold at all is untouched by any of it.
 *
 * Run: npm run test:hold-review   (pure function — no DB, no network)
 */

import { detectIncidents, type RetailerHealth } from '../lib/monitoring/retailer-health'

let failures = 0
function check(label: string, ok: boolean, detail = '') {
  if (ok) console.log(`✓ ${label}`)
  else { failures++; console.error(`✗ ${label}${detail ? ` — ${detail}` : ''}`) }
}

const NOW = new Date('2026-11-29T12:00:00Z')
const daysFromNow = (d: number) => new Date(NOW.getTime() + d * 864e5)

/** A healthy scheduler tick, so scheduler-missed never fires in these cases. */
const CTX = { lastSchedulerTick: new Date(NOW.getTime() - 30 * 60_000), previousPriced: null }

function held(over: Partial<RetailerHealth> = {}): RetailerHealth {
  return {
    domain: 'amazon.co.uk', platform: 'EXTERNAL_API', state: 'BLOCKED',
    priced: 0, lastCheck: null, lastObservation: null,
    // A held source has no schedule, so nextDue is null and the overdue rule
    // cannot reach it. If that ever changes, case 3 below catches it.
    nextDue: null, expiry: null,
    note: 'provider-blocked', fault: false, lastError: null,
    holdReason: 'Creators API returns AssociateNotEligible; Awin feed carries 0 book identifiers',
    holdReviewAt: daysFromNow(60),
    holdReviewCommand: 'npm run amazon:creators:test',
    ...over,
  }
}

const keysOf = (hs: RetailerHealth[]) => detectIncidents(hs, CTX, NOW).map(i => i.key)

// ── 1. Review date in the future → silence ───────────────────────────────────
check(
  'a hold whose review date has not arrived raises nothing',
  !keysOf([held()]).includes('hold-review-due:amazon.co.uk'),
  keysOf([held()]).join(', '),
)

// ── 2. Review date passed → a warning that can be acted on ───────────────────
const due = detectIncidents([held({ holdReviewAt: daysFromNow(-3) })], CTX, NOW)
  .find(i => i.key === 'hold-review-due:amazon.co.uk')

check('a hold past its review date raises an incident', !!due)
check('…at warning severity, not critical', due?.severity === 'warning', due?.severity)
check(
  '…carrying the recorded reason, so the reader is not sent to re-derive it',
  !!due?.details.some(d => d.includes('AssociateNotEligible')),
  due?.details.join(' | '),
)
check(
  '…and the exact re-measure command',
  !!due?.action.includes('npm run amazon:creators:test'),
  due?.action,
)
check(
  '…saying plainly that nothing is published while the hold stands',
  !!due?.details.some(d => d.includes('no prices at all')),
  due?.details.join(' | '),
)

// ── 3. It must never crowd out a shop that is actually broken ────────────────
// A real failure and an overdue hold in the same run: the failure stays
// critical and the hold stays a warning. The ordering guarantee people rely on
// is severity, not position, so assert severity per key.
const broken: RetailerHealth = {
  domain: 'waterstones.com', platform: 'AWIN_FEED', state: 'FAILED',
  priced: 3769, lastCheck: new Date(NOW.getTime() - 48 * 3_600_000),
  lastObservation: null, nextDue: new Date(NOW.getTime() - 24 * 3_600_000),
  expiry: null, note: '', fault: true,
  lastError: '[fetch] Feed download failed: HTTP 404',
  holdReason: null, holdReviewAt: null, holdReviewCommand: null,
}
const mixed = detectIncidents([broken, held({ holdReviewAt: daysFromNow(-3) })], CTX, NOW)
check(
  'a real failure is still reported as critical alongside an overdue hold',
  mixed.find(i => i.key === 'retailer-overdue:waterstones.com')?.severity === 'critical',
)
check(
  'the overdue hold stays a warning in the same run',
  mixed.find(i => i.key === 'hold-review-due:amazon.co.uk')?.severity === 'warning',
)

// ── 4. No hold recorded → the rule does not apply ────────────────────────────
check(
  'a retailer with no hold recorded raises no hold-review incident',
  !keysOf([{ ...held(), holdReviewAt: null, holdReason: null, holdReviewCommand: null }])
    .some(k => k.startsWith('hold-review-due:')),
)

// ── 5. A hold on a source that still shows prices says so ────────────────────
// uk.bookshop.org is held with a reason but could still have live rows; the
// message must not claim "no prices at all" when a shopper can see some.
const withPrices = detectIncidents(
  [held({ domain: 'uk.bookshop.org', priced: 42, holdReviewAt: daysFromNow(-1) })], CTX, NOW,
).find(i => i.key === 'hold-review-due:uk.bookshop.org')
check(
  'a held source that still shows prices reports the count, not "no prices"',
  !!withPrices?.details.some(d => d.includes('42 priced offers')),
  withPrices?.details.join(' | '),
)

console.log(failures === 0 ? '\nAll hold-review guards hold.' : `\n${failures} failing guard(s).`)
process.exit(failures === 0 ? 0 : 1)
