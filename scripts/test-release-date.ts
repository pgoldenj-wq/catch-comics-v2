/**
 * test-release-date.ts — a year-only release date must never be shown as
 * "1 January <year>". Run: npm run test:release-date  (pure, no network, no DB)
 */
import assert from 'node:assert/strict'
import { formatReleaseDate } from '@/lib/identity/releaseDate'

let passed = 0, failed = 0
function test(name: string, fn: () => void) {
  try { fn(); passed++; console.log(`  PASS  ${name}`) }
  catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${(e as Error).message}`) }
}

// The formatter the product page used before this change, kept as the negative control.
const before = (d: Date | string | null) =>
  d ? new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }) : null

// Prisma returns a @db.Date column as midnight UTC.
const utc = (iso: string) => new Date(`${iso}T00:00:00.000Z`)

test('negative control: the old formatter invents a day and month for a year-only date', () => {
  assert.equal(before(utc('2018-01-01')), '1 January 2018')
})
test('a 1 January date (year-only data, e.g. Hellboy Omnibus) shows the year alone', () => {
  assert.equal(formatReleaseDate(utc('2018-01-01')), '2018')
})
test('a full date is unchanged: Absolute Batman Vol. 1 on 1 August 2025', () => {
  assert.equal(formatReleaseDate(utc('2025-08-01')), '1 August 2025')
  assert.equal(formatReleaseDate(utc('2025-08-01')), before(utc('2025-08-01')))
})
test('a full date late in the year is unchanged: 3 December 2019', () => {
  assert.equal(formatReleaseDate(utc('2019-12-03')), '3 December 2019')
})
test('31 December stays 31 December (no time-zone slip into the next year)', () => {
  assert.equal(formatReleaseDate(utc('2020-12-31')), '31 December 2020')
})
test('2 January is a real date, not year-only', () => {
  assert.equal(formatReleaseDate(utc('2021-01-02')), '2 January 2021')
})
test('an ISO string input behaves like a Date', () => {
  assert.equal(formatReleaseDate('2018-01-01'), '2018')
  assert.equal(formatReleaseDate('2026-02-03T00:00:00.000Z'), '3 February 2026')
})
test('missing or invalid dates show nothing', () => {
  assert.equal(formatReleaseDate(null), null)
  assert.equal(formatReleaseDate(undefined), null)
  assert.equal(formatReleaseDate('not a date'), null)
})

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
