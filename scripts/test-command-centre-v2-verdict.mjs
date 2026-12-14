/**
 * Command Centre V2: one verdict, and no spend claim from an old reading.
 *
 * 2026-12-14: V2's header read "READY WITH CONDITIONS" while its own Launch
 * status tile read "Not ready · 5 blockers" from the same launch-plan.json.
 * The header also counted a Cost Guard snapshot from 24 Aug (GREEN) as
 * healthy, while the hosted guard was AMBER with Vercel and GitHub spend
 * unknown.
 *
 * Like test-command-centre-verdict.mjs, this extracts the REAL functions out
 * of launch/command-centre-v2.html, so the test cannot drift from what ships.
 * Local fixtures only. No network, no database, no production traffic.
 *
 *   node scripts/test-command-centre-v2-verdict.mjs
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const HTML = readFileSync(join(ROOT, 'launch', 'command-centre-v2.html'), 'utf8')

let pass = 0, fail = 0
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`) }
}
function extract(startMarker, endMarker) {
  const a = HTML.indexOf(startMarker), b = HTML.indexOf(endMarker, a)
  if (a === -1 || b === -1) throw new Error(`could not locate block: ${startMarker}`)
  return HTML.slice(a, b)
}

const helpers = extract('function ago(iso)', 'const local =')                   // ago + ageH
const verdicts = extract('function headlineVerdict(', '/* derive()')            // headlineVerdict + operationalStatus
const freshness = extract('function costGuardFreshness(', '/* ═══ Claude usage')
const consts = 'const MAX_SIGNAL_AGE_H = 48, FUSE_WARN_DAYS = 60;'
if (!HTML.includes(consts)) throw new Error('signal-age constants changed; update this test')

const make = new Function('D', `${consts}\n${helpers}\n${freshness}\n${verdicts}\nreturn { operationalStatus, headlineVerdict, costGuardFreshness };`)

const hoursAgo = h => new Date(Date.now() - h * 3.6e6).toISOString()
const smoke   = { passed: 20, warned: 0, failed: 0, checkedAt: hoursAgo(2), environment: 'production' }
const browser = { verdict: 'PASS', passed: 44, failed: 0, runAt: hoursAgo(3), environment: 'production' }
const health  = { generatedAt: hoursAgo(5), pricing: { pricedListings: 4188, productsPriced: 4109, comparisonDepth: { twoPlusRetailers: 63 }, alert: { daysUntilNextExpiry: 12, nextExpiryAt: '2026-12-26T03:00:00Z' } } }
const freshGreen = { state: 'GREEN', generatedAt: hoursAgo(1), dataAgeHours: 2, unconfiguredProviders: [], staleProviders: [] }
const run = D => { const f = make(D); const op = f.operationalStatus(); return { op, f } }

console.log('\nThe 2026-12-14 case: a 24 Aug GREEN Cost Guard snapshot')
{
  const cost = { state: 'GREEN', generatedAt: '2026-08-24T17:08:01.390Z', dataAgeHours: 3, unconfiguredProviders: [], staleProviders: [] }
  const { op } = run({ smoke, browser, health, cost })
  const cg = [...op.failures, ...op.conditions, ...op.unknowns].find(x => x.what === 'Cost Guard')
  ok('a stale GREEN reading is not counted as healthy', !!cg)
  ok('it is reported as Unknown, not a pass or a failure', op.unknowns.some(x => x.what === 'Cost Guard'))
  ok('the reason says it makes no claim about today', /says nothing about spend today/.test(cg?.why || ''), cg?.why)
}

console.log('\nA reading with no timestamps is never fresh')
{
  const { f } = run({})
  ok('no generatedAt and no dataAgeHours → not Fresh', f.costGuardFreshness({ state: 'GREEN' }).cls !== 'ok')
  ok('a current reading is still Fresh', f.costGuardFreshness(freshGreen).cls === 'ok')
}

console.log('\nRED or a latched lockdown is still a failure, however old')
{
  const { op } = run({ smoke, browser, health, cost: { state: 'RED', generatedAt: '2026-08-24T17:08:01Z', dataAgeHours: 3 } })
  ok('old RED → failure', op.failures.some(x => x.what === 'Cost Guard'))
  const { op: op2 } = run({ smoke, browser, health, cost: { state: 'AMBER', lockdownLatched: true, generatedAt: hoursAgo(1), dataAgeHours: 1 } })
  ok('latched lockdown → failure', op2.failures.some(x => x.what === 'Cost Guard'))
}

console.log('\nOne verdict: never better than the open blockers')
{
  const { op, f } = run({ smoke, browser, health, cost: freshGreen })
  ok('fixture: live signals alone give READY WITH CONDITIONS', op.word === 'READY WITH CONDITIONS', op.word)
  const hv = f.headlineVerdict(op, [{ id: 'B8' }, { id: 'B9' }, { id: 'B5' }, { id: 'B6' }, { id: 'B10' }])
  ok('with 5 open blockers the headline is NOT READY · 5 blockers', hv.word === 'NOT READY · 5 blockers' && hv.cls === 'bad', hv.word)
  ok('one open blocker is singular', f.headlineVerdict(op, [{ id: 'B8' }]).word === 'NOT READY · 1 blocker')
  ok('no open blockers → the live-signal word stands', f.headlineVerdict(op, []).word === 'READY WITH CONDITIONS')
  const failing = run({ smoke: { ...smoke, failed: 2 }, browser, health, cost: freshGreen }).op
  ok('a live failure keeps NOT READY whatever the plan says', f.headlineVerdict(failing, []).word === 'NOT READY' && f.headlineVerdict(failing, []).cls === 'bad')
  const allGood = run({ smoke, browser, health: { ...health, pricing: { ...health.pricing, comparisonDepth: { twoPlusRetailers: 900 }, alert: { daysUntilNextExpiry: 90, nextExpiryAt: '2027-03-01' } } }, cost: freshGreen }).op
  ok('READY needs both: clean signals and zero open blockers', f.headlineVerdict(allGood, []).word === 'READY' && f.headlineVerdict(allGood, [{ id: 'B8' }]).word.startsWith('NOT READY'))
}

console.log(`\n${pass} passed, ${fail} failed`)
if (fail > 0) process.exit(1)
